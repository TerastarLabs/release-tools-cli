import {describe,test,expect} from 'vitest';
import {type FirebaseApi,publishFirebase,firebaseUpload,firebaseApp,verifyFirebaseTarget} from '../src/firebase';
import {type Json,withPrivateDir} from '../src/core';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Github,env} from './fixtures';
const appId='1:123:android:abc',app=firebaseApp(appId);
class Firebase implements FirebaseApi {
    calls:string[]=[];group:string[]=[];pending=false;wrong=false;error=false;
    async upload(){this.calls.push('upload');return this.pending?{done:false,name:app+'/releases/-/operations/op'}:this.result();}
    result():Json {return this.error?{done:true,error:{code:400,message:'invalid binary'}}:{done:true,response:{release:{name:(this.wrong?'projects/999/apps/wrong':app)+'/releases/release'}}};}
    async operation(){this.calls.push('poll');return this.result();}
    async notes(){this.calls.push('notes');}
    async distribute(_name:string,groups:string[]){this.calls.push('distribute');this.group=groups;}
}
describe('Firebase typed distribution',()=>{
    for (const [channel,groups] of [['Alpha',['alpha']],['Beta',['beta','testers']]] as const) test(channel+' reaches its tester groups',async()=>{const api=new Firebase();await publishFirebase(api,appId,'app.apk',channel,'notes',async()=>{},async()=>{});expect(api.group).toEqual(groups);});
    test('pending upload is polled',async()=>{const api=new Firebase();api.pending=true;await publishFirebase(api,appId,'app.apk','Alpha','notes',async()=>{},async()=>{});expect(api.calls).toContain('poll');});
    test('changed source stops before upload',async()=>{const api=new Firebase();await expect(publishFirebase(api,appId,'app.apk','Alpha','notes',async()=>{throw new Error('candidate changed');})).rejects.toThrow('changed');expect(api.calls).toEqual([]);});
    test('changed source after processing prevents distribution',async()=>{const api=new Firebase();let count=0;await expect(publishFirebase(api,appId,'app.apk','Alpha','notes',async()=>{if (++count===2)throw new Error('candidate changed');})).rejects.toThrow();expect(api.calls).not.toContain('distribute');});
    test('wrong returned app identity is rejected',async()=>{const api=new Firebase();api.wrong=true;await expect(publishFirebase(api,appId,'app.apk','Alpha','notes',async()=>{})).rejects.toThrow('identity');});
    test('invalid binary is never distributed',async()=>{const api=new Firebase();api.error=true;await expect(publishFirebase(api,appId,'app.apk','Alpha','notes',async()=>{})).rejects.toThrow('invalid binary');expect(api.calls).not.toContain('distribute');});
    test('invalid app ID cannot reach an API',async()=>{const api=new Firebase();await expect(publishFirebase(api,'fixture','app.apk','Alpha','notes',async()=>{})).rejects.toThrow('Android Firebase');expect(api.calls).toEqual([]);});
});

test('configured Firebase project and Android registration must agree before build', async () => {
    const target = {projectId: 'example-project', appId};
    await verifyFirebaseTarget(target, async url => {
        expect(new URL(url).pathname).toBe('/v1beta1/projects/example-project/androidApps/1%3A123%3Aandroid%3Aabc');
        return target;
    });
    for (const wrong of [{...target, projectId: 'other-project'}, {...target, appId: '1:123:android:def'}]) {
        await expect(verifyFirebaseTarget(target, async () => wrong)).rejects.toThrow('does not match');
    }
});

test('registration failure identifies the target and Google diagnostic', async () => {
    const error = {status:'NOT_FOUND', message:'Requested entity was not found.'};
    await expect(verifyFirebaseTarget({projectId:'example',appId}, async () => {
        throw Object.assign(new Error('lookup failed'), {response:{status:404,data:{error}}});
    })).rejects.toThrow(`registration lookup for example/${appId}: 404 — NOT_FOUND — Requested entity was not found.`);
});

test('a superseded Alpha deployment skips Firebase before authenticating', async () => {
    await withPrivateDir(async directory => {
        const apk = join(directory, 'app.apk');
        await writeFile(apk, 'fixture');
        const deployment = {...env, CI_PIPELINE_EVENT:'deployment', CI_PIPELINE_DEPLOY_TARGET:'alpha'};
        await expect(firebaseUpload({projectId:'example',appId}, deployment, new Github(), apk)).resolves.toBeNull();
    });
});
