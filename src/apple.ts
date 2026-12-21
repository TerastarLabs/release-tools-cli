import {type Env, type Json, required, sleep} from './core';
import {type Api, HttpError} from './http';
import {guard} from './deployment';
export interface AppleConfig {
    name: string; bundleId: string; appStoreConnectAppId?: string;
}
export interface AppleBuild {
    platform: 'iOS' | 'macOS';
    marketingVersion: string;
    buildNumber: string;
}
export async function appId(api: Api, config: AppleConfig): Promise<string> {
    // Apple may also return other apps whose bundle IDs start with this value.
    const apps = (await api.all('apps?filter[bundleId]='+encodeURIComponent(config.bundleId)))
        .filter(app=>app.attributes?.bundleId===config.bundleId);
    if (apps.length!==1 || !apps[0].id) throw new Error('Expected exactly one Apple app with the configured bundle ID');
    const id = String(apps[0].id);
    if (config.appStoreConnectAppId && id!==config.appStoreConnectAppId) throw new Error('Configured Apple app ID differs from live identity');
    return id;
}
export async function groupId(api: Api, app: string, env: Env, external = false): Promise<string> {
    const name = external ? 'Testers' : required(env,'CHANNEL');
    const found = (await api.all(`apps/${app}/betaGroups`)).filter(group=>group.attributes.name===name);
    if (found.length!==1) throw new Error('Expected exactly one tester group named '+name);
    const attrs = found[0].attributes;
    if (Boolean(attrs.isInternalGroup)===external || (!external && attrs.hasAccessToAllBuilds))
        throw new Error('Wrong tester group type or automatic distribution enabled');
    return found[0].id;
}
export const isExternal = (env: Env) => env.CHANNEL==='Beta';
export async function preflight(api: Api, gh: Api, config: AppleConfig, env: Env): Promise<[string,string]> {
    await guard(gh,env);
    const app = await appId(api,config), group = await groupId(api,app,env);
    if (isExternal(env)) await groupId(api,app,env,true);
    return [app,group];
}
export async function inspectApple(api: Api, config: AppleConfig): Promise<Json> {
    const app = await appId(api,config);
    return {appId:app,bundleId:config.bundleId,groups:(await api.all(`apps/${app}/betaGroups`)).map(group=>({
        name:group.attributes.name,internal:group.attributes.isInternalGroup,automatic:Boolean(group.attributes.hasAccessToAllBuilds)}))};
}
export function testingNotes(pull: Json | undefined): string {
    const body = (pull?.body ?? '').replace(/<!--[\s\S]*?-->/g, '');
    const section = /^## (?:What to test|Please test)[ \t]*\r?\n([\s\S]*?)(?=^#{1,2} |$(?![\s\S]))/im.exec(body);
    const instructions = section?.[1].trim();
    if (instructions) return instructions.slice(0, 4000);
    const title = pull?.title?.trim();
    if (title && !/^(?:(?:ci|chore|docs|build|test)(?:\([^)]*\))?:|(?:wip|update|fix|release|merge|bump dependencies)[.! ]*$)/i.test(title))
        return title.slice(0, 4000);
    return 'This update includes bug fixes and performance improvements.';
}
export async function distributeApple(api: Api, gh: Api, config: AppleConfig, env: Env,
    release: AppleBuild, pause: (ms: number)=>Promise<unknown> = sleep): Promise<Json> {
    const {buildNumber:number,marketingVersion,platform} = release;
    if (!['iOS','macOS'].includes(platform) || !marketingVersion || !number)
        throw new Error('Incomplete Apple build identity');
    const [app,group] = await preflight(api,gh,config,env);
    // A previous version or another platform can already have this build number.
    const query = `builds?filter[app]=${app}&filter[version]=${encodeURIComponent(number)}`
        + `&filter[preReleaseVersion.version]=${encodeURIComponent(marketingVersion)}`
        + `&filter[preReleaseVersion.platform]=${platform==='macOS'?'MAC_OS':'IOS'}`;
    let build: Json | undefined;
    for (let attempt=0;attempt<80;attempt++) {
        const builds = await api.all(query);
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
    const prefix=`repos/${required(env,'CI_REPO')}/`;
    const pull = env.PR_NUMBER ? await gh.request('GET',prefix+'pulls/'+env.PR_NUMBER) :
        (await gh.request('GET',prefix+`commits/${env.SOURCE_SHA}/pulls`)).find((p: Json)=>p.merged_at && p.base.ref==='main');
    const attributes = {whatsNew:testingNotes(pull)};
    const en=(await api.all(`builds/${id}/betaBuildLocalizations`)).find(item=>item.attributes.locale==='en-US');
    if (en) await api.request('PATCH','betaBuildLocalizations/'+en.id,{data:{type:'betaBuildLocalizations',id:en.id,attributes}});
    else await api.request('POST','betaBuildLocalizations',{data:{type:'betaBuildLocalizations',attributes:{...attributes,locale:'en-US'},relationships:{build:{data:{type:'builds',id}}}}});
    let assigned=false;
    for (let attempt=0;attempt<20;attempt++) {
        await guard(gh,env);
        if ((await api.all(`betaGroups/${group}/builds`)).some(item=>item.id===id)) {assigned=true;break;}
        try {await api.request('POST',`betaGroups/${group}/relationships/builds`,{data:[{type:'builds',id}]});}
        catch(error) {if (!(error instanceof HttpError) || ![404,409].includes(error.status)) throw error;}
        await pause(15000);
    }
    if (!assigned) throw new Error('Group assignment timed out; rerun recovery');
    if (isExternal(env)) {
        await guard(gh,env);
        const external = await groupId(api,app,env,true);
        if (!(await api.all(`betaGroups/${external}/builds`)).some(item=>item.id===id))
            await api.request('POST',`betaGroups/${external}/relationships/builds`,{data:[{type:'builds',id}]});
        let review;
        try {review=(await api.request('GET',`builds/${id}/betaAppReviewSubmission`)).data;}
        catch(error) {if (!(error instanceof HttpError) || error.status!==404) throw error;}
        if (!review) await api.request('POST','betaAppReviewSubmissions',{data:{type:'betaAppReviewSubmissions',relationships:{build:{data:{type:'builds',id}}}}});
    }
    return {appId:app,buildId:id,buildNumber:number,channel:env.CHANNEL,source:env.SOURCE_SHA,assigned:true};
}
