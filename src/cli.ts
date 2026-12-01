#!/usr/bin/env bun
import {dirname,delimiter} from 'node:path';
import {fileURLToPath} from 'node:url';
import {type Env,githubEnv,appleEnv,installCleanup} from './core';
import {appConfig} from './config';
import {github,apple} from './http';
import {deploy} from './deployment';
import {type AppleConfig,inspectApple} from './apple';
import {appleOperation,nativeValidate,simulatorSmoke} from './native';
import {type PlayConfig,playUpload} from './play';
import {type FirebaseConfig,firebaseUpload} from './firebase';
import {androidSetup,androidCheck} from './android';
import metadata from '../package.json';
export const version=metadata.version;
const actions:Record<string,string[]>={deploy:['alpha','beta'],apple:['upload','recover','inspect','native-validate','simulator-smoke'],play:['upload'],firebase:['upload'],android:['setup','check']};
export function parseArgs(args:string[]):{command:string;action:string;config?:string}|null {
    if (args.length===1 && ['--version','-v'].includes(args[0])) {console.log('release-tools '+version);return null;}
    if (!args.length || args.includes('--help') || args.includes('-h')) {
        console.log('release-tools '+version+'\n'+Object.entries(actions).map(([key,value])=>`  ${key} ${value.join('|')}`).join('\n')+'\n  apple --config <path>');return null;
    }
    const [command,action,...rest]=args;
    if (!actions[command]?.includes(action)) throw new Error('Unknown command; use release-tools --help');
    if (rest.length && !(command==='apple' && rest.length===2 && rest[0]==='--config' && rest[1])) throw new Error('Unknown or incomplete arguments');
    return {command,action,config:rest[1]};
}
export async function main(args=process.argv.slice(2),environment:Env=process.env):Promise<void> {
    const parsed=parseArgs(args);if (!parsed) return;
    const {command,action}=parsed;
    let env={...environment};
    // Nested preparation commands can invoke this same installed CLI.
    env.RELEASE_TOOLS_ENTRY=fileURLToPath(import.meta.url);
    env.PATH=[dirname(process.execPath),dirname(fileURLToPath(import.meta.url)),env.PATH ?? '',`${env.HOME ?? ''}/.local/bin`,'/opt/homebrew/bin'].join(delimiter);
    let result:unknown;
    if (command==='deploy') {env=await githubEnv(env);result=await deploy(github(env),env,action as 'alpha'|'beta');}
    else if (command==='android') {if (action==='setup') await androidSetup();else await androidCheck(env);}
    else if (command==='apple') {
        const config=await appConfig<AppleConfig>('apple',parsed.config);
        env.APPLE_CONFIG=parsed.config ?? 'app.yaml';
        if (action==='native-validate') result=await nativeValidate(config,env);
        else if (action==='simulator-smoke') await simulatorSmoke(config,env);
        else {env=await appleEnv(env);result=action==='inspect' ? await inspectApple(apple(env),config,env) :
            await appleOperation(action as 'upload'|'recover',config,env,apple(env),github(env));}
    } else {
        env=await githubEnv(env);
        result=command==='play' ? await playUpload(await appConfig<PlayConfig>('play'),env,github(env)) : await firebaseUpload(await appConfig<FirebaseConfig>('firebase'),env,github(env));
    }
    if (result) console.log(JSON.stringify(result));
}
if (import.meta.main) {installCleanup();main().catch(error=>{console.error(error.message ?? String(error));process.exitCode=1;});}
