#!/usr/bin/env bun
import {readFile} from 'node:fs/promises';
import {dirname,delimiter,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {type Env,githubEnv,appleEnv,installCleanup,numbered,required} from './core';
import {appConfig} from './config';
import {github,apple} from './http';
import {deploy} from './deployment';
import {type AppleConfig,inspectApple} from './apple';
import {appleOperation,verifyBuild,marketingVersion} from './native';
import {type PlayConfig,playUpload} from './play';
import {type FirebaseConfig,firebaseUpload} from './firebase';
import {androidSetup,androidCheck} from './android';
import metadata from '../package.json';
export const version=metadata.version;
const actions:Record<string,string[]>={deploy:['alpha','beta'],apple:['upload','recover','inspect','verify','version'],play:['upload'],firebase:['upload'],android:['setup','check']};
export function parseArgs(args:string[]):{command:string;action:string;config?:string;archive?:string;project?:string}|null {
    if (args.length===1 && ['--version','-v'].includes(args[0])) {console.log('release-tools '+version);return null;}
    if (!args.length || args.includes('--help') || args.includes('-h')) {
        console.log('release-tools '+version+'\n'+Object.entries(actions).map(([key,value])=>`  ${key} ${value.join('|')}`).join('\n')+'\n  apple version --project <project.xcodeproj>\n  apple verify|upload --archive <archive.xcarchive> [--config <path>]');return null;
    }
    const [command,action,...rest]=args;
    if (!actions[command]?.includes(action)) throw new Error('Unknown command; use release-tools --help');
    const options: {config?:string;archive?:string;project?:string} = {};
    while (rest.length) {
        const flag = rest.shift(), value = rest.shift();
        if (command !== 'apple' || !value || value.startsWith('--')) throw new Error('Incomplete arguments');
        if (flag === '--config' && action !== 'version' && !options.config) options.config = value;
        else if (flag === '--archive' && ['upload','verify'].includes(action) && !options.archive) options.archive = value;
        else if (flag === '--project' && action === 'version' && !options.project) options.project = value;
        else throw new Error('Unknown or duplicate argument: '+flag);
    }
    if (command === 'apple' && ['upload','verify'].includes(action) && !options.archive) throw new Error('Missing --archive');
    if (action === 'version' && !options.project) throw new Error('Missing --project');
    return {command,action,...options};
}
export async function main(args=process.argv.slice(2),environment:Env=process.env):Promise<void> {
    const parsed=parseArgs(args);if (!parsed) return;
    const {command,action}=parsed;
    let env={...environment};
    env.PATH=[dirname(process.execPath),dirname(fileURLToPath(import.meta.url)),env.PATH ?? '',`${env.HOME ?? ''}/.local/bin`,'/opt/homebrew/bin'].join(delimiter);
    let result:unknown;
    if (command==='deploy') {env=await githubEnv(env);result=await deploy(github(env),env,action as 'alpha'|'beta');}
    else if (command==='android') {if (action==='setup') await androidSetup();else await androidCheck(env);}
    else if (command==='apple' && action==='version') {
        const buildNumber=numbered(env,'CI_PIPELINE_NUMBER',100);
        const project=await readFile(join(parsed.project!,'project.pbxproj'),'utf8');
        result={buildNumber,marketingVersion:marketingVersion(project,buildNumber)};
    } else if (command==='apple') {
        const config=await appConfig<AppleConfig>('apple',parsed.config);
        if (action==='verify') {
            env.BUILD_NUMBER=numbered(env,'CI_PIPELINE_NUMBER',100);
            required(env,'MARKETING_VERSION');
            result=await verifyBuild(config,parsed.archive!,required(env,'CI_COMMIT_SHA'),env);
        }
        else {env=await appleEnv(env);result=action==='inspect' ? await inspectApple(apple(env),config) :
            await appleOperation(action as 'upload'|'recover',config,env,apple(env),github(env),parsed.archive);}
    } else {
        env=await githubEnv(env);
        result=command==='play' ? await playUpload(await appConfig<PlayConfig>('play'),env,github(env)) : await firebaseUpload(await appConfig<FirebaseConfig>('firebase'),env,github(env));
    }
    if (result) console.log(JSON.stringify(result));
}
if (import.meta.main) {installCleanup();main().catch(error=>{console.error(error.message ?? String(error));process.exitCode=1;});}
