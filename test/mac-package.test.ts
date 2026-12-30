import {existsSync} from 'node:fs';
import {mkdir,readFile,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,test} from 'vitest';
import {parseArgs} from '../src/cli';
import {type Env,type Runner,readJson,withPrivateDir} from '../src/core';
import {appleOperation,verifyPackage,writePlist} from '../src/native';
import {Apple,Github,config,env,sha} from './fixtures';

const version='0.1.801';
async function fixture(root: string) {
    const pkg=join(root,'Pilot signed.pkg');
    await writeFile(pkg,'signed installer');
    const local: Env={...env,CI_PIPELINE_NUMBER:'801',MARKETING_VERSION:version,
        APPLE_DIAGNOSTICS_ROOT:join(root,'retained'),ASC_KEY_ID:'ABC123',ASC_ISSUER_ID:'issuer',
        ASC_PRIVATE_KEY:'fixture key',GH_TOKEN:'fixture token'};
    const api=new Apple();api.assigned=true;
    const gh=new Github(), calls:string[][]=[];
    const info={CFBundleIdentifier:config.bundleId,CFBundleVersion:'801',CFBundleShortVersionString:version};
    const paths={key:'',expanded:''};
    const options={component:'Pilot.pkg',count:1,fail:'',change:false};
    const exec:Runner=async(args,opts)=>{
        calls.push(args);
        if (args.includes(options.fail)) throw new Error('Simulated failure in '+options.fail);
        if (args[1]==='--expand-full') {
            paths.expanded=args[3];
            const parent=join(args[3],options.component,'Payload');
            await mkdir(parent,{recursive:true});
            for (let i=0;i<options.count;i++) {
                const contents=join(parent,`Pilot${i}.app/Contents`);
                await mkdir(join(contents,'Frameworks/Helper.app'),{recursive:true});
                await writePlist(join(contents,'Info.plist'),info);
            }
        }
        if (args[1]==='altool') {
            paths.key=join(opts!.cwd!,'private_keys','AuthKey_ABC123.p8');
            expect(await readFile(paths.key,'utf8')).toBe('fixture key');
            expect((await stat(paths.key)).mode & 0o777).toBe(0o600);
            expect(opts!.env).not.toHaveProperty('ASC_PRIVATE_KEY');
            expect(opts!.env).not.toHaveProperty('GH_TOKEN');
            expect(args).toEqual(['xcrun','altool',args[2],'--type','macos','--file',join(root,'retained/pilot/801',sha,'installer.pkg'),
                '--apple-id',api.app,'--apiKey','ABC123','--apiIssuer','issuer']);
            if (options.change) gh.head='moved';
        }
        return args[0]==='git'?sha:'';
    };
    const upload=()=>appleOperation('upload',config,local,api,gh,{pkg},exec);
    return {local,pkg,api,gh,calls,paths,options,info,exec,upload};
}

