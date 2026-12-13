import {expect,test,vi} from 'vitest';
import {type Env,type Json} from '../src/core';
import {update,report} from '../src/progress';
import {Github,env,pull,sha} from './fixtures';

const job:Env={...env,CI_PIPELINE_EVENT:'deployment',CI_PIPELINE_DEPLOY_TARGET:'alpha',
    CI_PIPELINE_FORGE_URL:'https://api.github.com/repos/org/pilot/deployments/11',
    CI_WORKFLOW_NAME:'testflight',CI_WORKFLOW_NUMBER:'2',CI_PIPELINE_URL:'https://ci.example.org/repos/4/pipeline/1'};
const instant=async()=>{};
function fixture(){
    const gh=new Github();
    const deployment:Json={id:11,sha,environment:'alpha',payload:{pr_number:'7'},created_at:new Date().toISOString()};
    const pr:Json={...pull(),state:'open'};
    const list:Json[]=[];
    let next=100;
    gh.request=async(method,path,data)=>{
        if(path==='user') return {id:42};
        if(path.endsWith('/deployments/'+deployment.id)) return deployment;
        if(path.endsWith('/pulls/7')) return pr;
        if(path.endsWith('/commits/'+sha+'/pulls')) return [pr];
        if(path.startsWith('repos/org/pilot/issues/7/comments?')) return structuredClone(list);
        if(path.endsWith('issues/7/comments') && method==='POST'){
            list.push({id:++next,user:{id:42},...data}); return {id:next};
        }
        const index=list.findIndex(c=>path==='repos/org/pilot/issues/comments/'+c.id);
        if(index<0) throw new Error(path);
        if(method==='DELETE') list.splice(index,1);
        if(method==='PATCH') Object.assign(list[index],data);
        return {...list[index]};
    };
    return {gh,pr,deployment,list};
}

test('one comment carries the commit, both tester results, timestamps and workflow links',async()=>{
    const {gh,deployment,list}=fixture();
    await update(gh,env,'queued',deployment,instant);
    await update(gh,job,'building',{},instant);
    expect(list[0].body).toContain('Building');
    await update(gh,job,'processing',{buildNumber:'101'},instant);
    expect(list[0].body).toContain('Processing');
    await update(gh,job,'ready',{buildNumber:'101'},instant);
    const uri='https://appdistribution.firebase.google.com/testerapps/1:123:android:abc/releases/abc';
    await update(gh,{...job,CI_WORKFLOW_NAME:'firebase',CI_WORKFLOW_NUMBER:'3'},'distributed',
        {testingUri:uri,buildVersion:'201',binaryDownloadUri:'secret'},instant);
    expect(list).toHaveLength(1);
    for(const value of [sha,'UTC','101','201','Ready for testers','Distributed',uri,'pipeline/1/2','pipeline/1/3'])
        expect(list[0].body).toContain(value);
    expect(Buffer.from(list[0].body.split(' ')[2],'base64').toString()).not.toContain('secret');
});
test('tied timestamps cannot hide completion or regress to an earlier phase',async()=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(1700000000000);
    try {
        const {gh,list}=fixture();
        for (const phase of ['building','uploading','processing','ready','building'] as const)
            await update(gh,job,phase,{},instant);
        expect(list[0].body).toContain('Ready for testers');
    } finally {clock.mockRestore();}
});
test('later deployment and retry cannot be overwritten by an older failure',async()=>{
    const {gh,deployment,list}=fixture();
    await update(gh,{...job,CI_WORKFLOW_NUMBER:'9'},'ready',{},instant);
    await update(gh,job,'failed',{},instant);
    expect(list[0].body).toContain('Ready for testers');
    deployment.id=12;
    await update(gh,env,'queued',deployment,instant);
    deployment.id=11;
    await update(gh,job,'failed',{},instant);
    expect(list[0].body).not.toMatch(/Ready for testers|Failed/);
});
test('different platforms finishing concurrently converge and preserve other authors',async()=>{
    const {gh,list}=fixture();
    await update(gh,job,'building',{},instant);
    list[0].user.id=88;
    const original=list[0].body;
    await Promise.all([update(gh,job,'ready',{},instant),
        update(gh,{...job,CI_WORKFLOW_NAME:'google-play'},'failed',{},instant)]);
    expect(list).toHaveLength(2);
    expect(list[0].body).toBe(original);
    expect(list[1].body).toContain('Ready for testers');
    expect(list[1].body).toContain('Failed');
});
test('ignores fork, closed, unlabelled, stale and unrelated deployments',async()=>{
    for(const edit of [{state:'closed'},{labels:[]},{head:{sha:'new'}},{head:{sha,repo:{full_name:'other/pilot'}}}]){
        const {gh,pr,list}=fixture();
        Object.assign(pr,edit);
        await update(gh,job,'ready',{},instant);
        expect(list).toHaveLength(0);
    }
    const {gh,list}=fixture();
    await update(gh,{...job,CI_PIPELINE_DEPLOY_TARGET:'beta'},'ready',{},instant);
    await update(gh,{...job,CI_PIPELINE_FORGE_URL:'https://example.org/11'},'ready',{},instant);
    expect(list).toHaveLength(0);
});
test('Beta requires the exact merged main PR and never publishes arbitrary Markdown or signed URLs',async()=>{
    const {gh,pr,deployment,list}=fixture();
    deployment.environment='beta';
    const beta={...job,CI_PIPELINE_DEPLOY_TARGET:'beta',CI_WORKFLOW_NAME:'firebase'};
    Object.assign(pr,{merged_at:'today',base:{ref:'main'},merge_commit_sha:'other'});
    await update(gh,beta,'distributed',{},instant);
    expect(list).toHaveLength(0);
    pr.merge_commit_sha=sha;
    await update(gh,beta,'distributed',{testingUri:'https://bad.example/?token=x',buildVersion:'@everyone |'},instant);
    expect(list[0].body).toContain('Beta deployment');
    expect(list[0].body).not.toMatch(/bad.example|@everyone/);
});
test('missing comment permissions cannot fail an upload or expose an error body',async()=>{
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    vi.stubGlobal('fetch',async()=>{throw new Error('secret');});
    try {
        await report({...job,GH_TOKEN:'secret'},'ready');
        expect(warn).toHaveBeenCalledOnce();
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    } finally {vi.unstubAllGlobals();warn.mockRestore();}
});
