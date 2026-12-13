import {describe,test,expect} from 'vitest';
import {candidate,deploy,empty,guard,reconcileAlpha} from '../src/deployment';
import {Github,env,pull,sha} from './fixtures';
import {type Json} from '../src/core';
describe('deployment contract',()=>{
    test('current main selects Beta without Alpha',async()=>{expect(await candidate(new Github(),env)).toEqual(['Beta',sha,'']);});
    test('stale main never selects Beta',async()=>{expect(await candidate(new Github([],'new'),env)).toEqual(empty());});
    test('feature pushes never select Beta',async()=>{expect(await candidate(new Github(),{...env,CI_COMMIT_BRANCH:'feature'})).toEqual(empty());});
    test('any open Alpha PR blocks Beta',async()=>{expect(await candidate(new Github([pull()]),env)).toEqual(empty());});
    test('draft and fork Alpha PRs block Beta',async()=>{const p=pull();p.draft=true;p.head.repo.full_name='fork/pilot';expect(await candidate(new Github([p]),env)).toEqual(empty());});
    test('exact head and PR label select Alpha',async()=>{expect(await candidate(new Github([pull()]),{...env,CI_PIPELINE_EVENT:'pull_request_edited',CI_COMMIT_PULL_REQUEST:'7'})).toEqual(['Alpha',sha,'7']);});
    for (const change of ['label','head','repo','number','closed']) test('invalid Alpha source: '+change,async()=>{
        const p=pull();if (change==='label') p.labels=[{name:'tag:alpha'}];if (change==='head') p.head.sha='new';if (change==='repo') p.head.repo.full_name='fork/repo';if (change==='number') p.number=8;
        expect(await candidate(new Github(change==='closed'?[]:[p]),{...env,CI_PIPELINE_EVENT:'pull_request',CI_COMMIT_PULL_REQUEST:'7'})).toEqual(empty());
    });
    test('deployment selects Alpha without PR metadata',async()=>{expect(await candidate(new Github([pull()]),{...env,CI_PIPELINE_EVENT:'deployment',CI_PIPELINE_DEPLOY_TARGET:'alpha'})).toEqual(['Alpha',sha,'7']);});
    test('deployment selects Beta without branch metadata',async()=>{expect(await candidate(new Github(),{...env,CI_PIPELINE_EVENT:'deployment',CI_PIPELINE_DEPLOY_TARGET:'beta',CI_COMMIT_BRANCH:sha})).toEqual(['Beta',sha,'']);});
    test('unsupported target never releases',async()=>{expect(await candidate(new Github(),{...env,CI_PIPELINE_EVENT:'deployment',CI_PIPELINE_DEPLOY_TARGET:'production'})).toEqual(empty());});
    test('release/tag/closed PR events never release',async()=>{for (const event of ['release','tag','pull_request_closed']) expect(await candidate(new Github(),{...env,CI_PIPELINE_EVENT:event})).toEqual(empty());});
    test('paginated Alpha PR blocks Beta',async()=>{const gh=new Github();gh.request=async(_method,path)=>new URL('https://example.invalid/'+path).searchParams.get('page')==='1'?Array(100).fill({labels:[]}):new URL('https://example.invalid/'+path).searchParams.get('page')==='2'?[pull()]:{object:{sha}};expect(await candidate(gh,env)).toEqual(empty());});
    test('config cannot select a different repository',async()=>{await expect(candidate(new Github(),env,'other/repo')).rejects.toThrow('repository');});
    test('manual recovery retains same live selection',async()=>{expect(await candidate(new Github(),{...env,CI_PIPELINE_EVENT:'manual'})).toEqual(['Beta',sha,'']);});
    test('guard rejects changed source',async()=>{await expect(guard(new Github(),{...env,SOURCE_SHA:'old'})).rejects.toThrow('candidate changed');});
    test('guard accepts matching source',async()=>{await guard(new Github(),env);});
    test('producer pins SHA and disables auto-merge',async()=>{
        const gh=new Github();let body:Json={};const original=gh.request.bind(gh);gh.request=async(method,path,data)=>{if (method==='POST'){body=data!;return {id:12,sha};}return original(method,path);};
        await deploy(gh,env,'beta');expect(body.ref).toBe(sha);expect(body.auto_merge).toBe(false);expect(body.required_contexts).toEqual([]);
    });
    test('ineligible producer writes nothing',async()=>{expect(await deploy(new Github([pull()]),env,'beta')).toBeNull();});
});

