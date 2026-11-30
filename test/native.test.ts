import {describe,test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {type Runner,type Env,readJson} from '../src/core';
import {marketingVersion,verifyBuild,writePlist,nativeUpload,appleOperation,retainedDirectory,nativeValidate,simulatorSmoke} from '../src/native';
import {Apple,Github,config,env,sha} from './fixtures';
const uuid='AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
async function fixture(fn:(root:string)=>Promise<void>):Promise<void> {
    const root=await mkdtemp(join(tmpdir(),'release-tools-native-')),old=process.cwd();process.chdir(root);
    try {await fn(root);} finally {process.chdir(old);await rm(root,{recursive:true,force:true});}
}
async function archive(root:string,platform:'iOS'|'macOS'='iOS',number='101',version='1.0'):Promise<void> {
    const app=join(root,'Products/Applications/Pilot.app'),dir=platform==='macOS'?join(app,'Contents'):app;
    await mkdir(dir,{recursive:true});await mkdir(join(root,'dSYMs/Pilot.app.dSYM'),{recursive:true});
    await writePlist(join(dir,'Info.plist'),{CFBundleIdentifier:config.bundleId,CFBundleExecutable:'Pilot',CFBundleVersion:number,CFBundleShortVersionString:version});
}
const reader:Runner=async args=>args[0]==='dwarfdump'?`UUID: ${uuid} (arm64)`:args[0]==='git'?sha:'';
describe('version and native archive contract',()=>{
    for (const major of [0,1,7]) test('thousands boundaries preserve major '+major,()=>{
        for (const [build,suffix] of [[1,'0.1'],[999,'0.999'],[1000,'1.0'],[1001,'1.1'],[1999,'1.999'],[2000,'2.0']] as const)
            expect(marketingVersion(`MARKETING_VERSION = ${major}.1.1000;`,String(build))).toBe(`${major}.${suffix}`);
    });
    test('multiple configurations share one major',()=>{expect(marketingVersion('MARKETING_VERSION = 2.0; MARKETING_VERSION = "2.1.3";','1234')).toBe('2.1.234');});
    test('invalid build numbers are rejected',()=>{for (const number of ['','0','-1','1.2','abc','001','1000\n']) expect(()=>marketingVersion('MARKETING_VERSION = 1.0;',number)).toThrow();});
    test('missing or conflicting project major is rejected',()=>{for (const text of ['','MARKETING_VERSION = $(VERSION);','MARKETING_VERSION = 1.0; MARKETING_VERSION = 2.0;']) expect(()=>marketingVersion(text,'1001')).toThrow();});
    test('matching archive records exact source/version/symbols',async()=>fixture(async root=>{
        await archive(root);const result=await verifyBuild(config,root,sha,env,reader);
        expect(result.commit).toBe(sha);expect(result.buildNumber).toBe('101');expect(result.uuids).toEqual([uuid]);
    }));
    test('wrong bundle identity prevents upload',async()=>fixture(async root=>{await archive(root);await expect(verifyBuild({...config,bundleId:'wrong'},root,sha,env,reader)).rejects.toThrow('bundle ID');}));
    test('wrong build number prevents upload',async()=>fixture(async root=>{await archive(root);await expect(verifyBuild(config,root,sha,{...env,BUILD_NUMBER:'999'},reader)).rejects.toThrow('build number');}));
    test('wrong marketing version prevents upload',async()=>fixture(async root=>{await archive(root);await expect(verifyBuild(config,root,sha,{...env,MARKETING_VERSION:'1.0.101'},reader)).rejects.toThrow('marketing version');}));
    test('missing matching dSYM prevents upload',async()=>fixture(async root=>{await archive(root);const exec:Runner=async args=>args[1]==='--uuid'?`UUID: ${args[2].includes('dSYM')?'BBBBBBBB':uuid}`:sha;await expect(verifyBuild(config,root,sha,env,exec)).rejects.toThrow('UUID');}));
    test('different checkout prevents attribution',async()=>fixture(async root=>{await archive(root);await expect(verifyBuild(config,root,'other',env,reader)).rejects.toThrow('Checkout');}));
    for (const platform of ['iOS','macOS'] as const) test(platform+' upload passes computed version and cleans its key',async()=>fixture(async root=>{
        await mkdir('Pilot.xcodeproj');await writeFile('Pilot.xcodeproj/project.pbxproj','MARKETING_VERSION = 2.0;');
        await writePlist('Info.plist',{CFBundleIdentifier:config.bundleId,CFBundleExecutable:'Pilot',CFBundleShortVersionString:'2.0'});
        const localEnv={...env,BUILD_NUMBER:'1001',ASC_KEY_ID:'fixture',ASC_ISSUER_ID:'fixture',ASC_PRIVATE_KEY:'fixture',APPLE_DIAGNOSTICS_ROOT:join(root,'retained')};
        const calls:string[][]=[];let key='';const exec:Runner=async(args,options)=>{
            calls.push(args);
            if (args[0]==='xcodebuild' && args[1]==='archive') {
                key=args.includes('-authenticationKeyPath')?args[args.indexOf('-authenticationKeyPath')+1]:'';
                await archive(args[args.indexOf('-archivePath')+1],platform,'1001','2.1.1');
                expect(options?.env?.ASC_PRIVATE_KEY).toBeUndefined();
            }
            if (args[0]==='dwarfdump') return `UUID: ${uuid} (arm64)`;if (args[0]==='git') return sha;return '';
        };
        const api=new Apple();api.assigned=true;
        const result=await nativeUpload({...config,platform},localEnv,api,new Github(),exec);
        expect(result.buildNumber).toBe('1001');
        const build=calls.find(args=>args[0]==='xcodebuild' && args[1]==='archive')!;
        expect(build).toContain('CURRENT_PROJECT_VERSION=1001');expect(build).toContain('MARKETING_VERSION=2.1.1');
        const info=(await import('../src/native')).readPlist;expect((await info('build/apple-upload/Info.plist')).CFBundleShortVersionString).toBe('2.1.1');
        expect(calls.some(args=>args[1]==='-exportArchive')).toBe(true);
        const manifest=await readJson(join(root,'retained/pilot/1001/manifest.json'));expect(manifest.marketingVersion).toBe('2.1.1');
        if (key) expect(await Bun.file(key).exists()).toBe(false);
    }));
    test('recovery distributes without build or checkout',async()=>fixture(async root=>{
        const e={...env,DISTRIBUTE_BUILD:'101',APPLE_DIAGNOSTICS_ROOT:root};await mkdir('pilot/101',{recursive:true});
        await writeFile('pilot/101/manifest.json',JSON.stringify({commit:sha,buildNumber:'101'}));
        const api=new Apple();api.assigned=true;const calls:string[][]=[];
        await appleOperation('recover',config,e,api,new Github(),async args=>{calls.push(args);return '';});expect(calls).toEqual([]);
    }));
    test('recovery refuses an older source manifest',async()=>fixture(async root=>{
        const e={...env,DISTRIBUTE_BUILD:'101',APPLE_DIAGNOSTICS_ROOT:root};await mkdir('pilot/101',{recursive:true});
        await writeFile('pilot/101/manifest.json',JSON.stringify({commit:'other',buildNumber:'101'}));
        await expect(appleOperation('recover',config,e,new Apple(),new Github())).rejects.toThrow('manifest differs');
    }));
    test('ineligible upload never builds',async()=>{expect(await appleOperation('upload',config,env,new Apple(),new Github([], 'new'),async()=>{throw new Error('must not run');})).toBeNull();});
    test('selected source is checked out before preparation',async()=>fixture(async root=>{
        const calls:string[][]=[];await expect(appleOperation('upload',config,env,new Apple(),new Github(),async args=>{calls.push(args);return args[0]==='git'&&args[1]==='rev-parse'?sha:'';})).rejects.toThrow();
        expect(calls[0]).toEqual(['git','fetch','--quiet','origin',sha]);expect(calls[1]).toEqual(['git','checkout','--quiet','--detach',sha]);
    }));
    test('simulator selection cleans up after failed launch',async()=>fixture(async()=>{
        const calls:string[][]=[];const exec:Runner=async args=>{
            calls.push(args);
            if (args.includes('runtimes')) return JSON.stringify({runtimes:[{identifier:'com.apple.CoreSimulator.SimRuntime.iOS-26-0',version:'26.0',isAvailable:true}]});
            if (args.includes('devices')) return JSON.stringify({devices:{'com.apple.CoreSimulator.SimRuntime.iOS-26-0':[{isAvailable:true,deviceTypeIdentifier:'com.apple.CoreSimulator.SimDeviceType.iPhone-17'}]}});
            if (args.includes('create')) return 'isolated-device';if (args.includes('launch')) throw new Error('launch failed');return '';
        };
        await expect(simulatorSmoke(config,env,exec)).rejects.toThrow('launch failed');
        expect(calls).toContainEqual(['xcrun','simctl','shutdown','isolated-device']);expect(calls).toContainEqual(['xcrun','simctl','delete','isolated-device']);
    }));
});
