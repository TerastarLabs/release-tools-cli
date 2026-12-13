import {report} from './progress';
import {createReadStream} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {androidpublisher,type androidpublisher_v3} from '@googleapis/androidpublisher';
import {serviceAccount} from './google';
import {type Json,type Env,required,writeJson,checkArtifact,credentialJson} from './core';
import {type Api} from './http';
import {candidate,selectedEnv,guard} from './deployment';
export interface PlayConfig {package:string;tracks:Record<'Alpha'|'Beta',string>;googleGroups:Record<'Alpha'|'Beta',string[]>}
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
export async function publishPlay(api:PlayApi,config:PlayConfig,channel:'Alpha'|'Beta',source:string,number:string,bundle:string,check:()=>Promise<void>,processing?:()=>Promise<void>):Promise<Json> {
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
    await processing?.();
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
export async function playUpload(config: PlayConfig, env: Env, gh: Api, bundle: string): Promise<Json | null> {
    await checkArtifact(bundle, '.aab');
    checkPlayConfig(config);
    const selection = await candidate(gh, env);
    const [channel, source] = selection;
    if (!channel) return null;
    const versionCode = required(env, 'VERSION_CODE');
    const credentials = credentialJson(required(env, 'PLAY_PUBLISHER_JSON'), 'Google Play');
    const check = () => guard(gh, selectedEnv(env, selection));
    const manifest = {package: config.package, channel, source, versionCode: Number(versionCode),
        sha256: hash(await readFile(bundle)), committed: false};
    await writeJson('play-manifest.json', manifest);
    const result = await publishPlay(googlePlay(credentials), config, channel, source, versionCode, bundle, check, ()=>report(env,'processing',{versionCode}));
    result.committed = true;
    await writeJson('play-manifest.json', result);
    return result;
}
