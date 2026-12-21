import {describe,test,expect} from 'vitest';
import {generateKeyPairSync,verify} from 'node:crypto';
import {appleToken,RestApi,HttpError} from '../src/http';
import {appId,groupId,preflight,inspectApple,testingNotes,distributeApple} from '../src/apple';
import {Apple,Github,config,env,noPause,pull,release} from './fixtures';
describe('Apple API and distribution',()=>{
    test('JWT signs an ES256 P1363 signature',()=>{
        const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
        const token=appleToken({ASC_KEY_ID:'key',ASC_ISSUER_ID:'issuer',ASC_PRIVATE_KEY:privateKey.export({type:'pkcs8',format:'pem'}).toString()},100);
        const parts=token.split('.');expect(JSON.parse(Buffer.from(parts[1],'base64url').toString()).exp).toBe(700);
        expect(verify('sha256',Buffer.from(parts[0]+'.'+parts[1]),{key:publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(parts[2],'base64url'))).toBe(true);
    });
    test('rejects cross-origin pagination before network',async()=>{await expect(new RestApi('https://api.example/v1/',()=> 'secret').request('GET','https://evil.example/steal')).rejects.toThrow('origin');});
    test('rejects pagination cycles',async()=>{const api=new RestApi('https://api.example/v1/',()=> 'token');api.request=async()=>({data:[],links:{next:'page'}});await expect(api.all('page')).rejects.toThrow('cycle');});
    test('GET retries transient errors',async()=>{let calls=0;const api=new RestApi('https://api.example/v1/',()=> 'token',(async()=>++calls<3?new Response('',{status:503}):Response.json({ok:true})),noPause);expect(await api.request('GET','apps')).toEqual({ok:true});expect(calls).toBe(3);});
    test('uncertain POST is never retried',async()=>{let calls=0;const api=new RestApi('https://api.example/v1/',()=> 'token',(async()=>{calls++;return new Response('',{status:503});}),noPause);await expect(api.request('POST','apps',{})).rejects.toThrow();expect(calls).toBe(1);});
    test('external group lookup requires exactly one external Testers group',async()=>{
        const api=new Apple();
        const group={id:'external',attributes:{name:'Testers',isInternalGroup:false}};
        for (const groups of [[],[group,group],[{...group,attributes:{name:'Other',isInternalGroup:false}}],[{...group,attributes:{name:'Testers',isInternalGroup:true}}]]) {
            api.all=async()=>groups;
            await expect(groupId(api,'123',env,true)).rejects.toThrow();
        }
        api.all=async()=>[group];
        expect(await groupId(api,'123',env,true)).toBe('external');
    });
    test('inspection and preflight use the exact bundle among prefix matches',async()=>{
        const api=new Apple(), other=api.all.bind(api);
        const app=(id:string,suffix:string)=>({id,attributes:{bundleId:config.bundleId+suffix}});
        api.all=async path=>path.startsWith('apps?')
            ? [app('456','.demo'),app('123',''),app('789','.mac')] : other(path);
        expect((await inspectApple(api,config)).appId).toBe('123');
        expect(await preflight(api,new Github(),config,env)).toEqual(['123','g']);
        expect(api.writes).toEqual([]);
    });
    test('partial, missing and duplicate identities cannot select an app',async()=>{
        const api=new Apple(),exact={id:'123',attributes:{bundleId:config.bundleId}};
        for (const apps of [[],[{id:'123'}],[{attributes:exact.attributes}],
                            [{id:'123',attributes:{bundleId:config.bundleId+'.demo'}}],
                            [exact,{...exact,id:'456'}]]) {
            api.all=async()=>apps;
            await expect(appId(api,config)).rejects.toThrow('exactly one');
        }
        expect(api.writes).toEqual([]);
    });
    test('wrong live app identity is rejected',async()=>{const api=new Apple();api.app='999';await expect(appId(api,config)).rejects.toThrow('identity');});
    test('external group cannot masquerade as internal',async()=>{const api=new Apple();api.internal=false;await expect(groupId(api,'123',env)).rejects.toThrow('group type');});
    test('automatic distribution is rejected',async()=>{const api=new Apple();api.automatic=true;await expect(groupId(api,'123',env)).rejects.toThrow('automatic');});
    test('inspection performs no writes',async()=>{const api=new Apple();expect((await inspectApple(api,config)).appId).toBe('123');expect(api.writes).toEqual([]);});
    test('recovery of assigned build does not assign twice',async()=>{const api=new Apple();api.assigned=true;api.externalAssigned=true;await distributeApple(api,new Github(),config,env,release,noPause);expect(api.writes.filter(x=>x.path.endsWith('/relationships/builds'))).toHaveLength(0);});
    test('Beta deployments reach internal Beta and external Testers and submit beta review',async()=>{
        const api=new Apple();const result=await distributeApple(api,new Github(),config,
            {...env,CI_PIPELINE_EVENT:'deployment',CI_PIPELINE_DEPLOY_TARGET:'beta'},release,noPause);
        expect(result.assigned).toBe(true);
        expect(api.writes.filter(x=>x.path.endsWith('/relationships/builds')).map(x=>x.path)).toEqual([
            'betaGroups/g/relationships/builds','betaGroups/external/relationships/builds']);
        expect(api.writes.some(x=>x.method==='POST' && x.path==='betaAppReviewSubmissions')).toBe(true);
    });
    test('Beta requires the external Testers group before making writes',async()=>{
        const api=new Apple(),all=api.all.bind(api);
        api.all=async path=>(await all(path)).filter(item=>item.id!=='external');
        await expect(distributeApple(api,new Github(),config,env,release,noPause)).rejects.toThrow('Testers');
        expect(api.writes).toEqual([]);
    });
    test('Alpha assigns only the internal group and never submits external review',async()=>{
        const api=new Apple(),all=api.all.bind(api);
        api.all=async path=>(await all(path)).filter(item=>item.id!=='external').map(item=>
            item.id==='g'?{...item,attributes:{...item.attributes,name:'Alpha'}}:item);
        await distributeApple(api,new Github([pull()]),config,{...env,CHANNEL:'Alpha',PR_NUMBER:'7',
            CI_PIPELINE_EVENT:'deployment',CI_PIPELINE_DEPLOY_TARGET:'alpha'},release,noPause);
        expect(api.writes.filter(x=>x.path.endsWith('/relationships/builds')).map(x=>x.path)).toEqual(['betaGroups/g/relationships/builds']);
        expect(api.writes.some(x=>x.path.includes('betaAppReview'))).toBe(false);
    });
    test('recovery keeps an existing external beta review submission',async()=>{
        const api=new Apple(),request=api.request.bind(api);api.assigned=true;api.externalAssigned=true;
        api.request=async(method,path,body)=>path.endsWith('/betaAppReviewSubmission')?{data:{id:'review'}}:request(method,path,body);
        await distributeApple(api,new Github(),config,env,release,noPause);
        expect(api.writes.some(x=>x.path==='betaAppReviewSubmissions')).toBe(false);
    });
    test('compliance failure never manufactures an answer',async()=>{const api=new Apple();api.ready=false;await expect(distributeApple(api,new Github(),config,env,release,noPause)).rejects.toThrow('export compliance');expect(api.writes).toEqual([]);});
    test('rejected upload is not distributed',async()=>{const api=new Apple();api.processing='INVALID';await expect(distributeApple(api,new Github(),config,env,release,noPause)).rejects.toThrow('rejected');expect(api.writes).toEqual([]);});
    test('group propagation 404 is retried with fresh guard',async()=>{const api=new Apple(),original=api.request.bind(api);let writes=0;api.request=async(method,path,body)=>{if (path.endsWith('/relationships/builds') && writes++===0) throw new HttpError(404,'not propagated');return original(method,path,body);};await distributeApple(api,new Github(),config,env,release,noPause);expect(writes).toBe(3);});
    test('group auth failure is never retried',async()=>{const api=new Apple(),original=api.request.bind(api);let writes=0;api.request=async(method,path,body)=>{if (path.endsWith('/relationships/builds')) {writes++;throw new HttpError(403,'forbidden');}return original(method,path,body);};await expect(distributeApple(api,new Github(),config,env,release,noPause)).rejects.toThrow('forbidden');expect(writes).toBe(1);});
    test('notes extract requested test section',()=>{const text=testingNotes({title:'Try it',body:'## What to test\r\n<!-- hint -->\nPress button.\n## Details\nOther'});expect(text).toContain('Press button.');expect(text).not.toContain('Other');expect(text).not.toContain('hint');});
    test('notes use a descriptive title or the exact fallback',()=>{
        expect(testingNotes({title:'Fix muted coin audio',body:'## What to test\n<!-- hint -->'})).toBe('Fix muted coin audio');
        for (const pull of [undefined,{title:'chore: bump tools'},{title:'',body:'## What to test\n<!-- hint -->'}])
            expect(testingNotes(pull)).toBe('This update includes bug fixes and performance improvements.');
    });
});

test('review rejection includes Apple diagnostics and the HTTP status', async () => {
    const errors = [{code:'INVALID', title:'Invalid submission', detail:'Missing review contact'}];
    const api = new RestApi('https://api.appstoreconnect.apple.com/v1/', () => 'token',
        async () => Response.json({errors}, {status:422}));
    await expect(api.request('POST','betaAppReviewSubmissions',{})).rejects.toMatchObject({
        status:422, message:expect.stringContaining('INVALID — Invalid submission — Missing review contact'),
    });
});
