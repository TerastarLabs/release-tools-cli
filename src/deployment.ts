import {type Env, type Json, required} from './core';
import {type Api} from './http';
export type Selection = [channel: 'Alpha' | 'Beta' | '', sha: string, pr: string];
export const empty = (): Selection => ['', '', ''];
export async function candidate(api: Api, env: Env, repository = required(env,'CI_REPO')): Promise<Selection> {
    if (repository !== required(env,'CI_REPO')) throw new Error('Release repository differs from CI repository');
    const prefix = `repos/${repository}/`; const prs: Json[] = [];
    for (let page=1;;page++) {
        const batch = await api.request('GET',prefix+`pulls?state=open&per_page=100&page=${page}`);
        prs.push(...batch); if (batch.length<100) break;
    }
    const alpha = prs.filter(pr => pr.labels.some((label: Json)=>label.name==='alpha'));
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
    const [name,sha,pr] = selected;
    if (channel === 'alpha') {
        if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid Alpha head');
        const existing = await api.request('GET',`repos/${required(env,'CI_REPO')}/deployments?environment=alpha&sha=${sha}&per_page=1`);
        if (!Array.isArray(existing)) throw new Error('Invalid deployment history');
        if (existing.length) {
            if (existing[0].sha !== sha || existing[0].environment !== 'alpha')
                throw new Error('Unexpected deployment history');
            console.log(`Alpha already requested for ${sha}`);
            return null;
        }
    }
    const result = await api.request('POST',`repos/${required(env,'CI_REPO')}/deployments`,{
        ref:sha, environment:channel, auto_merge:false, required_contexts:[], production_environment:false,
        description:`${name} from ${pr ? 'PR #'+pr : 'main'}`,payload:{pr_number:pr,source_pipeline:env.CI_PIPELINE_NUMBER ?? ''}});
    if (!result.id || result.sha!==sha) throw new Error('GitHub did not create requested deployment');
    console.log(`Created ${name} deployment ${result.id} for ${sha}`);return result;
}
