import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import metadata from '../package.json' with {type: 'json'};

const artifacts = resolve('artifacts');
const archive = join(artifacts, 'release-tools.tgz');
await mkdir(artifacts, {recursive: true});
execFileSync('npm', ['pack', '--pack-destination', artifacts], {stdio: 'inherit'});
const packedName = metadata.name.replace('@', '').replace('/', '-');
await rename(join(artifacts, `${packedName}-${metadata.version}.tgz`), archive);

const root = await mkdtemp(join(tmpdir(), 'release-tools-consumer-'));
try {
    const env = {...process.env, npm_config_cache: join(root, 'cache'), npm_config_offline: 'true'};
    for (const key of ['GH_TOKEN','GITHUB_TOKEN','NPM_TOKEN']) delete env[key];
    const run = (command, args, extra = {}) => execFileSync(command, args, {
        cwd: root, env: {...env, ...extra}, encoding: 'utf8', stdio: ['ignore','pipe','pipe'],
    }).trim();
    await writeFile(join(root,'package.json'), JSON.stringify({private:true, dependencies:{
        [metadata.name]: 'file:' + archive,
    }}));
    run('npm', ['install','--package-lock-only','--no-audit','--no-fund']);
    const lock = JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
    assert.match(lock.packages['node_modules/'+metadata.name].integrity, /^sha512-/);
    run('npm', ['ci','--no-audit','--no-fund']);
    const cli = join(root,'node_modules/.bin/release-tools');
    assert.equal(run(cli,['--version']), 'release-tools ' + metadata.version);
    for (const channel of ['play','firebase']) {
        assert.throws(() => run(cli,[channel,'upload']), /Missing --artifact/);
    }
    const project = join(root, 'Pilot.xcodeproj');
    await mkdir(project);
    await writeFile(join(project,'project.pbxproj'),'MARKETING_VERSION = 1.0;');
    const version = JSON.parse(run(cli,['apple','version','--project',project],{CI_PIPELINE_NUMBER:'101'}));
    assert.deepEqual(version,{buildNumber:'101',marketingVersion:'1.1.1'});
    const fixture = join(root, 'Pilot.xcarchive');
    const app = join(fixture,'Products','Applications','Pilot.app');
    const symbols = join(fixture,'dSYMs','Pilot.app.dSYM');
    const bin = join(root,'bin');
    for (const directory of [app,symbols,bin]) await mkdir(directory,{recursive:true});
    await writeFile(join(root,'app.yaml'),'appStore: {name: Pilot, bundle: net.example.pilot, appId: "123"}\n');
    await writeFile(join(app,'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>net.example.pilot</string><key>CFBundleExecutable</key><string>Pilot</string><key>CFBundleVersion</key><string>101</string><key>CFBundleShortVersionString</key><string>1.1.1</string></dict></plist>');
    await writeFile(join(bin,'git'),'#!/bin/sh\necho aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',{mode:0o755});
    await writeFile(join(bin,'dwarfdump'),'#!/bin/sh\necho "UUID: AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE (arm64)"\n',{mode:0o755});
    const sha = 'a'.repeat(40);
    const manifest = JSON.parse(run(cli,['apple','verify','--archive',fixture], {
        PATH: bin+':'+env.PATH, CI_REPO:'org/pilot', CI_PIPELINE_NUMBER:'101', CI_COMMIT_SHA:sha, MARKETING_VERSION:version.marketingVersion,
    }));
    assert.equal(manifest.commit, sha);
    assert.equal(manifest.buildNumber, version.buildNumber);
    const pkg = join(root,'Pilot.pkg');
    await writeFile(pkg,'installer fixture');
    await writeFile(join(bin,'pkgutil'),`#!/bin/sh
set -eu
if [ "$1" = "--check-signature" ]; then echo "Fixture signature"; exit 0; fi
test "$1" = "--expand-full"
mkdir -p "$3/Payload/Pilot.app/Contents"
cp Pilot.xcarchive/Products/Applications/Pilot.app/Info.plist "$3/Payload/Pilot.app/Contents/"
`,{mode:0o755});
    await writeFile(join(bin,'codesign'),'#!/bin/sh\ntest "$1" = "--verify"\n',{mode:0o755});
    const installer = JSON.parse(run(cli,['apple','verify','--package',pkg], {
        PATH: bin+':'+env.PATH, CI_REPO:'org/pilot', CI_PIPELINE_NUMBER:'101', CI_COMMIT_SHA:sha, MARKETING_VERSION:version.marketingVersion,
    }));
    assert.equal(installer.platform,'macOS');
    assert.equal(installer.buildNumber,version.buildNumber);
    console.log('Verified offline npm ci, CLI version, upload arguments and both Apple artifact formats.');
} finally {
    await rm(root,{recursive:true,force:true});
}
