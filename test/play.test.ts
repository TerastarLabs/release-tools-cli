import {describe,test,expect,beforeEach,afterEach} from 'bun:test';
import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createHash} from 'node:crypto';import AdmZip from 'adm-zip';
import {type Json} from '../src/core';
import {type PlayApi,type PlayConfig,PlayError,checkPlayConfig,publishPlay,inspectPlay,verifyBundle,decodeBase64} from '../src/play';
const config:PlayConfig={repository:'org/game',package:'net.example.game',tracks:{Alpha:'alpha',Beta:'closed-beta'},googleGroups:{Alpha:['alpha@example.com'],Beta:['beta@example.com']}};
class Play implements PlayApi {
    calls:string[]=[];audience=['alpha@example.com'];newer=false;prior:Json[]=[];bundleVersion=123;bundleHash='';failValidation:Error|undefined;failCommit=false;
    payloads:Json[]=[];
    async edit(){this.calls.push('edit');return 'edit';}
    async track(){this.calls.push('track');return {releases:this.newer?[{versionCodes:['124']}]:[]};}
    async groups(){this.calls.push('groups');return [...this.audience];}
    async bundles(){this.calls.push('bundles');return this.prior;}
    async upload(_pkg:string,_edit:string,path:string){this.calls.push('upload');return {versionCode:this.bundleVersion,sha256:this.bundleHash || createHash('sha256').update(await readFile(path)).digest('hex')};}
    async setTrack(_pkg:string,_edit:string,_track:string,payload:Json){this.calls.push('update');this.payloads.push(structuredClone(payload));}
    async validate(){this.calls.push('validate');if (this.failValidation){const error=this.failValidation;this.failValidation=undefined;throw error;}}
    async commit(){this.calls.push('commit');if (this.failCommit) throw new PlayError(503,'ambiguous');}
    async discard(){this.calls.push('discard');}
}
let root:string,bundle:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'release-tools-play-'));bundle=join(root,'app.aab');await writeFile(bundle,'signed bundle');});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
const publish=(api:Play,guard=async()=>{})=>publishPlay(api,config,'Alpha','a'.repeat(40),'123',bundle,guard);
describe('Google Play closed release contract',()=>{
    test('publishes only the configured closed track',async()=>{const api=new Play(),result=await publish(api);expect(result.track).toBe('alpha');expect(api.calls.at(-1)).toBe('commit');});
    test('wrong tester groups stop before upload',async()=>{const api=new Play();api.audience=['unknown@example.com'];await expect(publish(api)).rejects.toThrow('groups differ');expect(api.calls).not.toContain('upload');});
    test('missing audience stops before API access',async()=>{const api=new Play();await expect(publishPlay(api,{...config,googleGroups:{Alpha:[],Beta:[]}},'Alpha','a'.repeat(40),'123',bundle,async()=>{})).rejects.toThrow('approved');expect(api.calls).toEqual([]);});
    test('public and shared tracks are rejected',()=>{for (const beta of ['beta','production','internal','qa','alpha']) expect(()=>checkPlayConfig({...config,tracks:{Alpha:'alpha',Beta:beta}})).toThrow();});
    test('newer release prevents upload',async()=>{const api=new Play();api.newer=true;await expect(publish(api)).rejects.toThrow('newer release');expect(api.calls).not.toContain('upload');});
    test('changed source never commits',async()=>{const api=new Play();let guards=0;await expect(publish(api,async()=>{if (++guards===2) throw new Error('candidate changed');})).rejects.toThrow('changed');expect(api.calls).not.toContain('commit');});
    test('wrong uploaded bundle version prevents assignment',async()=>{const api=new Play();api.bundleVersion=999;await expect(publish(api)).rejects.toThrow('bundle identity');expect(api.calls).not.toContain('update');});
    test('wrong uploaded hash prevents assignment',async()=>{const api=new Play();api.bundleHash='wrong';await expect(publish(api)).rejects.toThrow('bundle identity');});
    test('same version and hash reuses existing artifact',async()=>{const api=new Play();api.prior=[{versionCode:123,sha256:createHash('sha256').update(await readFile(bundle)).digest('hex')}];await publish(api);expect(api.calls).not.toContain('upload');});
    test('same version with different artifact is rejected',async()=>{const api=new Play();api.prior=[{versionCode:123,sha256:'wrong'}];await expect(publish(api)).rejects.toThrow('different bundle');});
    test('only explicit first-app error falls back to draft',async()=>{const api=new Play();api.failValidation=new PlayError(400,'Only releases with status draft may be created on draft app.');const result=await publish(api);expect(result.releaseStatus).toBe('draft');expect(api.payloads.map(p=>p.releases[0].status)).toEqual(['completed','draft']);});
    test('other validation errors never commit or downgrade',async()=>{const api=new Play();api.failValidation=new PlayError(400,'Content declaration missing');await expect(publish(api)).rejects.toThrow('Content declaration');expect(api.calls).not.toContain('commit');expect(api.payloads).toHaveLength(1);});
    test('ambiguous commit is never retried',async()=>{const api=new Play();api.failCommit=true;await expect(publish(api)).rejects.toThrow('ambiguous');expect(api.calls.filter(x=>x==='commit')).toHaveLength(1);});
    test('inspection discards temporary edit',async()=>{const api=new Play();api.groups=async(_p?:string,_e?:string,track?:string)=>track==='alpha'?['alpha@example.com']:['beta@example.com'];const report=await inspectPlay(api,config);expect(report.published).toBe(false);expect(api.calls).toEqual(['edit','track','track','discard']);});
    test('inspection failure still discards edit',async()=>{const api=new Play();api.audience=[];await expect(inspectPlay(api,config)).rejects.toThrow('groups');expect(api.calls.at(-1)).toBe('discard');});
    test('invalid number or source never calls API',async()=>{for (const [source,number] of [['bad','123'],['a'.repeat(40),'0'],['a'.repeat(40),'2100000001']]) {const api=new Play();await expect(publishPlay(api,config,'Alpha',source,number,bundle,async()=>{})).rejects.toThrow();expect(api.calls).toEqual([]);}});
});
async function bundleFixture(options:{stale?:boolean;pkg?:string;server?:boolean}={}):Promise<string> {
    const dist=join(root,'dist');await mkdir(dist);await writeFile(join(dist,'index.html'),'fresh');
    const zip=new AdmZip();zip.addFile('base/assets/public/index.html',Buffer.from(options.stale?'stale':'fresh'));
    zip.addFile('base/assets/capacitor.config.json',Buffer.from(JSON.stringify({appId:options.pkg ?? config.package,server:options.server?{url:'https://dev.example'}:{}})));zip.writeZip(bundle);return dist;
}
describe('bundle provenance',()=>{
    test('exact web build and package are accepted',async()=>{await verifyBundle(bundle,config.package,await bundleFixture());});
    test('stale packaged web bytes are rejected',async()=>{await expect(verifyBundle(bundle,config.package,await bundleFixture({stale:true}))).rejects.toThrow('web assets');});
    test('wrong Capacitor identity is rejected',async()=>{await expect(verifyBundle(bundle,config.package,await bundleFixture({pkg:'net.wrong.app'}))).rejects.toThrow('identity');});
    test('development server is rejected',async()=>{await expect(verifyBundle(bundle,config.package,await bundleFixture({server:true}))).rejects.toThrow('development server');});
    test('credential decoding rejects malformed base64',()=>{for (const text of ['!','a','@@==','']) expect(()=>decodeBase64(text)).toThrow();});
});
