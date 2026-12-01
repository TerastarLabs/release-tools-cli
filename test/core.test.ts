import {existsSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {describe,test,expect} from 'vitest';
import {stat} from 'node:fs/promises';import {join} from 'node:path';
import {checkArtifact,privateFile,withPrivateDir,credentialJson} from '../src/core';
import {parseArgs} from '../src/cli';
describe('credential isolation and CLI boundaries',()=>{
    test('malformed credential errors do not echo secret contents',()=>{try {credentialJson('private-value-not-json','Firebase');}catch(error:any){expect(error.message).not.toContain('private-value');}});
    test('private files are 0600 and cleaned after failure',async()=>{
        let directory='';await expect(withPrivateDir(async dir=>{directory=dir;const path=join(dir,'credential');await privateFile(path,'fixture');expect((await stat(path)).mode&0o777).toBe(0o600);throw new Error('failed build');})).rejects.toThrow('failed build');expect(existsSync(join(directory,'credential'))).toBe(false);
    });
    test('Android upload commands require a supplied artifact', () => {
        for (const command of ['play', 'firebase']) {
            expect(() => parseArgs([command, 'upload'])).toThrow('Missing --artifact');
            expect(parseArgs([command, 'upload', '--artifact', 'dist/file'])?.artifact).toBe('dist/file');
        }
        expect(() => parseArgs(['android','setup'])).toThrow();
        expect(() => parseArgs(['android','check'])).toThrow();
    });
    test('rejects empty or mismatched Android artifact files', async () => {
        await withPrivateDir(async dir => {
            const apk = join(dir,'game.apk');
            await writeFile(apk,'');
            await expect(checkArtifact(apk,'.apk')).rejects.toThrow('nonempty');
            await writeFile(apk,'fixture');
            await checkArtifact(apk,'.apk');
            await expect(checkArtifact(apk,'.aab')).rejects.toThrow('nonempty');
        });
    });
    test('CLI accepts custom Apple configuration',()=>{expect(parseArgs(['apple','upload','--config','custom/app.json','--archive','build/App.xcarchive'])).toEqual({command:'apple',action:'upload',config:'custom/app.json',archive:'build/App.xcarchive'});});
    test('CLI rejects retired or incomplete commands',()=>{for (const args of [['feedback'],['apple','native-validate'],['apple','simulator-smoke'],['apple','upload'],['apple','upload','--config'],['deploy','production']]) expect(()=>parseArgs(args)).toThrow();});
});
