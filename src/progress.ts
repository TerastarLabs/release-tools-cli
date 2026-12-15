import {existsSync} from 'node:fs';
import {type Env, type Json, sleep} from './core';
import {type Api} from './http';
import {commentClient, CommentError} from './comment-diagnostics';

const platforms = {testflight:'TestFlight', firebase:'Firebase', 'google-play':'Google Play'};
type Platform = keyof typeof platforms;
const phases = {
    building:'🔨 Building', uploading:'⬆️ Uploading', processing:'⏳ Processing',
    ready:'✅ Ready for testers', distributed:'✅ Distributed', submitted:'✅ Submitted',
    draft:'📝 Draft', skipped:'⏭️ Skipped', failed:'❌ Failed'
};
type Phase = keyof typeof phases;
interface Row {
    run:number; workflow:number; url:string; phase:Phase; at:number;
    build?:string; link?:string;
}
type Rows = Partial<Record<Platform,Row>>;
interface Snapshot { deployment:number; rows:Rows }
const marker = '<!-- release-tools:delivery:v1 ';
const positive = (value:unknown) => Number.isSafeInteger(value) && Number(value)>0;
const pipeline = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/repos\/\d+\/pipeline\/\d+$/i;
const build = (value:unknown) => /^[\w.+-]{1,64}$/.test(String(value ?? '')) ? String(value) : undefined;

// Only public-facing console/tester links. Never post signed binary URLs or raw error text.
function link(platform:Platform, value:unknown):string|undefined {
    if (typeof value !== 'string' || !/^https:\/\/[\w.:/%+-]+$/.test(value)) return;
    const origins = {testflight:'https://appstoreconnect.apple.com/apps/',
        firebase:'https://appdistribution.firebase.google.com/', 'google-play':'https://play.google.com/apps/testing/'};
    if (value.startsWith(origins[platform])) return value;
}

function read(body:string):Snapshot {
    const data = JSON.parse(Buffer.from(body.slice(marker.length).split(' ')[0],'base64').toString());
    if (!positive(data.deployment) || !data.rows) throw new Error('Invalid delivery comment');
    const rows:Rows = {};
    for (const key of Object.keys(platforms) as Platform[]) {
        const r = data.rows[key];
        if (!r) continue;
        if (!positive(r.workflow) || !positive(r.run) || !positive(r.at) ||
            !pipeline.test(r.url) || !Object.hasOwn(phases,r.phase)) throw new Error('Invalid delivery row');
        rows[key] = {run:r.run,workflow:r.workflow,url:r.url,phase:r.phase,at:r.at,
            build:build(r.build),link:link(key,r.link)};
    }
    return {deployment:data.deployment, rows};
}

function readSnapshot(body:string):Snapshot {
    try {return read(body);}
    catch {throw new CommentError('existing comment has an invalid delivery snapshot');}
}

function render(repo:string, deployment:Json, snapshot:Snapshot):string {
    const channel = deployment.environment==='alpha' ? 'Alpha' : 'Beta';
    const sha = deployment.sha;
    const started = Date.parse(deployment.created_at);
    // Stable order across writers, independent of which platform finished first.
    const rows = Object.fromEntries(Object.entries(snapshot.rows).sort(([a],[b])=>a.localeCompare(b)));
    const lines = [marker+Buffer.from(JSON.stringify({...snapshot,rows})).toString('base64')+' -->',
        '### '+repo.split('/')[1]+' · '+channel+' deployment',
        '[`'+sha.slice(0,7)+'`](https://github.com/'+repo+'/commit/'+sha+') · Requested '+utc(started),
        '', '| Destination | Status | Build | Updated (UTC) | Links |','| --- | --- | --- | --- | --- |'];
    for (const key of Object.keys(platforms) as Platform[]) {
        const row = snapshot.rows[key];
        if (!row && !existsSync('.crow/'+key+'.yaml')) continue;
        if (!row) {lines.push('| '+platforms[key]+' | ⏱ Queued | — | — | — |');continue;}
        const links = ['[Logs #'+row.run+']('+row.url+'/'+row.workflow+')'];
        if (row.link) links.unshift('['+(key==='testflight'?'App Store Connect':'Open for testing')+']('+row.link+')');
        const seconds = Math.max(0, Math.round((row.at-started)/1000));
        const elapsed = Math.floor(seconds/60)+'m '+seconds%60+'s';
        lines.push('| '+[platforms[key], phases[row.phase], row.build ?? '—',
            utc(row.at)+' (+'+elapsed+')',links.join(' · ')].join(' | ')+' |');
    }
    return lines.join('\n');
}
function utc(ms:number):string {return new Date(ms).toISOString().slice(0,19).replace('T',' ')+' UTC';}

async function source(gh:Api, repo:string, d:Json):Promise<number|undefined> {
    const prefix='repos/'+repo+'/';
    if (d.environment==='alpha') {
        const pr = Number(d.payload?.pr_number);
        if (!positive(pr)) return;
        const live=await gh.request('GET',prefix+'pulls/'+pr);
        if (live.number===pr && live.state==='open' && live.head?.sha===d.sha && live.head.repo?.full_name===repo &&
            live.labels.some((label:Json)=>label.name==='alpha')) return pr;
    } else if (d.environment==='beta') {
        const pulls=await gh.request('GET',prefix+'commits/'+d.sha+'/pulls');
        return pulls.find((p:Json)=>p.merged_at && p.base.ref==='main' && p.merge_commit_sha===d.sha)?.number;
    }
}