describe('Alpha deployment history', () => {
    const alpha = {...env, CI_PIPELINE_EVENT:'pull_request_edited', CI_COMMIT_PULL_REQUEST:'7'};
    function fixture() {
        const pr = {...pull(), state:'open'};
        const history: Json[] = [];
        const api = new Github([pr]);
        const original = api.request.bind(api);
        api.request = async (method,path,body) => {
            if (method === 'GET' && path === `repos/org/pilot/deployments?environment=alpha&sha=${pr.head.sha}&per_page=1`)
                return history.filter(d => d.sha === pr.head.sha && d.environment === 'alpha');
            if (method === 'GET' && path === 'repos/org/pilot/pulls/7') return pr;
            if (method === 'POST' && path === 'repos/org/pilot/deployments') {
                const deployment = {id:history.length+1, sha:body!.ref, environment:body!.environment};
                history.push(deployment);
                return deployment;
            }
            return original(method,path,body);
        };
        return {api,pr,history};
    }
    test('edits, re-labelling and retries reuse the same SHA, a new head can deploy', async () => {
        const {api,pr,history} = fixture();
        history.push({environment:'beta',sha});
        await deploy(api,alpha,'alpha');
        expect(await deploy(api,alpha,'alpha')).toBeNull();
        pr.labels = [];
        await deploy(api,alpha,'alpha');
        pr.labels = [{name:'alpha'}];
        await deploy(api,alpha,'alpha');
        pr.head.sha = 'b'.repeat(40);
        await deploy(api,{...alpha,CI_COMMIT_SHA:pr.head.sha},'alpha');
        expect(history.filter(d=>d.environment==='alpha').map(d=>d.sha)).toEqual([sha,pr.head.sha]);
    });
    test('a fork does not reach deployment history or creation', async () => {
        const {api,pr} = fixture();
        pr.head.repo.full_name = 'another/pilot';
        api.request = async (_,path) => {
            expect(path).toContain('/pulls?state=open');
            return [pr];
        };
        expect(await deploy(api,alpha,'alpha')).toBeNull();
    });
    test('a closed PR or changed head after lookup cannot deploy', async () => {
        for (const change of [{state:'closed'}, {head:{...pull().head,sha:'c'.repeat(40)}}]) {
            const {api,pr,history} = fixture();
            const request = api.request;
            api.request = async (method,path,body) => path.endsWith('/pulls/7') ? {...pr,...change} : request(method,path,body);
            expect(await deploy(api,alpha,'alpha')).toBeNull();
            expect(history).toEqual([]);
        }
    });
    test('a failed history lookup fails closed', async () => {
        const {api,history} = fixture();
        const request = api.request;
        api.request = async (method,path,body) => {
            if (path.includes('/deployments?')) throw new Error('history unavailable');
            return request(method,path,body);
        };
        await expect(deploy(api,alpha,'alpha')).rejects.toThrow('history unavailable');
        expect(history).toEqual([]);
    });
    const schedule = {...env,CI_PIPELINE_EVENT:'cron',CI_REPO_DEFAULT_BRANCH:'main',CI_COMMIT_REF:'refs/heads/main'};
    test('only a trusted main schedule can start reconciliation',async()=>{
        for (const change of [{CI_PIPELINE_EVENT:'pull_request'}, {CI_PIPELINE_EVENT:'pull_request_edited'},
            {CI_PIPELINE_EVENT:'manual'}, {CI_COMMIT_REF:'refs/pull/7/merge'}, {CI_COMMIT_BRANCH:'feature'},
            {CI_REPO_DEFAULT_BRANCH:'other'}]) {
            const {api,history} = fixture();
            await expect(reconcileAlpha(api,{...schedule,...change})).rejects.toThrow('scheduled main');
            expect(history).toEqual([]);
        }
    });
    test('stale main schedules and fork-only scans create nothing', async()=>{
        const {api,pr,history} = fixture();
        await reconcileAlpha(api,{...schedule,CI_COMMIT_SHA:'old'});
        pr.head.repo.full_name='fork/pilot';
        await reconcileAlpha(api,schedule);
        expect(history).toEqual([]);
    });
    test('scans each eligible SHA once, skips forks and missing repositories, ignores prior deployments',async()=>{
        const {api,pr,history} = fixture();
        const original = api.request;
        const other = {...pr,number:11,head:{...pr.head,sha:'b'.repeat(40)}};
        api.prs = [{...pr,head:{...pr.head,repo:null}}, {...pr,head:{...pr.head,repo:{full_name:'fork/test'}}},
            pr, {...pr,number:8},other];
        api.request = async (method,path,body) => {
            if (path.endsWith('/pulls/11')) return other;
            if (path.endsWith('sha='+other.head.sha+'&per_page=1')) return history.filter(d=>d.sha===other.head.sha);
            return original(method,path,body);
        };
        await reconcileAlpha(api,schedule);
        await reconcileAlpha(api,schedule);
        expect(history.map(d=>d.sha)).toEqual([sha,other.head.sha]);
    });
});
