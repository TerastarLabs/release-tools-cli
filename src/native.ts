import {readFile,writeFile,readdir,lstat,rm,statfs} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {homedir} from 'node:os';
import * as plist from 'plist';
import {type Env,type Json,type Runner,run,required,readJson,writeJson,ensureDirectory,withPrivateDir,privateFile,numbered} from './core';
import {type AppleConfig,preflight,distributeApple} from './apple';
import {type Api} from './http';
import {candidate,selectedEnv,guard} from './deployment';

export function marketingVersion(project: string, number: string): string {
    if (!/^[1-9][0-9]*$/.test(number) || !Number.isSafeInteger(Number(number))) throw new Error('BUILD_NUMBER must be a positive integer');
    const majors = new Set([...project.matchAll(/\bMARKETING_VERSION\s*=\s*"?([0-9]+)(?:\.[0-9]+){0,2}"?\s*;/g)].map(match=>Number(match[1])));
    if (majors.size!==1) throw new Error('Expected one consistent numeric marketing major in the Xcode project');
    const build=Number(number);return `${[...majors][0]}.${Math.floor(build/1000)}.${build%1000}`;
}
export async function readPlist(path: string, exec: Runner = run): Promise<Json> {
    const data=await readFile(path);
    const xml=data.subarray(0,6).toString()==='bplist' ? await exec(['plutil','-convert','xml1','-o','-',path],{capture:true}) : data.toString();
    return plist.parse(xml) as Json;
}
export async function writePlist(path: string, data: Json): Promise<void> {await writeFile(path,plist.build(data));}
function uuids(text: string): Set<string> {return new Set([...text.matchAll(/UUID: ([A-Fa-f0-9-]+)/g)].map(match=>match[1]));}
export async function verifyBuild(config: AppleConfig, archive: string, sha: string, env: Env, exec: Runner = run): Promise<Json> {
    const applications=join(archive,'Products/Applications');
    const apps=(await readdir(applications)).filter(name=>name.endsWith('.app'));
    if (apps.length!==1) throw new Error('Expected one app in archive');
    const app=join(applications,apps[0]), mac=config.platform==='macOS';
    const info=await readPlist(join(app,mac?'Contents/Info.plist':'Info.plist'),exec);
    if (info.CFBundleIdentifier!==config.bundleId) throw new Error('Archived bundle ID differs');
    if (env.BUILD_NUMBER && String(info.CFBundleVersion)!==env.BUILD_NUMBER) throw new Error('Archived build number differs from requested upload');
    if (env.MARKETING_VERSION && info.CFBundleShortVersionString!==env.MARKETING_VERSION) throw new Error('Archived marketing version differs from requested upload');
    const binary=uuids(await exec(['dwarfdump','--uuid',join(app,mac?'Contents/MacOS':'',info.CFBundleExecutable)],{capture:true}));
    const symbols=new Set<string>();
    for (const name of await readdir(join(archive,'dSYMs'))) if (name.endsWith('.dSYM'))
        for (const id of uuids(await exec(['dwarfdump','--uuid',join(archive,'dSYMs',name)],{capture:true}))) symbols.add(id);
    if (!binary.size || [...binary].some(id=>!symbols.has(id))) throw new Error('Missing UUID-matched symbols for archived binary');
    if ((await exec(['git','rev-parse','HEAD'],{capture:true})).trim()!==sha) throw new Error('Checkout differs from selected source SHA');
    return {schemaVersion:1,repository:config.repository,bundleId:config.bundleId,platform:config.platform,
        buildNumber:info.CFBundleVersion,marketingVersion:info.CFBundleShortVersionString,commit:sha,uuids:[...binary].sort()};
}
export function archiveRoot(env: Env): string {return env.APPLE_DIAGNOSTICS_ROOT ?? join(homedir(),'crow-artifacts/apple');}
export function retainedDirectory(config: AppleConfig, env: Env): string {
    return join(archiveRoot(env),config.repository.split('/')[1],required(env,'BUILD_NUMBER'));
}
async function bytes(path: string): Promise<number> {
    const item=await lstat(path); if (item.isSymbolicLink()) return 0;
    if (!item.isDirectory()) return item.size;
    let size=0;for (const name of await readdir(path)) size+=await bytes(join(path,name));return size;
}
export async function retain(config: AppleConfig, archive: string, env: Env, exec: Runner = run): Promise<void> {
    const root=join(archiveRoot(env),config.repository.split('/')[1]);await ensureDirectory(root);
    for (const name of await readdir(root)) if (/^[0-9]+$/.test(name)) {
        const path=join(root,name), item=await lstat(path);
        if (item.isDirectory() && !item.isSymbolicLink() && item.mtimeMs<Date.now()-120*86400_000) await rm(path,{recursive:true});
    }
    const fs=await statfs(root), free=Number(fs.bavail)*Number(fs.bsize);
    if (free<(await bytes(archive))*2+1024**3) throw new Error('Insufficient space to retain diagnosable build; upload stopped');
    const destination=retainedDirectory(config,env);await ensureDirectory(destination);
    const manifest=await verifyBuild(config,archive,required(env,'SOURCE_SHA'),env,exec);
    await writeJson(join(destination,'manifest.json'),manifest);
    await exec(['ditto','-c','-k','--sequesterRsrc','--keepParent',archive,join(destination,'archive.xcarchive.zip')],{env});
    console.log('Build manifest and UUID-matched archive retained at '+destination);
}
export async function prepare(config: AppleConfig, env: Env, exec: Runner): Promise<void> {
    for (const command of config.prepareCommands) {
        const args=command[0]==='release-tools' && env.RELEASE_TOOLS_ENTRY ? [process.execPath,env.RELEASE_TOOLS_ENTRY,...command.slice(1)] : command;
        await exec(args,{env});
    }
}
export async function nativeUpload(config: AppleConfig, env: Env, api: Api, gh: Api, exec: Runner = run): Promise<Json> {
    await preflight(api,gh,config,env);
    if ((await exec(['git','rev-parse','HEAD'],{capture:true,env})).trim()!==env.SOURCE_SHA) throw new Error('Checkout differs from selected source');
    env={...env,MARKETING_VERSION:marketingVersion(await readFile(join(config.project,'project.pbxproj'),'utf8'),required(env,'BUILD_NUMBER'))};
    await prepare(config,env,exec);
    const work=resolve('build/apple-upload'), archive=join(work,'App.xcarchive');await ensureDirectory(work);
    return withPrivateDir(async directory=>{
        const key=join(directory,'AuthKey.p8');await privateFile(key,required(env,'ASC_PRIVATE_KEY'));
        const childEnv={...env};delete childEnv.ASC_PRIVATE_KEY;
        const info=await readPlist(config.infoPlist,exec);
        info.CFBundleVersion=env.BUILD_NUMBER;info.CFBundleShortVersionString=env.MARKETING_VERSION;
        const uploadPlist=join(work,'Info.plist'), exportPlist=join(work,'ExportOptions.plist');await writePlist(uploadPlist,info);
        await writePlist(exportPlist,{method:'app-store-connect',destination:'upload',signingStyle:'automatic',teamID:required(env,'APPLE_TEAM_ID'),
            manageAppVersionAndBuildNumber:false,uploadSymbols:true,testFlightInternalTestingOnly:env.CHANNEL==='Alpha'});
        const common=['xcodebuild','archive','-project',config.project,'-scheme',config.scheme,'-configuration','Release',
            '-destination','generic/platform='+config.platform,'-archivePath',archive,'-derivedDataPath',join(work,'DerivedData'),
            'DEVELOPMENT_TEAM='+required(env,'APPLE_TEAM_ID'),'CODE_SIGN_STYLE=Automatic','CURRENT_PROJECT_VERSION='+env.BUILD_NUMBER,
            'MARKETING_VERSION='+env.MARKETING_VERSION];
        if (config.platform==='macOS') {
            await exec([...common,'CODE_SIGN_IDENTITY=-','AD_HOC_CODE_SIGNING_ALLOWED=YES','PROVISIONING_PROFILE_REQUIRED=NO',
                'INFOPLIST_FILE='+uploadPlist,'ARCHS=arm64 x86_64','ONLY_ACTIVE_ARCH=NO'],{env:childEnv});
            await exec([join(archive,`Products/Applications/${config.scheme}.app/Contents/MacOS/${config.scheme}`),'--self-check'],{env:childEnv});
            await exec(['chmod','-R','a+rX',join(archive,`Products/Applications/${config.scheme}.app`)],{env:childEnv});
        } else await exec([...common,'-allowProvisioningUpdates','-authenticationKeyPath',key,'-authenticationKeyID',required(env,'ASC_KEY_ID'),
            '-authenticationKeyIssuerID',required(env,'ASC_ISSUER_ID')],{env:childEnv});
        await retain(config,archive,env,exec);await guard(gh,env,config.repository);
        await exec(['xcodebuild','-exportArchive','-archivePath',archive,'-exportOptionsPlist',exportPlist,'-exportPath',join(work,'export'),
            '-allowProvisioningUpdates','-authenticationKeyPath',key,'-authenticationKeyID',required(env,'ASC_KEY_ID'),
            '-authenticationKeyIssuerID',required(env,'ASC_ISSUER_ID')],{env:childEnv});
        return distributeApple(api,gh,config,env);
    });
}
export async function appleOperation(action: 'upload'|'recover', config: AppleConfig, env: Env, api: Api, gh: Api,
    exec: Runner = run): Promise<Json | null> {
    const choice=await candidate(gh,env,config.repository);
    if (!choice[0]) {if (action==='upload') return null;throw new Error('No current release candidate');}
    env=selectedEnv(env,choice);
    if (action==='recover') {
        env.BUILD_NUMBER=required(env,'DISTRIBUTE_BUILD');
        const manifest=await readJson(join(retainedDirectory(config,env),'manifest.json'));
        if (manifest.commit!==env.SOURCE_SHA || String(manifest.buildNumber)!==env.BUILD_NUMBER)
            throw new Error('Retained build manifest differs; refusing to relabel an older build');
        return distributeApple(api,gh,config,env);
    }
    await exec(['git','fetch','--quiet','origin',choice[1]],{env});
    await exec(['git','checkout','--quiet','--detach',choice[1]],{env});
    env.BUILD_NUMBER=numbered(env,'CI_PIPELINE_NUMBER',100);
    return nativeUpload(config,env,api,gh,exec);
}
export async function nativeValidate(config: AppleConfig, env: Env, exec: Runner = run): Promise<Json> {
    env={...env,SOURCE_SHA:env.SOURCE_SHA ?? required(env,'CI_COMMIT_SHA'),BUILD_NUMBER:env.BUILD_NUMBER ?? numbered({...env,CI_PIPELINE_NUMBER:env.CI_PIPELINE_NUMBER ?? '0'},'CI_PIPELINE_NUMBER',100)};
    await prepare(config,env,exec);
    const work=resolve('build/apple-validate'), archive=join(work,'App.xcarchive');await ensureDirectory(work);
    const info=await readPlist(config.infoPlist,exec);info.CFBundleVersion=env.BUILD_NUMBER;
    const file=join(work,'Info.plist');await writePlist(file,info);
    const args=['xcodebuild','archive','-project',config.project,'-scheme',config.scheme,'-configuration','Release','-destination',
        'generic/platform='+config.platform,'-archivePath',archive,'-derivedDataPath',join(work,'DerivedData'),'CURRENT_PROJECT_VERSION='+env.BUILD_NUMBER];
    args.push(...(config.platform==='macOS' ? ['INFOPLIST_FILE='+file,'CODE_SIGN_IDENTITY=-','AD_HOC_CODE_SIGNING_ALLOWED=YES',
        'PROVISIONING_PROFILE_REQUIRED=NO','ARCHS=arm64 x86_64','ONLY_ACTIVE_ARCH=NO'] : ['CODE_SIGNING_ALLOWED=NO']));
    await exec(args,{env});const result=await verifyBuild(config,archive,env.SOURCE_SHA!,env,exec);
    await writeJson(join(work,'manifest.json'),result);return result;
}
export async function simulatorSmoke(config: AppleConfig, env: Env, exec: Runner = run): Promise<void> {
    const runtimes=JSON.parse(await exec(['xcrun','simctl','list','runtimes','-j'],{capture:true,env})).runtimes as Json[];
    const devices=JSON.parse(await exec(['xcrun','simctl','list','devices','available','-j'],{capture:true,env})).devices as Record<string,Json[]>;
    const available=runtimes.filter(r=>r.isAvailable && r.identifier.includes('.iOS-'));
    const pairs=available.flatMap(runtime=>(devices[runtime.identifier] ?? []).filter(d=>d.isAvailable && d.deviceTypeIdentifier?.includes('iPhone')).map(device=>({runtime,device})));
    pairs.sort((a,b)=>{const av=a.runtime.version.split('.').map(Number),bv=b.runtime.version.split('.').map(Number);
        for (let i=0;i<Math.max(av.length,bv.length);i++) {const delta=(av[i]??0)-(bv[i]??0);if (delta) return delta;}return 0;});
    const pair=pairs.at(-1);if (!pair) throw new Error('No installed compatible iPhone simulator; create one with Xcode first');
    const work=resolve('build/apple-smoke');await ensureDirectory(work);
    const udid=(await exec(['xcrun','simctl','create',`apple-smoke-${process.pid}-${Date.now()}`,pair.device.deviceTypeIdentifier,pair.runtime.identifier],{capture:true,env})).trim();
    try {
        await exec(['xcrun','simctl','boot',udid],{env});await exec(['xcrun','simctl','bootstatus',udid,'-b'],{env});
        await exec(['xcodebuild','build','-project',config.project,'-scheme',config.scheme,'-configuration','Debug','-destination','id='+udid,
            '-derivedDataPath',join(work,'DerivedData'),'CODE_SIGNING_ALLOWED=NO'],{env});
        await exec(['xcrun','simctl','install',udid,join(work,`DerivedData/Build/Products/Debug-iphonesimulator/${config.scheme}.app`)],{env});
        await exec(['xcrun','simctl','launch',udid,config.bundleId],{env});
        await exec(['xcrun','simctl','io',udid,'screenshot','--display=1',join(work,'launch.png')],{env});
    } finally {
        await exec(['xcrun','simctl','shutdown',udid],{env,allowFailure:true});await exec(['xcrun','simctl','delete',udid],{env,allowFailure:true});
    }
}
