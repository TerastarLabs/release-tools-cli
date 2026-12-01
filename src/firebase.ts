import {createReadStream} from 'node:fs';
import {appendFile,stat} from 'node:fs/promises';
import {join,basename} from 'node:path';
import {firebaseappdistribution,type firebaseappdistribution_v1} from '@googleapis/firebaseappdistribution';
import {serviceAccount} from './google';
import {type Env,type Json,type Runner,run,required,withPrivateDir,privateFile,sleep,credentialJson} from './core';
import {type Api} from './http';
import {candidate,selectedEnv,guard} from './deployment';
import {decodeBase64} from './play';
export interface FirebaseConfig {
    projectId: string;
    appId: string;
}

export async function verifyFirebaseTarget(config: FirebaseConfig, lookup: (url: string) => Promise<Json>): Promise<void> {
    firebaseApp(config.appId);
    const project = encodeURIComponent(config.projectId);
    const app = encodeURIComponent(config.appId);
    const registration = await lookup(`https://firebase.googleapis.com/v1beta1/projects/${project}/androidApps/${app}`);
    if (registration.projectId !== config.projectId || registration.appId !== config.appId)
        throw new Error('Firebase Android registration does not match firebase.projectId and firebase.appId');
}

export interface FirebaseApi {
    upload(app:string,path:string):Promise<Json>;
    operation(name:string):Promise<Json>;
    notes(name:string,text:string):Promise<void>;
    distribute(name:string,groups:string[]):Promise<void>;
}
export function googleFirebase(credentials:Json,client?:firebaseappdistribution_v1.Firebaseappdistribution):FirebaseApi {
    const api=client ?? firebaseappdistribution({version:'v1',auth:serviceAccount(credentials,'https://www.googleapis.com/auth/cloud-platform')}),options={retry:false,timeout:120_000,rootUrl:api.context._options.rootUrl};
    return {
        async upload(app,path) {return (await api.media.upload({app,media:{mimeType:'application/octet-stream',body:createReadStream(path)}},
            {...options,timeout:600_000,headers:{'X-Goog-Upload-Protocol':'raw','X-Goog-Upload-File-Name':basename(path)}})).data;},
        async operation(name) {return (await api.projects.apps.releases.operations.get({name},options)).data;},
        async notes(name,text) {await api.projects.apps.releases.patch({name,updateMask:'releaseNotes.text',requestBody:{name,releaseNotes:{text}}},options);},
        async distribute(name,groups) {await api.projects.apps.releases.distribute({name,requestBody:{groupAliases:groups}},options);},
    };
}
export function firebaseApp(appId:string):string {
    const match=/^1:([0-9]+):android:[A-Za-z0-9]+$/.exec(appId);
    if (!match) throw new Error('firebase.appId must be an Android Firebase app ID');
    return `projects/${match[1]}/apps/${appId}`;
}
export async function publishFirebase(api:FirebaseApi,appId:string,path:string,channel:'Alpha'|'Beta',notes:string,
    check:()=>Promise<void>,pause:(ms:number)=>Promise<unknown>=sleep):Promise<Json> {
    const app=firebaseApp(appId);await check();let operation=await api.upload(app,path);
    for (let attempt=0;!operation.done && attempt<120;attempt++) {
        if (!operation.name?.startsWith(app+'/')) throw new Error('Firebase returned an unexpected operation name');
        await pause(5000);operation=await api.operation(operation.name);
    }
    if (!operation.done) throw new Error('Firebase upload processing timed out');
    if (operation.error) throw new Error('Firebase upload rejected: '+(operation.error.message ?? operation.error.code));
    const release=operation.response?.release;
    if (!release?.name?.startsWith(app+'/releases/')) throw new Error('Firebase returned a different app identity');
    await check();await api.notes(release.name,notes);await check();
    await api.distribute(release.name,[channel==='Alpha'?'alpha':'beta']);
    return {appId,release:release.name,channel,distributed:true};
}
export async function firebaseUpload(config:FirebaseConfig,env:Env,gh:Api,exec:Runner=run):Promise<Json> {
    const selection=await candidate(gh,env);if (!selection[0]) throw new Error('No current deployment candidate');
    env=selectedEnv(env,selection);
    const credentials=credentialJson(required(env,'FIREBASE_SERVICE_ACCOUNT'),'Firebase');
    const auth = serviceAccount(credentials, 'https://www.googleapis.com/auth/cloud-platform');
    await verifyFirebaseTarget(config, async url => (await auth.request<Json>({url, timeout: 30_000})).data);
    const key=decodeBase64(required(env,'ANDROID_DEBUG_KEYSTORE_BASE64'),true);
    return withPrivateDir(async directory=>{
        const path=join(directory,'debug.keystore');await privateFile(path,key);
        const childEnv:Env={...env,ANDROID_DEBUG_KEYSTORE:path};delete childEnv.FIREBASE_SERVICE_ACCOUNT;
        delete childEnv.ANDROID_DEBUG_KEYSTORE_BASE64;delete childEnv.BWS_ACCESS_TOKEN;
        await exec(['npm','ci','--no-audit','--no-fund'],{env:childEnv});await exec(['npm','run','build'],{env:childEnv});
        await stat('android/app/build.gradle');await exec(['npx','--no-install','cap','sync','android'],{env:childEnv});
        await appendFile('android/app/build.gradle',`\nandroid.defaultConfig.versionCode = Integer.parseInt(System.getenv('CI_PIPELINE_NUMBER')) + 1000\nandroid.signingConfigs.debug.storeFile = file(System.getenv('ANDROID_DEBUG_KEYSTORE'))\nandroid.signingConfigs.debug.storePassword = 'android'\nandroid.signingConfigs.debug.keyAlias = 'androiddebugkey'\nandroid.signingConfigs.debug.keyPassword = 'android'\n`);
        await exec(['./gradlew','assembleDebug','--no-daemon'],{env:childEnv,cwd:'android'});
        const artifact='android/app/build/outputs/apk/debug/app-debug.apk';await stat(artifact);
        return publishFirebase(googleFirebase(credentials),config.appId,artifact,selection[0] as 'Alpha'|'Beta',
            `${selection[0]} · ${selection[1]}${selection[2]?' · PR #'+selection[2]:''}`,()=>guard(gh,env));
    });
}
