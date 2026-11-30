import {type Env, type Json, required, sleep} from './core';
import {type Api, HttpError} from './http';
import {guard} from './deployment';
export interface AppleConfig {
    name: string; repository: string; platform: 'iOS'|'macOS'; bundleId: string;
    appStoreConnectAppId?: string; teamId: string; project: string; scheme: string;
    infoPlist: string; internalGroups?: string[]; externalGroup: string;
    testingNotes: string; prepareCommands: string[][];
}
export async function appId(api: Api, config: AppleConfig, env: Env): Promise<string> {
    if (env.APPLE_TEAM_ID!==config.teamId) throw new Error('Apple signing team differs from configuration');
    const apps = await api.all('apps?filter[bundleId]='+config.bundleId);
    if (apps.length!==1) throw new Error('Expected exactly one existing Apple app record');
    const id = String(apps[0].id);
    if (config.appStoreConnectAppId && id!==config.appStoreConnectAppId) throw new Error('Configured Apple app ID differs from live identity');
    return id;
}
export async function groupId(api: Api, app: string, config: AppleConfig, env: Env, external = false): Promise<string> {
    const name = external ? config.externalGroup : required(env,'CHANNEL');
    const found = (await api.all(`apps/${app}/betaGroups`)).filter(group=>group.attributes.name===name);
    if (found.length!==1) throw new Error('Expected exactly one tester group named '+name);
    const attrs = found[0].attributes;
    if (Boolean(attrs.isInternalGroup)===external || (!external && attrs.hasAccessToAllBuilds))
        throw new Error('Wrong tester group type or automatic distribution enabled');
    return found[0].id;
}
export const isExternal = (env: Env) => env.CI_PIPELINE_EVENT==='release' && env.CHANNEL==='Beta';
export async function preflight(api: Api, gh: Api, config: AppleConfig, env: Env): Promise<[string,string]> {
    await guard(gh,env,config.repository);
    const app = await appId(api,config,env), group = await groupId(api,app,config,env);
    if (isExternal(env)) await groupId(api,app,config,env,true);
    return [app,group];
}
export async function inspectApple(api: Api, config: AppleConfig, env: Env): Promise<Json> {
    const app = await appId(api,config,env);
    return {appId:app,bundleId:config.bundleId,groups:(await api.all(`apps/${app}/betaGroups`)).map(group=>({
        name:group.attributes.name,internal:group.attributes.isInternalGroup,automatic:Boolean(group.attributes.hasAccessToAllBuilds)}))};
}
export function testingNotes(pull: Json | undefined, config: AppleConfig, env: Env): string {
    const pr = env.PR_NUMBER, notes = [`${env.CHANNEL} · ${pr ? 'PR #'+pr : 'main'} · ${env.SOURCE_SHA}`];
    let requested = '';
    if (pull) {
        notes.push(pull.title);
        const section = /^## (?:What to test|Please test)[ \t]*\r?\n([\s\S]*?)(?=^##? |$(?![\s\S]))/im.exec(pull.body ?? '');
        if (section) requested = section[1].replace(/<!--[\s\S]*?-->/g,'').trim();
    }
    notes.push(requested || config.testingNotes);return notes.join('\n\n').slice(0,4000);
}
export async function distributeApple(api: Api, gh: Api, config: AppleConfig, env: Env,
    pause: (ms: number)=>Promise<unknown> = sleep): Promise<Json> {
    const [app,group] = await preflight(api,gh,config,env), number=required(env,'BUILD_NUMBER');
    let build: Json | undefined;
    for (let attempt=0;attempt<80;attempt++) {
        const builds = await api.all(`builds?filter[app]=${app}&filter[version]=${number}`);
        if (builds.length>1) throw new Error('Build number is ambiguous');
        if (builds.length) {
            const item = builds[0], state=item.attributes.processingState;
            if (['FAILED','INVALID'].includes(state)) throw new Error('Apple rejected uploaded build');
            if (state==='VALID') {build=item;break;}
        }
        await pause(15000);
    }
    if (!build) throw new Error('Apple processing timed out; use recovery, never reupload');
    const id=build.id; let ready=false;
    for (let attempt=0;attempt<80;attempt++) {
        const detail = await api.request('GET',`builds/${id}/buildBetaDetail`), state=detail.data.attributes.internalBuildState;
        if (['READY_FOR_BETA_TESTING','IN_BETA_TESTING'].includes(state)) {ready=true;break;}
        if (state==='MISSING_EXPORT_COMPLIANCE') throw new Error('Apple requires export compliance; resolve on the app before distribution');
        await pause(15000);
    }
    if (!ready) throw new Error('Beta readiness timed out; rerun recovery');
    const prefix=`repos/${config.repository}/`;
    const pull = env.PR_NUMBER ? await gh.request('GET',prefix+'pulls/'+env.PR_NUMBER) :
        (await gh.request('GET',prefix+`commits/${env.SOURCE_SHA}/pulls`)).find((p: Json)=>p.merged_at && p.base.ref==='main');
    const attributes = {whatsNew:testingNotes(pull,config,env)};
    const en=(await api.all(`builds/${id}/betaBuildLocalizations`)).find(item=>item.attributes.locale==='en-US');
    if (en) await api.request('PATCH','betaBuildLocalizations/'+en.id,{data:{type:'betaBuildLocalizations',id:en.id,attributes}});
    else await api.request('POST','betaBuildLocalizations',{data:{type:'betaBuildLocalizations',attributes:{...attributes,locale:'en-US'},relationships:{build:{data:{type:'builds',id}}}}});
    let assigned=false;
    for (let attempt=0;attempt<20;attempt++) {
        await guard(gh,env,config.repository);
        if ((await api.all(`betaGroups/${group}/builds`)).some(item=>item.id===id)) {assigned=true;break;}
        try {await api.request('POST',`betaGroups/${group}/relationships/builds`,{data:[{type:'builds',id}]});}
        catch(error) {if (!(error instanceof HttpError) || ![404,409].includes(error.status)) throw error;}
        await pause(15000);
    }
    if (!assigned) throw new Error('Group assignment timed out; rerun recovery');
    if (isExternal(env)) {
        await guard(gh,env,config.repository);
        const external = await groupId(api,app,config,env,true);
        if (!(await api.all(`betaGroups/${external}/builds`)).some(item=>item.id===id))
            await api.request('POST',`betaGroups/${external}/relationships/builds`,{data:[{type:'builds',id}]});
        let review;
        try {review=(await api.request('GET',`builds/${id}/betaAppReviewSubmission`)).data;}
        catch(error) {if (!(error instanceof HttpError) || error.status!==404) throw error;}
        if (!review) await api.request('POST','betaAppReviewSubmissions',{data:{type:'betaAppReviewSubmissions',relationships:{build:{data:{type:'builds',id}}}}});
    }
    return {appId:app,buildId:id,buildNumber:number,channel:env.CHANNEL,source:env.SOURCE_SHA,assigned:true};
}