async function comments(gh:Api,path:string,owner:number):Promise<Json[]> {
    const found:Json[]=[];
    for (let page=1;;page++) {
        const batch=await gh.request('GET',path+'?per_page=100&page='+page);
        found.push(...batch.filter((c:Json)=>c.user.id===owner && c.body?.startsWith(marker)));
        if (batch.length<100) return found;
    }
}

// A workflow retry gets a higher PID. Within one attempt the clock may tie
// or move backwards, but a terminal result always supersedes processing.
const rank:Record<Phase,number> = {building:1,uploading:2,processing:3,
    ready:4,distributed:4,submitted:4,draft:4,skipped:4,failed:4};
function merge(target:Snapshot, incoming:Snapshot) {
    if (incoming.deployment!==target.deployment) return;
    for (const key of Object.keys(platforms) as Platform[]) {
        const a=target.rows[key], b=incoming.rows[key];
        if (!b) continue;
        if (!a || (b.run-a.run || b.workflow-a.workflow || rank[b.phase]-rank[a.phase] || b.at-a.at)>0)
            target.rows[key]=b;
    }
}

export async function update(gh:Api,env:Env,phase:Phase|'queued',result:Json={},pause=sleep):Promise<string|undefined> {
    const repo=env.CI_REPO ?? '', sha=env.CI_COMMIT_SHA ?? '';
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(sha)) return 'invalid repository or commit';
    const prefix='repos/'+repo+'/';
    const id=phase==='queued' ? result.id : Number(env.CI_PIPELINE_FORGE_URL?.split('/').pop());
    if (!positive(id) || (phase!=='queued' &&
        env.CI_PIPELINE_FORGE_URL!=='https://api.github.com/'+prefix+'deployments/'+id)) return 'invalid deployment ID or URL';
    const d=await gh.request('GET',prefix+'deployments/'+id);
    if (d.id!==id || d.sha!==sha || (phase!=='queued' && d.environment!==env.CI_PIPELINE_DEPLOY_TARGET)) return 'deployment does not match this commit or channel';
    const pr=await source(gh,repo,d);
    if (!positive(pr)) return 'no eligible source PR for this deployment';
    const desired:Snapshot={deployment:id,rows:{}};
    if (phase!=='queued') {
        const key=env.CI_WORKFLOW_NAME as Platform;
        const run=Number(env.CI_PIPELINE_NUMBER), workflow=Number(env.CI_WORKFLOW_NUMBER), url=env.CI_PIPELINE_URL ?? '';
        if (!Object.hasOwn(platforms,key) || !positive(run) || !positive(workflow) ||
            !pipeline.test(url) || !url.endsWith('/'+run)) return 'invalid Crow workflow or pipeline metadata';
        desired.rows[key]={run,workflow,url,phase,at:Date.now(),
            build:build(result.buildNumber ?? result.buildVersion ?? result.versionCode),
            link:link(key,result.testingUri)};
    }
    const owner=(await gh.request('GET','user')).id;
    if (!positive(owner)) return 'GitHub returned no authenticated user ID';
    const path=prefix+'issues/'+pr+'/comments';
    // Independent Crow workflows can finish together. Merge each fresh read and
    // verify our write before leaving, including on a simultaneous first post.
    let created:number|undefined;
    for (let attempt=0;attempt<5;attempt++) {
        const matches=await comments(gh,path,owner);
        for (const c of matches) {
            const saved=readSnapshot(c.body);
            if (saved.deployment>id) return 'newer deployment already reported';
            merge(desired,saved);
        }
        const body=render(repo,d,desired);
        if (matches[0]?.body===body) {
            for (const extra of matches.slice(1)) {
                if (!created || extra.id!==created) continue;
                const address=prefix+'issues/comments/'+extra.id;
                const current=await gh.request('GET',address);
                if (current.user.id===owner && current.body===extra.body && readSnapshot(extra.body).deployment===id)
                    await gh.request('DELETE',address);
            }
            return;
        }
        if (await source(gh,repo,d)!==pr) return 'source PR changed before write';
        if (!matches.length) {
            if (attempt) continue;
            created=(await gh.request('POST',path,{body})).id;
        } else {
            const address=prefix+'issues/comments/'+matches[0].id;
            const current=await gh.request('GET',address);
            if (current.body!==matches[0].body || current.user.id!==owner) continue;
            await gh.request('PATCH',address,{body});
        }
        await pause(350+Math.random()*350);
    }
    throw new CommentError('could not verify the comment after five attempts');
}

// Delivery is authoritative. A comment permission or network failure must never
// retry an upload, expose credentials or mask the original command's exit code.
export async function report(env:Env,phase:Phase|'queued',result?:Json):Promise<void> {
    if (!env.CI_PIPELINE_URL || (phase!=='queued' && env.CI_PIPELINE_EVENT!=='deployment')) return;
    const label='Deployment comment ('+phase+')';
    if (!env.GH_TOKEN) {
        console.warn(label+' skipped — missing GH_TOKEN');
        return;
    }
    try {
        const skipped=await update(commentClient(env.GH_TOKEN),env,phase,result);
        if (skipped) console.warn(label+' skipped — '+skipped);
    }
    catch (error) {
        const detail=error instanceof CommentError ? error.message : 'unexpected deployment or comment data';
        console.warn(label+' — '+detail);
    }
}
