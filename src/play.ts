import {createReadStream} from 'node:fs';
import {readFile,readdir} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {createHash} from 'node:crypto';
import AdmZip from 'adm-zip';
import {androidpublisher,type androidpublisher_v3} from '@googleapis/androidpublisher';
import {serviceAccount} from './google';
import {type Json,type Env,type Runner,run,required,readJson,writeJson,withPrivateDir,privateFile,bitwarden,numbered,credentialJson} from './core';
import {type Api} from './http';
import {candidate,selectedEnv,guard} from './deployment';
export interface PlayConfig {repository:string;package:string;tracks:Record<'Alpha'|'Beta',string>;googleGroups:Record<'Alpha'|'Beta',string[]>}
export interface PlayApi {
    edit(pkg:string):Promise<string>;
    track(pkg:string,edit:string,track:string):Promise<Json>;
    groups(pkg:string,edit:string,track:string):Promise<string[]>;
    bundles(pkg:string,edit:string):Promise<Json[]>;
    upload(pkg:string,edit:string,path:string):Promise<Json>;
    setTrack(pkg:string,edit:string,track:string,payload:Json):Promise<void>;
    validate(pkg:string,edit:string):Promise<void>;
    commit(pkg:string,edit:string):Promise<void>;
    discard(pkg:string,edit:string):Promise<void>;
}
export class PlayError extends Error {constructor(public status:number, public detail:string) {super(`Google Play HTTP ${status}: ${detail}`);}}
async function sdk<T>(operation:()=>Promise<{data:T}>):Promise<T> {
    try {return (await operation()).data;}
    catch (error:any) {throw new PlayError(Number(error.response?.status ?? error.code ?? 0),error.response?.data?.error?.message ?? 'Request failed');}
}
export function googlePlay(credentials:Json,client?:androidpublisher_v3.Androidpublisher):PlayApi {
    const api=client ?? androidpublisher({version:'v3',auth:serviceAccount(credentials,'https://www.googleapis.com/auth/androidpublisher')}), options={retry:false,timeout:120_000,rootUrl:api.context._options.rootUrl};
    const parameters=(pkg:string,edit:string)=>({packageName:pkg,editId:edit});
    return {
        async edit(pkg) {const data=await sdk(()=>api.edits.insert({packageName:pkg,requestBody:{}},options));if (!data.id) throw new Error('Google returned no edit ID');return data.id;},
        async track(pkg,edit,track) {return sdk(()=>api.edits.tracks.get({...parameters(pkg,edit),track},options));},
        async groups(pkg,edit,track) {return (await sdk(()=>api.edits.testers.get({...parameters(pkg,edit),track},options))).googleGroups ?? [];},
        async bundles(pkg,edit) {return (await sdk(()=>api.edits.bundles.list(parameters(pkg,edit),options))).bundles ?? [];},
        async upload(pkg,edit,path) {return sdk(()=>api.edits.bundles.upload({...parameters(pkg,edit),media:{mimeType:'application/octet-stream',body:createReadStream(path)}},{...options,timeout:600_000}));},
        async setTrack(pkg,edit,track,payload) {await sdk(()=>api.edits.tracks.update({...parameters(pkg,edit),track,requestBody:payload},options));},
        async validate(pkg,edit) {await sdk(()=>api.edits.validate(parameters(pkg,edit),options));},
        async commit(pkg,edit) {await sdk(()=>api.edits.commit(parameters(pkg,edit),options));},
        async discard(pkg,edit) {await sdk(()=>api.edits.delete(parameters(pkg,edit),options));},
    };
}
export function checkPlayConfig(config:PlayConfig):void {
    if (!/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(config.package)) throw new Error('Invalid Android package');
    if (Object.keys(config.tracks).sort().join(',')!=='Alpha,Beta') throw new Error('Configure exactly Alpha and Beta');
    const tracks=Object.values(config.tracks);
    if (new Set(tracks).size!==2 || tracks.some(track=>['production','beta','internal','qa'].includes(track.toLowerCase())))
        throw new Error('Alpha and Beta require distinct closed tracks');
}
const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
export async function publishPlay(api:PlayApi,config:PlayConfig,channel:'Alpha'|'Beta',source:string,number:string,bundle:string,check:()=>Promise<void>):Promise<Json> {
    checkPlayConfig(config);
    if (!config.tracks[channel] || !/^[0-9a-f]{40}$/.test(source)) throw new Error('Invalid release selection');
    if (!/^[1-9][0-9]*$/.test(number) || Number(number)>2100000000) throw new Error('Invalid version code');
    const track=config.tracks[channel],expected=[...new Set(config.googleGroups?.[channel] ?? [])].sort();
    if (!expected.length || expected.some(value=>!/^\S+@[^\s,@/]+\.[^\s,@/]+$/.test(value) || /[,/]/.test(value)))
        throw new Error('Configure approved Google Group addresses in app.yaml under play.googleGroups');
    const digest=hash(await readFile(bundle)),pkg=config.package;
    await check();const edit=await api.edit(pkg);
    const current=await api.track(pkg,edit,track);
    if ((current.releases ?? []).some((release:Json)=>(release.versionCodes ?? []).some((code:string)=>Number(code)>Number(number))))
        throw new Error('A newer release already exists on this track');
    if ((await api.groups(pkg,edit,track)).sort().join(',')!==expected.join(',')) throw new Error('Play tester groups differ from approved configuration');
    const prior=(await api.bundles(pkg,edit)).find(item=>String(item.versionCode)===number);
    if (prior && prior.sha256!==digest) throw new Error('Version code already belongs to a different bundle; preserve original artifact');
    const result=prior ?? await api.upload(pkg,edit,bundle);
    if (String(result.versionCode)!==number || result.sha256!==digest) throw new Error('Google returned a different bundle identity');
    await check();
    const payload={track,releases:[{name:`${channel} ${source.slice(0,12)}`,versionCodes:[number],status:'completed',releaseNotes:[{language:'en-US',text:`${channel} · ${source}`}]}]};
    await api.setTrack(pkg,edit,track,payload);let status='completed';
    try {await api.validate(pkg,edit);}
    catch(error) {
        if (!(error instanceof PlayError) || error.status!==400 || error.detail!=='Only releases with status draft may be created on draft app.') throw error;
        await check();payload.releases[0].status='draft';await api.setTrack(pkg,edit,track,payload);await api.validate(pkg,edit);status='draft';
    }
    await check();await api.commit(pkg,edit);
    return {package:pkg,track,channel,source,versionCode:Number(number),sha256:digest,releaseStatus:status};
}
export async function inspectPlay(api:PlayApi,config:PlayConfig):Promise<Json> {
    checkPlayConfig(config);const pkg=config.package,edit=await api.edit(pkg),found:Json={};
    try {
        for (const channel of ['Alpha','Beta'] as const) {
            const track=config.tracks[channel];await api.track(pkg,edit,track);
            const groups=(await api.groups(pkg,edit,track)).sort(),expected=[...new Set(config.googleGroups[channel])].sort();
            if (!expected.length || groups.join(',')!==expected.join(',')) throw new Error('Unexpected '+channel+' tester groups');
            found[channel]={track,googleGroups:groups};
        }
    } finally {await api.discard(pkg,edit);}
    return {package:pkg,tracks:found,published:false};
}
export async function files(root:string):Promise<string[]> {
    const found:string[]=[];
    for (const item of await readdir(root,{withFileTypes:true})) {
        const path=join(root,item.name);
        if (item.isDirectory()) found.push(...await files(path));else if (item.isFile()) found.push(path);
    }
    return found;
}
export async function verifyBundle(bundle:string,pkg:string,dist='dist'):Promise<void> {
    const archive=new AdmZip(bundle);
    if (!(await files(dist)).some(path=>relative(dist,path)==='index.html')) throw new Error('Missing built index.html');
    for (const path of await files(dist)) {
        const name='base/assets/public/'+relative(dist,path).split('\\').join('/'),entry=archive.getEntry(name);
        if (!entry || !archive.readFile(entry)!.equals(await readFile(path))) throw new Error('AAB web assets differ from selected build');
    }
    const data=archive.readAsText('base/assets/capacitor.config.json');if (!data) throw new Error('Missing AAB Capacitor configuration');
    const config=JSON.parse(data);
    if (config.appId!==pkg) throw new Error('AAB Capacitor identity differs from Play package');
    if (config.server?.url) throw new Error('Release points at a development server');
}
export function decodeBase64(value:string,allowWhitespace=false):Buffer {
    if (allowWhitespace) value=value.replace(/\s/g,'');
    if (!value || value.length%4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('Invalid base64 credential');
    return Buffer.from(value,'base64');
}
export async function playCredentials(config:PlayConfig,directory:string,exec:Runner=run):Promise<{env:Env;credentials:Json}> {
    const prefix='PLAY_'+config.repository.split('/')[1].toUpperCase().replace(/-/g,'_');
    const secrets=await bitwarden(exec,new Set([prefix+'_KEYSTORE',prefix+'_PASSWORD','PLAY_PUBLISHER_JSON']));
    for (const key of [prefix+'_KEYSTORE',prefix+'_PASSWORD','PLAY_PUBLISHER_JSON']) if (!secrets[key]) throw new Error('Missing Play secret: '+key);
    const path=join(directory,'upload.p12');await privateFile(path,decodeBase64(secrets[prefix+'_KEYSTORE']));
    return {credentials:credentialJson(secrets.PLAY_PUBLISHER_JSON,'Google Play'),env:{ANDROID_KEYSTORE_PATH:path,ANDROID_KEYSTORE_PASSWORD:secrets[prefix+'_PASSWORD'],
        ANDROID_KEY_PASSWORD:secrets[prefix+'_PASSWORD'],ANDROID_KEY_ALIAS:'upload'}};
}
export async function playUpload(config:PlayConfig,env:Env,gh:Api,exec:Runner=run):Promise<Json|null> {
    checkPlayConfig(config);const selection=await candidate(gh,env,config.repository);
    if (!selection[0]) return null;
    env={...selectedEnv(env,selection),VERSION_CODE:numbered(env,'CI_PIPELINE_NUMBER',1000)};
    await exec(['git','checkout','--quiet','--detach',selection[1]],{env});
    await exec(['npm','ci','--no-audit','--no-fund'],{env});const pkg=await readJson('package.json');
    await exec(['npm','run',pkg.scripts?.['test:model']?'test:model':'test','--','--testTimeout=180000','--maxWorkers=1'],{env});
    await exec(['npm','run','build:android'],{env});await exec(['npx','--no-install','cap','sync','android'],{env});
    return withPrivateDir(async directory=>{
        const credential=await playCredentials(config,directory,exec),childEnv={...env,...credential.env};delete childEnv.BWS_ACCESS_TOKEN;
        await exec(['./gradlew','bundleRelease','--no-daemon'],{env:childEnv,cwd:'android'});
        const bundle='android/app/build/outputs/bundle/release/app-release.aab';
        if (!(await exec(['jarsigner','-verify',bundle],{env:childEnv,capture:true})).includes('jar verified')) throw new Error('AAB signature verification failed');
        await guard(gh,env,config.repository);
        if ((await exec(['git','rev-parse','HEAD'],{env,capture:true})).trim()!==selection[1]) throw new Error('Checkout differs from selected source');
        await verifyBundle(bundle,config.package);
        await writeJson('play-manifest.json',{package:config.package,channel:selection[0],source:selection[1],versionCode:Number(env.VERSION_CODE),committed:false,sha256:hash(await readFile(bundle))});
        const result=await publishPlay(googlePlay(credential.credentials),config,selection[0] as 'Alpha'|'Beta',selection[1],env.VERSION_CODE!,bundle,()=>guard(gh,env,config.repository));
        result.committed=true;await writeJson('play-manifest.json',result);return result;
    });
}