describe('signed Mac packages',()=>{
    for (const action of ['upload','verify']) test(action+' requires exactly one Apple artifact',()=>{
        const prefix=['apple',action], pkg=['--package','App.pkg'];
        expect(parseArgs([...prefix,...pkg])).toEqual({command:'apple',action,pkg:'App.pkg'});
        for (const extra of [[],[...pkg,...pkg],[...pkg,'--archive','App.xcarchive'],['--package']])
            expect(()=>parseArgs([...prefix,...extra])).toThrow();
        expect(()=>parseArgs(['apple','recover',...pkg])).toThrow();
    });
    test('validates the outer app, submits once and recovers the exact Mac build without another upload',()=>withPrivateDir(async root=>{
        const f=await fixture(root);
        const result=await f.upload();
        expect(result).toMatchObject({buildNumber:'801',channel:'Beta',assigned:true});
        expect(f.calls.map(call=>call[0]==='xcrun'?call[2]:call[1])).toEqual([
            '--check-signature','--expand-full','--verify','rev-parse','--validate-app','--upload-app']);
        expect(f.calls[2]).toEqual(['codesign','--verify','--deep','--strict',join(f.paths.expanded,'Pilot.pkg/Payload/Pilot0.app')]);
        expect(existsSync(f.paths.key)).toBe(false);
        expect(existsSync(f.paths.expanded)).toBe(false);
        const retained=join(root,'retained/pilot/801',sha);
        expect(await readFile(join(retained,'installer.pkg'),'utf8')).toBe('signed installer');
        expect(await readJson(join(retained,'manifest.json'))).toMatchObject({buildNumber:'801',marketingVersion:version,platform:'macOS',commit:sha});
        expect(f.api.externalAssigned).toBe(true);
        await appleOperation('recover',config,{...f.local,CI_PIPELINE_NUMBER:'802',DISTRIBUTE_BUILD:'801'},f.api,f.gh,undefined,f.exec);
        expect(f.calls.filter(args=>args.includes('--upload-app'))).toHaveLength(1);
        expect(f.api.buildQueries).toEqual(Array(2).fill('builds?filter[app]=123&filter[version]=801'
            +'&filter[preReleaseVersion.version]=0.1.801&filter[preReleaseVersion.platform]=MAC_OS'));
    }));
    test('uses the resolved Apple ID even when the config has only a bundle ID',()=>withPrivateDir(async root=>{
        const f=await fixture(root);
        f.api.app='456';
        const result=await appleOperation('upload',{name:config.name,bundleId:config.bundleId},f.local,f.api,f.gh,{pkg:f.pkg},f.exec);
        expect(result).toMatchObject({appId:'456',assigned:true});
    }));
    test('stops before packaging when the configured and live Apple IDs differ',()=>withPrivateDir(async root=>{
        const f=await fixture(root);
        f.api.app='456';
        await expect(f.upload()).rejects.toThrow('Configured Apple app ID differs');
        expect(f.calls).toEqual([]);
        expect(f.api.writes).toEqual([]);
    }));
    test('verify accepts a flat payload without upload credentials',()=>withPrivateDir(async root=>{
        const f=await fixture(root);f.options.component='';
        const result=await verifyPackage(config,f.pkg,sha,{...env,BUILD_NUMBER:'801',MARKETING_VERSION:version},f.exec);
        expect(result.platform).toBe('macOS');
        expect(f.calls.some(args=>args[0]==='xcrun')).toBe(false);
        await expect(verifyPackage(config,f.pkg,'different',{...env,BUILD_NUMBER:'801'},f.exec)).rejects.toThrow('Checkout');
    }));
    test.each([0,2])('rejects %i top-level apps',count=>withPrivateDir(async root=>{
        const f=await fixture(root);f.options.count=count;
        await expect(f.upload()).rejects.toThrow('one top-level app');
        expect(existsSync(f.paths.expanded)).toBe(false);
    }));
    test.each([{CFBundleVersion:'901'},{CFBundleIdentifier:'other'},{CFBundleShortVersionString:'1.0.0'}])('rejects mismatched identity %j',patch=>withPrivateDir(async root=>{
        const f=await fixture(root);Object.assign(f.info,patch);
        await expect(f.upload()).rejects.toThrow('differs');
        expect(f.calls.some(args=>args[0]==='xcrun')).toBe(false);
        expect(f.api.writes).toEqual([]);
    }));
    test.each(['--check-signature','--verify','--validate-app','--upload-app'])('stops on %s failure',step=>withPrivateDir(async root=>{
        const f=await fixture(root);f.options.fail=step;
        await expect(f.upload()).rejects.toThrow('Simulated failure');
        expect(f.calls.filter(args=>args.includes('--upload-app'))).toHaveLength(step==='--upload-app'?1:0);
        expect(f.api.writes).toEqual([]);
        expect(existsSync(f.paths.key)).toBe(false);
    }));
    test('rechecks eligibility just before upload and removes the key on failure',()=>withPrivateDir(async root=>{
        const f=await fixture(root);f.options.change=true;
        await expect(f.upload()).rejects.toThrow('candidate changed');
        expect(f.calls.some(args=>args.includes('--upload-app'))).toBe(false);
        expect(f.paths.key).toBeTruthy();
        expect(existsSync(f.paths.key)).toBe(false);
    }));
    test('rejects path components in key IDs',()=>withPrivateDir(async root=>{
        const f=await fixture(root);f.local.ASC_KEY_ID='bad/key';
        await expect(f.upload()).rejects.toThrow('ASC_KEY_ID');
        expect(f.calls.some(args=>args[0]==='xcrun')).toBe(false);
    }));
});
