import {expect,test} from 'vitest';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,copyFileSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('install latest or a rollback pin without credentials, package scripts or registry access',()=>{
    const root=mkdtempSync(join(tmpdir(),'installer-'));
    try {
        const env={...process.env,PATH:root+':'+process.env.PATH,BWS_ACCESS_TOKEN:'test',
            npm_config_cache:join(root,'cache'),FIXTURES:root};
        const run=(file:string,...args:string[])=>execFileSync(file,args,{env,cwd:root,encoding:'utf8',stdio:'pipe'});
        const write=(file:string,text:string)=>writeFileSync(join(root,file),text,{mode:0o755});
        mkdirSync(join(root,'package'));
        mkdirSync(join(root,'tools/release'),{recursive:true});
        copyFileSync('scripts/install-release.sh',join(root,'tools/release/install.sh'));
        write('package.json','{"private":true}');
        write('curl',`#!/bin/bash
set -eu
test -z "\${BWS_ACCESS_TOKEN:-}"
url="\${@: -3:1}"
echo "$url" >> "$FIXTURES/log"
cp "$FIXTURES/\${url##*/}" "\${@: -1}"
`);
        function release(version:string) {
            const asset='release-tools-'+version+'.tgz';
            write('package/package.json',JSON.stringify({name:'@terastarlabs/release-tools',version,
                bin:{'release-tools':'cli'},scripts:{postinstall:'exit 1'}}));
            write('package/cli','#!/bin/sh\necho release-tools '+version+'\n');
            run('tar','czf',asset,'package');
            return createHash('sha256').update(readFileSync(join(root,asset))).digest('hex')+'  '+asset+'\n';
        }
        const install=()=>run('bash','tools/release/install.sh');
        const latest=release('1.2.3');
        write('release-tools.sha256',latest);
        expect(install()).toContain('release-tools 1.2.3');
        write('tools/release/release-tools.sha256',release('1.2.2'));
        expect(install()).toContain('release-tools 1.2.2');
        expect(readFileSync(join(root,'log'),'utf8').trim().split('\n').map(url=>url.split('releases/')[1]))
            .toEqual(['latest/download/release-tools.sha256','download/v1.2.3/release-tools-1.2.3.tgz',
                'download/v1.2.2/release-tools-1.2.2.tgz']);
        write('tools/release/release-tools.sha256',latest.replace('1.2.3','1.2.2'));
        expect(install).toThrow();
        write('tools/release/release-tools.sha256',latest+'another line');
        expect(install).toThrow();
    } finally {rmSync(root,{recursive:true,force:true});}
},30000);
