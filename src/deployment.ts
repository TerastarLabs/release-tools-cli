import {type Env, type Json, required} from './core';
import {type Api} from './http';
export type Selection = [channel: 'Alpha' | 'Beta' | '', sha: string, pr: string];
export const empty = (): Selection => ['', '', ''];
async function alphaPulls(api: Api, repository: string): Promise<Json[]> {
    const prefix = `repos/${repository}/`; const prs: Json[] = [];
    for (let page=1;;page++) {
        const batch = await api.request('GET',prefix+`pulls?state=open&per_page=100&page=${page}`);
        prs.push(...batch); if (batch.length<100) break;
    }
    return prs.filter(pr => pr.labels.some((label: Json)=>label.name==='alpha'));
}

export async function candidate(api: Api, env: Env, repository = required(env,'CI_REPO')): Promise<Selection> {
    if (repository !== required(env,'CI_REPO')) throw new Error('Release repository differs from CI repository');
    const prefix = `repos/${repository}/`;
    const alpha = await alphaPulls(api, repository);
    const event = env.CI_PIPELINE_EVENT ?? '', sha = required(env,'CI_COMMIT_SHA'), target=env.CI_PIPELINE_DEPLOY_TARGET;
    if (event==='deployment' && target!=='alpha' && target!=='beta') return empty();
    const beta = (event==='deployment' && target==='beta') ||
        (['push','manual'].includes(event) && env.CI_COMMIT_BRANCH==='main');
    if (beta) {
        const head = await api.request('GET',prefix+'git/ref/heads/main');
        return !alpha.length && head.object.sha===sha ? ['Beta',sha,''] : empty();
    }
    if (['pull_request','pull_request_edited','manual'].includes(event) || (event==='deployment' && target==='alpha')) {
        for (const pr of alpha) {
            const matches = event==='deployment' || String(pr.number)===env.CI_COMMIT_PULL_REQUEST ||
                (event==='manual' && pr.head.ref===env.CI_COMMIT_BRANCH);
            if (matches && pr.head.sha===sha && pr.head.repo?.full_name===repository) return ['Alpha',sha,String(pr.number)];
        }
    }
    return empty();
}
export function selectedEnv(env: Env, selection: Selection): Env {
    return {...env, CHANNEL:selection[0], SOURCE_SHA:selection[1], PR_NUMBER:selection[2]};
}
export async function guard(api: Api, env: Env, repository?: string): Promise<void> {
    const selected = await candidate(api,env,repository);
    if (!selected[0] || selected.some((value,index)=>value!==[env.CHANNEL,env.SOURCE_SHA,env.PR_NUMBER ?? ''][index]))
        throw new Error('Release candidate changed; refusing distribution');
}
export async function deploy(api: Api, env: Env, channel: 'alpha'|'beta'): Promise<Json | null> {
    const selected = await candidate(api,env);
    if (selected[0].toLowerCase()!==channel) {console.log(`No eligible ${channel} deployment`);return null;}
    return createDeployment(api,env,channel,selected[1],selected[2]);
}

// Only the scheduled job on the trusted default branch enumerates PR heads.
// It never checks out PR code or reads workflow inputs from the PR.
export async function reconcileAlpha(api: Api, env: Env): Promise<void> {
    const repository = required(env,'CI_REPO');
    if (env.CI_PIPELINE_EVENT !== 'cron' || env.CI_COMMIT_REF !== 'refs/heads/main' ||
        env.CI_REPO_DEFAULT_BRANCH !== 'main' || env.CI_COMMIT_BRANCH !== 'main')
        throw new Error('Alpha reconciliation requires a scheduled main checkout');
    const main = await api.request('GET',`repos/${repository}/git/ref/heads/main`);
    if (main.object.sha !== required(env,'CI_COMMIT_SHA')) return;
    const seen = new Set<string>();
    for (const pr of await alphaPulls(api,repository)) {
        if (pr.head?.repo?.full_name !== repository || seen.has(pr.head.sha)) continue;
        seen.add(pr.head.sha);
        await createDeployment(api,env,'alpha',pr.head.sha,String(pr.number));
    }
}

async function createDeployment(api: Api, env: Env, channel: 'alpha'|'beta',
    sha: string, pr: string): Promise<Json | null> {
    const repository = required(env,'CI_REPO');
    if (channel === 'alpha') {
        if (!/^[a-f0-9]{40}$/.test(sha) || !/^[1-9][0-9]*$/.test(pr)) throw new Error('Invalid Alpha head');
        const existing = await api.request('GET',`repos/${repository}/deployments?environment=alpha&sha=${sha}&per_page=1`);
        if (!Array.isArray(existing)) throw new Error('Invalid deployment history');
        if (existing.length) {
            if (existing[0].sha !== sha || existing[0].environment !== 'alpha')
                throw new Error('Unexpected deployment history');
            console.log(`Alpha already requested for ${sha}`);
            return null;
        }
        // A label, source repository or head may have changed during the history read.
        const live = await api.request('GET',`repos/${repository}/pulls/${pr}`);
        if (live.state !== 'open' || live.number !== Number(pr) || live.head?.repo?.full_name !== repository ||
            live.head.sha !== sha || !live.labels.some((label: Json) => label.name === 'alpha')) return null;
    }
    const name = channel === 'alpha' ? 'Alpha' : 'Beta';
    const result = await api.request('POST',`repos/${repository}/deployments`,{
        ref:sha, environment:channel, auto_merge:false, required_contexts:[], production_environment:false,
        description:`${name} from ${pr ? 'PR #'+pr : 'main'}`,payload:{pr_number:pr,source_pipeline:env.CI_PIPELINE_NUMBER ?? ''}});
    if (!result.id || result.sha!==sha) throw new Error('GitHub did not create requested deployment');
    console.log(`Created ${name} deployment ${result.id} for ${sha}`);return result;
}
