import {report} from './progress';
import {readFile,writeFile,readdir,lstat,rm,statfs} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {homedir} from 'node:os';
import * as plist from 'plist';
import {type Env,type Json,type Runner,run,required,readJson,writeJson,ensureDirectory,withPrivateDir,privateFile,pipelineNumber} from './core';
import {type AppleConfig,type AppleBuild,preflight,distributeApple} from './apple';
import {type Api} from './http';
import {candidate,selectedEnv,guard} from './deployment';

interface ArchiveManifest extends AppleBuild {
    schemaVersion: number; repository: string; bundleId: string; commit: string; uuids: string[];
}

export function marketingVersion(project: string, number: string): string {
    if (!/^[1-9][0-9]*$/.test(number) || !Number.isSafeInteger(Number(number))) throw new Error('BUILD_NUMBER must be a positive integer');
    const majors = new Set([...project.matchAll(/\bMARKETING_VERSION\s*=\s*"?([0-9]+)(?:\.[0-9]+){0,2}"?\s*;/g)].map(match=>Number(match[1])));
    if (majors.size!==1) throw new Error('Expected one consistent numeric marketing major in the Xcode project');
    const build=Number(number);return `${[...majors][0]}.${Math.floor(build/100)}.${build%100}`;
}
export async function readPlist(path: string, exec: Runner = run): Promise<Json> {
    const data=await readFile(path);
    const xml=data.subarray(0,6).toString()==='bplist' ? await exec(['plutil','-convert','xml1','-o','-',path],{capture:true}) : data.toString();
    return plist.parse(xml) as Json;
}
export async function writePlist(path: string, data: Json): Promise<void> {await writeFile(path,plist.build(data));}
function uuids(text: string): Set<string> {return new Set([...text.matchAll(/UUID: ([A-Fa-f0-9-]+)/g)].map(match=>match[1]));}
export async function verifyBuild(config: AppleConfig, archive: string, sha: string, env: Env, exec: Runner = run): Promise<ArchiveManifest> {
    const applications=join(archive,'Products/Applications');
    const apps=(await readdir(applications)).filter(name=>name.endsWith('.app'));
    if (apps.length!==1) throw new Error('Expected one app in archive');
    const app=join(applications,apps[0]), mac=existsSync(join(app,'Contents/Info.plist'));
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
    return {schemaVersion:1,repository:required(env,'CI_REPO'),bundleId:config.bundleId,platform:mac?'macOS':'iOS',
        buildNumber:String(info.CFBundleVersion),marketingVersion:info.CFBundleShortVersionString,commit:sha,uuids:[...binary].sort()};
}
export function archiveRoot(env: Env): string {return env.APPLE_DIAGNOSTICS_ROOT ?? join(homedir(),'crow-artifacts/apple');}
export function retainedDirectory(env: Env): string {
    return join(archiveRoot(env),required(env,'CI_REPO').split('/')[1],required(env,'BUILD_NUMBER'));
}
async function bytes(path: string): Promise<number> {
    const item=await lstat(path); if (item.isSymbolicLink()) return 0;
    if (!item.isDirectory()) return item.size;
    let size=0;for (const name of await readdir(path)) size+=await bytes(join(path,name));return size;
}
export async function retain(config: AppleConfig, archive: string, env: Env, exec: Runner = run): Promise<ArchiveManifest> {
    const root=join(archiveRoot(env),required(env,'CI_REPO').split('/')[1]);await ensureDirectory(root);
    for (const name of await readdir(root)) if (/^[0-9]+$/.test(name)) {
        const path=join(root,name), item=await lstat(path);
        if (item.isDirectory() && !item.isSymbolicLink() && item.mtimeMs<Date.now()-120*86400_000) await rm(path,{recursive:true});
    }
    const fs=await statfs(root), free=Number(fs.bavail)*Number(fs.bsize);
    if (free<(await bytes(archive))*2+1024**3) throw new Error('Insufficient space to retain diagnosable build; upload stopped');
    const manifest=await verifyBuild(config,archive,required(env,'SOURCE_SHA'),env,exec);
    // Keep earlier uploads that used the same number under the previous numbering scheme.
    const destination=join(retainedDirectory(env),manifest.commit);
    await ensureDirectory(destination);
    await writeJson(join(destination,'manifest.json'),manifest);
    await exec(['ditto','-c','-k','--sequesterRsrc','--keepParent',archive,join(destination,'archive.xcarchive.zip')],{env});
    console.log('Build manifest and UUID-matched archive retained at '+destination);
    return manifest;
}
async function uploadArchive(archive: string, config: AppleConfig, env: Env, api: Api, gh: Api, exec: Runner): Promise<Json> {
    await preflight(api,gh,config,env);
    const manifest=await retain(config,archive,env,exec);
    return withPrivateDir(async directory=>{
        const key=join(directory,'AuthKey.p8');
        await privateFile(key,required(env,'ASC_PRIVATE_KEY'));
        const childEnv={...env};
        delete childEnv.ASC_PRIVATE_KEY;
        const exportPlist=join(directory,'ExportOptions.plist');
        await writePlist(exportPlist,{method:'app-store-connect',destination:'upload',signingStyle:'automatic',teamID:required(env,'APPLE_TEAM_ID'),
            manageAppVersionAndBuildNumber:false,uploadSymbols:true,testFlightInternalTestingOnly:env.CHANNEL==='Alpha'});
        await guard(gh,env);
        await exec(['xcodebuild','-exportArchive','-archivePath',archive,'-exportOptionsPlist',exportPlist,'-exportPath',join(directory,'export'),
            '-allowProvisioningUpdates','-authenticationKeyPath',key,'-authenticationKeyID',required(env,'ASC_KEY_ID'),
            '-authenticationKeyIssuerID',required(env,'ASC_ISSUER_ID')],{env:childEnv});
        await report(env,'processing',{buildNumber:env.BUILD_NUMBER});
        return distributeApple(api,gh,config,env,manifest);
    });
}
export async function appleOperation(action: 'upload'|'recover', config: AppleConfig, env: Env, api: Api, gh: Api,
    archive?: string, exec: Runner = run): Promise<Json | null> {
    const choice=await candidate(gh,env);
    if (!choice[0]) {if (action==='upload') return null;throw new Error('No current release candidate');}
    env=selectedEnv(env,choice);
    if (action==='recover') {
        env.BUILD_NUMBER=required(env,'DISTRIBUTE_BUILD');
        if (!/^[1-9][0-9]*$/.test(env.BUILD_NUMBER)) throw new Error('Invalid DISTRIBUTE_BUILD');
        const root=retainedDirectory(env);
        const current=join(root,required(env,'SOURCE_SHA'),'manifest.json');
        const manifest=await readJson<ArchiveManifest>(existsSync(current) ? current : join(root,'manifest.json'));
        if (manifest.commit!==env.SOURCE_SHA || String(manifest.buildNumber)!==env.BUILD_NUMBER
            || manifest.repository!==env.CI_REPO || manifest.bundleId!==config.bundleId)
            throw new Error('Retained build manifest differs; refusing to relabel an older build');
        return distributeApple(api,gh,config,env,manifest);
    }
    if (!archive) throw new Error('Missing --archive');
    env.BUILD_NUMBER=pipelineNumber(env);
    required(env,'MARKETING_VERSION');
    return uploadArchive(resolve(archive),config,env,api,gh,exec);
}
