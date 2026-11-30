import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {type Env,type Runner,run,withPrivateDir} from './core';
async function download(url:string,path:string):Promise<void> {
    const response=await fetch(url,{signal:AbortSignal.timeout(300_000)});
    if (!response.ok) throw new Error('Tool download failed: HTTP '+response.status);
    await Bun.write(path,response);
}
export async function androidSetup(exec:Runner=run):Promise<void> {
    if (process.platform!=='linux' || process.arch!=='x64') throw new Error('Android setup requires an existing Linux x64 SDK runner');
    await exec(['apt-get','update','-qq']);await exec(['apt-get','install','-y','-qq','unzip','xz-utils','ca-certificates']);
    await withPrivateDir(async directory=>{
        const name='node-v22.16.0-linux-x64.tar.xz',archive=join(directory,name),checksums=join(directory,'SHASUMS256.txt');
        await download('https://nodejs.org/dist/v22.16.0/'+name,archive);
        await download('https://nodejs.org/dist/v22.16.0/SHASUMS256.txt',checksums);
        const line=(await readFile(checksums,'utf8')).split('\n').find(line=>line.endsWith(' '+name));
        const actual=createHash('sha256').update(await readFile(archive)).digest('hex');
        if (!line || line.split(/\s+/)[0]!==actual) throw new Error('Node download checksum differs');
        await exec(['tar','-xJf',archive,'-C','/usr/local','--strip-components=1']);
        const bws=join(directory,'bws.zip');
        await download('https://github.com/bitwarden/sdk-sm/releases/download/bws-v1.0.0/bws-x86_64-unknown-linux-gnu-1.0.0.zip',bws);
        await exec(['unzip','-q','-o',bws,'-d','/usr/local/bin']);
    });
    // Bun package runners may put a node shim first on PATH. Verify the binary we installed.
    await exec(['/usr/local/bin/node','--version']);await exec(['java','-version']);
}
export async function androidCheck(env:Env,exec:Runner=run):Promise<void> {
    await exec(['npm','ci','--no-audit','--no-fund'],{env});await exec(['npm','run','build:android'],{env});
    await exec(['npx','--no-install','cap','sync','android'],{env});
    await exec(['./gradlew','assembleDebug','--no-daemon'],{env,cwd:'android'});
    await withPrivateDir(async directory=>{
        const path=join(directory,'check.p12'),childEnv={...env,ANDROID_KEYSTORE_PATH:path,ANDROID_KEYSTORE_PASSWORD:'android',ANDROID_KEY_PASSWORD:'android',ANDROID_KEY_ALIAS:'android',VERSION_CODE:'1'};
        await exec(['keytool','-genkeypair','-keystore',path,'-storepass','android','-keypass','android','-alias','android','-dname','CN=CI','-keyalg','RSA','-validity','2'],{env:childEnv});
        await exec(['./gradlew','bundleRelease','--no-daemon'],{env:childEnv,cwd:'android'});
        if (!(await exec(['jarsigner','-verify','android/app/build/outputs/bundle/release/app-release.aab'],{env:childEnv,capture:true})).includes('jar verified'))
            throw new Error('AAB signature verification failed');
    });
}
