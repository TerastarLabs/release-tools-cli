import {describe,test,expect} from 'bun:test';
import {stat,readdir} from 'node:fs/promises';import {join} from 'node:path';
import {githubEnv,appleEnv,bitwarden,privateFile,withPrivateDir,type Runner,type Json,credentialJson} from '../src/core';
import {playCredentials} from '../src/play';
import {parseArgs} from '../src/cli';
const execSecrets=(entries:{key:string;value:string}[]):Runner=>async()=>JSON.stringify(entries);
describe('credential isolation and CLI boundaries',()=>{
    test('malformed credential errors do not echo secret contents',()=>{try {credentialJson('private-value-not-json','Firebase');}catch(error:any){expect(error.message).not.toContain('private-value');}});
    test('existing GitHub token never loads Bitwarden',async()=>{expect((await githubEnv({GH_TOKEN:'existing'},async()=>{throw new Error('must not run');})).GH_TOKEN).toBe('existing');});
    test('owner token takes precedence over generic token',async()=>{const result=await githubEnv({CI_REPO:'some-org/pilot'},execSecrets([{key:'GH_TOKEN_SOME_ORG',value:'owner'},{key:'GH_TOKEN',value:'generic'}]));expect(result.GH_TOKEN).toBe('owner');});
    test('unrelated duplicate secrets are ignored',async()=>{const result=await githubEnv({CI_REPO:'org/pilot'},execSecrets([{key:'unrelated',value:'a'},{key:'unrelated',value:'b'},{key:'GH_TOKEN',value:'generic'}]));expect(result.GH_TOKEN).toBe('generic');});
    test('ambiguous matching secrets fail',async()=>{await expect(githubEnv({},execSecrets([{key:'GH_TOKEN',value:'a'},{key:'GH_TOKEN',value:'b'}]))).rejects.toThrow('Duplicate');});
    test('missing GitHub credential fails',async()=>{await expect(githubEnv({},execSecrets([]))).rejects.toThrow('credential');});
    test('Apple credential loading removes Bitwarden access from children',async()=>{
        const keys=['APPLE_TEAM_ID','ASC_KEY_ID','ASC_ISSUER_ID','ASC_PRIVATE_KEY','GH_TOKEN'];
        const result=await appleEnv({BWS_ACCESS_TOKEN:'fixture'},execSecrets(keys.map(key=>({key,value:key}))));expect(result.ASC_PRIVATE_KEY).toBe('ASC_PRIVATE_KEY');expect(result.BWS_ACCESS_TOKEN).toBeUndefined();
    });
    test('private files are 0600 and cleaned after failure',async()=>{
        let directory='';await expect(withPrivateDir(async dir=>{directory=dir;const path=join(dir,'credential');await privateFile(path,'fixture');expect((await stat(path)).mode&0o777).toBe(0o600);throw new Error('failed build');})).rejects.toThrow('failed build');expect(await Bun.file(join(directory,'credential')).exists()).toBe(false);
    });
    test('only selected Play keystore is materialized',async()=>{
        await withPrivateDir(async dir=>{const value=await playCredentials({CI_REPO:'org/game'},dir,execSecrets([{key:'PLAY_GAME_KEYSTORE',value:Buffer.from('key').toString('base64')},{key:'PLAY_GAME_PASSWORD',value:'password'},{key:'PLAY_PUBLISHER_JSON',value:'{}'},{key:'PLAY_OTHER_KEYSTORE',value:'must not be materialized'}]));expect(await readdir(dir)).toEqual(['upload.p12']);expect(value.env.ANDROID_KEY_ALIAS).toBe('upload');expect((await stat(join(dir,'upload.p12'))).mode&0o777).toBe(0o600);});
    });
    test('missing selected Play key stops materialization',async()=>{await withPrivateDir(async dir=>{await expect(playCredentials({CI_REPO:'org/game'},dir,execSecrets([]))).rejects.toThrow('Missing Play');expect(await readdir(dir)).toEqual([]);});});
    test('CLI accepts custom Apple configuration',()=>{expect(parseArgs(['apple','upload','--config','custom/app.json','--archive','build/App.xcarchive'])).toEqual({command:'apple',action:'upload',config:'custom/app.json',archive:'build/App.xcarchive'});});
    test('CLI rejects retired or incomplete commands',()=>{for (const args of [['feedback'],['apple','native-validate'],['apple','simulator-smoke'],['apple','upload'],['apple','upload','--config'],['deploy','production']]) expect(()=>parseArgs(args)).toThrow();});
});
