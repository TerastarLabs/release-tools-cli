import {report} from './progress';
import {createReadStream} from 'node:fs';
import {basename} from 'node:path';
import {firebaseappdistribution,type firebaseappdistribution_v1} from '@googleapis/firebaseappdistribution';
import {serviceAccount} from './google';
import {type Env,type Json,required,checkArtifact,sleep,credentialJson} from './core';
import {type Api} from './http';
import {candidate,selectedEnv,guard} from './deployment';
export interface FirebaseConfig {
    projectId: string;
    appId: string;
}

function googleDiagnostic(error: Json): string {
    const details = Array.isArray(error.details) ? error.details.flatMap(item => [
        item?.reason, item?.localizedMessage?.message, item?.description, item?.message,
        ...(Array.isArray(item?.fieldViolations) ? item.fieldViolations.map((v: Json) => [v?.field, v?.description].filter(Boolean).join(': ')) : []),
    ]) : [];
    return [error.code, error.status, error.message, ...details].filter(Boolean).join(' — ');
}

async function firebaseRequest<T>(action: string, request: () => Promise<T>): Promise<T> {
    try {
        return await request();
    } catch (cause) {
        const response = (cause as Json | null)?.response;
        const error = response?.data?.error;
        const diagnostic = googleDiagnostic({
            ...error, code: response?.status ?? error?.code,
            message: error?.message ?? (cause instanceof Error ? cause.message : String(cause)),
        });
        throw new Error(`Firebase ${action}: ${diagnostic}`, {cause});
    }
}

export async function verifyFirebaseTarget(config: FirebaseConfig, lookup: (url: string) => Promise<Json>): Promise<void> {
    firebaseApp(config.appId);
    const project = encodeURIComponent(config.projectId);
    const app = encodeURIComponent(config.appId);
    const registration = await firebaseRequest(`registration lookup for ${config.projectId}/${config.appId}`, () => lookup(`https://firebase.googleapis.com/v1beta1/projects/${project}/androidApps/${app}`));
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
    check:()=>Promise<void>,pause:(ms:number)=>Promise<unknown>=sleep, processing?:()=>Promise<void>):Promise<Json> {
    const app=firebaseApp(appId);await check();let operation=await firebaseRequest(`APK upload for ${app}`, () => api.upload(app,path));
    await processing?.();
    for (let attempt=0;!operation.done && attempt<120;attempt++) {
        if (!operation.name?.startsWith(app+'/')) throw new Error('Firebase returned an unexpected operation name');
        await pause(5000);operation=await firebaseRequest(`poll ${operation.name}`, () => api.operation(operation.name));
    }
    if (!operation.done) throw new Error('Firebase upload processing timed out');
    if (operation.error) throw new Error('Firebase upload rejected: '+googleDiagnostic(operation.error));
    const release=operation.response?.release;
    if (!release?.name?.startsWith(app+'/releases/')) throw new Error('Firebase returned a different app identity');
    await check();await firebaseRequest(`update notes for ${release.name}`, () => api.notes(release.name,notes));await check();
    const groups = channel==='Alpha' ? ['alpha'] : ['beta','testers'];
    await firebaseRequest(`distribute ${release.name} to ${groups.join(', ')}`, () => api.distribute(release.name,groups));
    return {appId,release:release.name,channel,distributed:true,buildVersion:release.buildVersion,testingUri:release.testingUri};
}
export async function firebaseUpload(config:FirebaseConfig,env:Env,gh:Api,artifact:string):Promise<Json | null> {
    await checkArtifact(artifact, '.apk');
    const selection=await candidate(gh,env);
    if (!selection[0]) return null;
    env=selectedEnv(env,selection);
    const credentials=credentialJson(required(env,'FIREBASE_SERVICE_ACCOUNT'),'Firebase');
    const auth = serviceAccount(credentials, 'https://www.googleapis.com/auth/cloud-platform');
    await verifyFirebaseTarget(config, async url => (await auth.request<Json>({url, timeout: 30_000})).data);
    return publishFirebase(googleFirebase(credentials),config.appId,artifact,selection[0] as 'Alpha'|'Beta',
            `${selection[0]} · ${selection[1]}${selection[2]?' · PR #'+selection[2]:''}`,()=>guard(gh,env),sleep,()=>report(env,'processing'));
}
