import metadata from '../package.json';
import {mkdtemp,mkdir,writeFile,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
const artifact=resolve(process.argv[2] ?? 'artifacts/release-tools.tgz');
const root=await mkdtemp(join(tmpdir(),'release-tools-package-')),requests:string[]=[];
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){requests.push(new URL(request.url).pathname);return new URL(request.url).pathname==='/release-tools.tgz'?new Response(Bun.file(artifact)):new Response('registry access forbidden',{status:500});}});
try {
    const env:Record<string,string|undefined>={...process.env,BUN_INSTALL_CACHE_DIR:join(root,'cache'),npm_config_registry:server.url.toString()+'registry/'};
    for (const name of ['GH_TOKEN','GITHUB_TOKEN','BWS_ACCESS_TOKEN','NPM_TOKEN']) delete env[name as keyof typeof env];
    const args=[process.execPath,'x','--bun','--package',server.url.toString()+'release-tools.tgz','release-tools'];
    const child=Bun.spawn([...args,'--version'],{cwd:root,env,stdout:'pipe',stderr:'pipe'});
    const output=await new Response(child.stdout).text(),error=await new Response(child.stderr).text();
    if (await child.exited || output.trim() !== 'release-tools '+metadata.version) throw new Error(output+error);
    if (!requests.includes('/release-tools.tgz')) throw new Error('Package was not fetched from the fixture release');
    if (requests.some(path=>path.startsWith('/registry'))) throw new Error('Bundled CLI unexpectedly fetched dependencies');
    console.log('bunx installed and executed the tarball without registry access or credentials');

    const consumer=join(root,'consumer');await mkdir(consumer);
    await writeFile(join(consumer,'package.json'),JSON.stringify({name:'release-tools-ci',private:true,dependencies:{'@terastarlabs/release-tools':server.url.toString()+'release-tools.tgz'}}));
    const install=Bun.spawn([process.execPath,'install','--lockfile-only','--cwd',consumer],{env,stdout:'pipe',stderr:'pipe'});
    const installOutput=await new Response(install.stdout).text(),installError=await new Response(install.stderr).text();
    if(await install.exited) throw new Error(installOutput+installError);
    const lock=await readFile(join(consumer,'bun.lock'),'utf8');
    if(!lock.includes('sha512-')) throw new Error('Consumer lockfile has no archive integrity: '+lock);
    console.log('Standard Bun consumer lock records the tarball integrity');

    const bin=join(root,'bin');await mkdir(bin);await mkdir(join(root,'Pilot.xcodeproj'));
    await writeFile(join(root,'app.yaml'),Bun.YAML.stringify({repository:'org/pilot',appStore:{name:'Pilot',bundle:'net.example.pilot',appId:'123'},apple:{platform:'iOS',project:'Pilot.xcodeproj',scheme:'Pilot',infoPlist:'Info.plist',prepareCommands:[['release-tools','--version']]}}));
    const plist='<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>net.example.pilot</string><key>CFBundleExecutable</key><string>Pilot</string><key>CFBundleVersion</key><string>101</string><key>CFBundleShortVersionString</key><string>1.0</string></dict></plist>';
    await writeFile(join(root,'Info.plist'),plist);
    await writeFile(join(bin,'git'),'#!/bin/sh\nprintf aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',{mode:0o755});
    await writeFile(join(bin,'dwarfdump'),'#!/bin/sh\nprintf "UUID: AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE (arm64)\\n"\n',{mode:0o755});
    await writeFile(join(bin,'xcodebuild'),`#!/usr/bin/env bun\nimport {mkdirSync,writeFileSync,readFileSync} from 'node:fs';import {join} from 'node:path';const args=process.argv.slice(2);const archive=args[args.indexOf('-archivePath')+1];mkdirSync(join(archive,'Products/Applications/Pilot.app'),{recursive:true});mkdirSync(join(archive,'dSYMs/Pilot.app.dSYM'),{recursive:true});writeFileSync(join(archive,'Products/Applications/Pilot.app/Info.plist'),readFileSync('Info.plist'));\n`,{mode:0o755});
    const check=Bun.spawn([...args,'apple','native-validate'],{cwd:root,
        env:{...env,PATH:bin+':'+env.PATH,CI_COMMIT_SHA:'a'.repeat(40),CI_PIPELINE_NUMBER:'1'},stdout:'pipe',stderr:'pipe'});
    const checked=await new Response(check.stdout).text(),checkError=await new Response(check.stderr).text();
    if (await check.exited) throw new Error(checked+checkError);
    const manifest=JSON.parse(await readFile(join(root,'build/apple-validate/manifest.json'),'utf8'));
    if (manifest.commit!=='a'.repeat(40) || !checked.includes('release-tools '+metadata.version)) throw new Error('Packaged native check or nested CLI preparation failed');
    console.log('Installed tarball ran credential-free native validation and nested CLI preparation with fixture toolchains');

    const locate=Bun.spawn([process.execPath,'x','--package',server.url.toString()+'release-tools.tgz','sh','-c','command -v release-tools'],{cwd:root,env,stdout:'pipe',stderr:'pipe'});
    const path=(await new Response(locate.stdout).text()).trim();if (await locate.exited || !path) throw new Error('Cannot locate installed package');
    const installed=await realpath(path);
    await mkdir(join(root,'android'));
    for (const name of ['npm','npx']) await writeFile(join(bin,name),'#!/bin/sh\nexit 0\n',{mode:0o755});
    await writeFile(join(bin,'keytool'),`#!/usr/bin/env bun\nimport {writeFileSync} from 'node:fs';const args=process.argv.slice(2);writeFileSync(args[args.indexOf('-keystore')+1],'fixture key');\n`,{mode:0o755});
    const marker=join(root,'key-path');
    await writeFile(join(root,'android/gradlew'),`#!/usr/bin/env bun\nif(process.argv.includes('bundleRelease')){await Bun.write(${JSON.stringify(marker)},process.env.ANDROID_KEYSTORE_PATH);await Bun.sleep(60000);}\n`,{mode:0o755});
    const interrupted=Bun.spawn([process.execPath,installed,'android','check'],{cwd:root,env:{...env,PATH:bin+':'+env.PATH},stdout:'pipe',stderr:'pipe'});
    for(let i=0;i<100 && !await Bun.file(marker).exists();i++) await Bun.sleep(20);
    if(!await Bun.file(marker).exists()){interrupted.kill();await interrupted.exited;throw new Error('Termination fixture never reached private signing phase');}
    const key=(await readFile(marker,'utf8')).trim();if(!await Bun.file(key).exists()) throw new Error('Fixture signing key missing');
    interrupted.kill('SIGTERM');const exit=await interrupted.exited;
    if(exit!==143 || await Bun.file(key).exists()) throw new Error('Handled termination did not remove the signing key');
    console.log('Installed CLI removed its private signing key on SIGTERM');

} finally {server.stop(true);await rm(root,{recursive:true,force:true});}
