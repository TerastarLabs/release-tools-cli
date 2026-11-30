import {describe,test,expect} from 'bun:test';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {generateKeyPairSync,verify} from 'node:crypto';
import {OAuth2Client,JWT} from 'google-auth-library';
import {androidpublisher} from '@googleapis/androidpublisher';
import {firebaseappdistribution} from '@googleapis/firebaseappdistribution';
import {googlePlay} from '../src/play';import {googleFirebase} from '../src/firebase';
const auth=()=>{const client=new OAuth2Client();client.setCredentials({access_token:'fixture-token',expiry_date:Date.now()+3600_000});return client;};
describe('official Google SDKs running on Bun',()=>{
    test('service-account RSA token signing works on Bun',async()=>{
        const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
        const client=new JWT({email:'fixture@example.com',key:privateKey.export({type:'pkcs8',format:'pem'}).toString(),scopes:['https://www.googleapis.com/auth/androidpublisher']});
        client.useJWTAccessWithScope=true;
        const headers=await client.getRequestHeaders('https://androidpublisher.googleapis.com/'),token=headers.get('authorization')!.split(' ')[1],parts=token.split('.');
        expect(JSON.parse(Buffer.from(parts[1],'base64url').toString()).scope).toBe('https://www.googleapis.com/auth/androidpublisher');
        expect(verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),publicKey,Buffer.from(parts[2],'base64url'))).toBe(true);
    });
    test('Play SDK streams exact AAB bytes with authentication',async()=>{
        let body='',path='',authorization='';
        const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async request=>{
            body=await request.text();path=new URL(request.url).pathname;authorization=request.headers.get('authorization') ?? '';
            return Response.json({versionCode:123,sha256:'fixture'});
        }});
        const root=await mkdtemp(join(tmpdir(),'release-tools-sdk-'));
        try {
            const file=join(root,'app.aab');await writeFile(file,'exact binary bytes');
            const client=androidpublisher({version:'v3',auth:auth(),rootUrl:server.url.toString()});
            const result=await googlePlay({},client).upload('net.example.pilot','edit',file);
            expect(result.versionCode).toBe(123);expect(body).toBe('exact binary bytes');
            expect(path).toBe('/upload/androidpublisher/v3/applications/net.example.pilot/edits/edit/bundles');
            expect(authorization).toBe('Bearer fixture-token');
        } finally {server.stop(true);await rm(root,{recursive:true,force:true});}
    });
    test('Play commit 503 is attempted once and reports no headers',async()=>{
        let requests=0;const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>{requests++;return Response.json({error:{message:'ambiguous commit'}},{status:503});}});
        try {
            const api=googlePlay({},androidpublisher({version:'v3',auth:auth(),rootUrl:server.url.toString()}));
            let message='';try {await api.commit('net.example.pilot','edit');}catch(error:any){message=error.message;}
            expect(message).toContain('ambiguous commit');expect(message).not.toContain('fixture-token');expect(requests).toBe(1);
        } finally {server.stop(true);}
    });
    test('Firebase SDK sends raw upload bytes and channel groups',async()=>{
        const calls:{path:string;body:string;protocol:string|null;authorization:string|null}[]=[];
        const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async request=>{
            calls.push({path:new URL(request.url).pathname,body:await request.text(),protocol:request.headers.get('x-goog-upload-protocol'),authorization:request.headers.get('authorization')});
            return Response.json({done:true,response:{release:{name:'projects/123/apps/app/releases/r'}}});
        }});
        const root=await mkdtemp(join(tmpdir(),'release-tools-firebase-sdk-'));
        try {
            const file=join(root,'app.apk');await writeFile(file,'exact APK bytes');
            const api=googleFirebase({},firebaseappdistribution({version:'v1',auth:auth(),rootUrl:server.url.toString()}));
            await api.upload('projects/123/apps/app',file);await api.distribute('projects/123/apps/app/releases/r',['alpha']);
            expect(calls[0].path).toBe('/upload/v1/projects/123/apps/app/releases:upload');
            expect(calls[0].body).toBe('exact APK bytes');expect(calls[0].protocol).toBe('raw');expect(calls[0].authorization).toBe('Bearer fixture-token');
            expect(JSON.parse(calls[1].body)).toEqual({groupAliases:['alpha']});
        } finally {server.stop(true);await rm(root,{recursive:true,force:true});}
    });
});
