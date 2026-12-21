import {report} from './progress';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {type Env,type Json,pipelineNumber,required} from './core';
import {appConfig} from './config';
import {github,apple} from './http';
import {deploy} from './deployment';
import {type AppleConfig,inspectApple} from './apple';
import {appleOperation,verifyBuild,verifyPackage,marketingVersion} from './native';
import {type PlayConfig,playUpload} from './play';
import {type FirebaseConfig,firebaseUpload} from './firebase';
import {type PoolOptions,poolOptions,acquire,release,runWith,reap,status,duration,DEFAULT_HOLD_MS,DEFAULT_IDLE_MS} from './simulator';
import metadata from '../package.json';
export const version=metadata.version;
const actions:Record<string,string[]>={deploy:['alpha','beta','building','failed'],apple:['upload','recover','inspect','verify','version'],play:['upload'],firebase:['upload'],sim:['run','acquire','release','status','reap']};
export function parseArgs(args:string[]):{command:string;action:string;config?:string;archive?:string;pkg?:string;artifact?:string;project?:string}|null {
    if (args.length===1 && ['--version','-v'].includes(args[0])) {console.log('release-tools '+version);return null;}
    const own=args.includes('--')?args.slice(0,args.indexOf('--')):args;
    if (!args.length || own.includes('--help') || own.includes('-h')) {
        console.log('release-tools '+version+'\n'+Object.entries(actions).map(([key,value])=>`  ${key} ${value.join('|')}`).join('\n')+'\n  firebase upload --artifact <signed.apk>\n  play upload --artifact <signed.aab>\n  apple version --project <project.xcodeproj>\n  apple verify|upload (--archive <archive.xcarchive> | --package <signed.pkg>) [--config <path>]\n'+SIM_HELP);return null;
    }
    const [command,action,...rest]=args;
    if (!actions[command]?.includes(action)) throw new Error('Unknown command; use release-tools --help');
    if (command==='sim') return {command,action};
    const options: {config?:string;archive?:string;pkg?:string;artifact?:string;project?:string} = {};
    while (rest.length) {
        const flag = rest.shift(), value = rest.shift();
        if (!value || value.startsWith('--')) throw new Error('Incomplete arguments');
        if ((command === 'firebase' || command === 'play') && flag === '--artifact' && !options.artifact) {
            options.artifact = value;
            continue;
        }
        if (command !== 'apple') throw new Error('Unexpected option: '+flag);
        if (flag === '--config' && action !== 'version' && !options.config) options.config = value;
        else if (flag === '--archive' && ['upload','verify'].includes(action) && !options.archive) options.archive = value;
        else if (flag === '--package' && ['upload','verify'].includes(action) && !options.pkg) options.pkg = value;
        else if (flag === '--project' && action === 'version' && !options.project) options.project = value;
        else throw new Error('Unknown or duplicate argument: '+flag);
    }
    if ((command === 'play' || command === 'firebase') && !options.artifact) throw new Error('Missing --artifact');
    if (command === 'apple' && ['upload','verify'].includes(action) && Boolean(options.archive)===Boolean(options.pkg))
        throw new Error('Choose exactly one of --archive or --package');
    if (action === 'version' && !options.project) throw new Error('Missing --project');
    return {command,action,...options};
}
export async function main(args=process.argv.slice(2),environment:Env=process.env):Promise<void> {
    const parsed=parseArgs(args);if (!parsed) return;
    if (parsed.command==='sim') {const code=await simCommand(parsed.action,args.slice(2),environment);if (code) process.exitCode=code;return;}
    const {command,action}=parsed;
    const env={...environment};
    if (command==='deploy' && (action==='building' || action==='failed')) return report(env,action);
    if (action==='upload') await report(env,'uploading');
    let result: Json | null;
    if (command==='deploy') result=await deploy(github(env),env,action as 'alpha'|'beta');
    else if (command==='apple' && action==='version') {
        const buildNumber=pipelineNumber(env);
        const project=await readFile(join(parsed.project!,'project.pbxproj'),'utf8');
        result={buildNumber,marketingVersion:marketingVersion(project,buildNumber)};
    } else if (command==='apple') {
        const config=await appConfig<AppleConfig>('apple',parsed.config);
        if (action==='verify') {
            env.BUILD_NUMBER=pipelineNumber(env);
            required(env,'MARKETING_VERSION');
            const sha=required(env,'CI_COMMIT_SHA');
            result=parsed.pkg ? await verifyPackage(config,parsed.pkg,sha,env) : await verifyBuild(config,parsed.archive!,sha,env);
        }
        else {result=action==='inspect' ? await inspectApple(apple(env),config) :
            await appleOperation(action as 'upload'|'recover',config,env,apple(env),github(env),parsed.pkg ? {pkg:parsed.pkg} : parsed.archive);}
    } else {
        result=command==='play' ? await playUpload(await appConfig<PlayConfig>('play'),env,github(env),parsed.artifact!) : await firebaseUpload(await appConfig<FirebaseConfig>('firebase'),env,github(env),parsed.artifact!);
    }
    if (command==='deploy' && result) await report(env,'queued',result);
    if (action==='upload') {
        if (!result) await report(env,'skipped');
        else if (command==='apple') await report(env,'ready',{
            buildNumber:result.buildNumber,testingUri:'https://appstoreconnect.apple.com/apps/'+result.appId+'/testflight'
        });
        else if (command==='firebase') await report(env,'distributed',result);
        else if (result.releaseStatus==='draft') await report(env,'draft',result);
        else await report(env,'submitted',{
            versionCode:result.versionCode,testingUri:'https://play.google.com/apps/testing/'+result.package
        });
    }
    if (result) console.log(JSON.stringify(result));
}

const SIM_HELP=`  sim run --device <type> [--runtime <iOS x.y>] [--label <text>] -- <command...>
  sim acquire --device <type> [--runtime <iOS x.y>] [--label <text>] [--hold 2h] [--pid <pid>]
  sim release <udid>
  sim status
  sim reap [--idle 7d]`;
export interface SimArgs {device?:string;runtime?:string;label?:string;hold?:string;pid?:string;idle?:string;udid?:string;command:string[]}
export function parseSim(action:string,args:string[],env:Env={}):SimArgs {
    const split=args.indexOf('--'),rest=split<0?[...args]:args.slice(0,split),command=split<0?[]:args.slice(split+1);
    const allowed:Record<string,string[]>={run:['device','runtime','label'],acquire:['device','runtime','label','hold','pid'],release:[],status:[],reap:['idle']};
    const parsed:SimArgs={command};
    if (action==='release') {const udid=rest.shift();if (!udid || udid.startsWith('--')) throw new Error('Missing device ID');parsed.udid=udid;}
    while (rest.length) {
        const flag=rest.shift()!,value=rest.shift(),key=flag.slice(2) as keyof SimArgs;
        if (!flag.startsWith('--') || !allowed[action].includes(key) || parsed[key]!==undefined) throw new Error('Unknown or duplicate argument: '+flag);
        if (!value || value.startsWith('--')) throw new Error('Incomplete arguments');
        (parsed as any)[key]=value;
    }
    if (action==='run' && !command.length) throw new Error('Missing command after --');
    if (action!=='run' && split>=0) throw new Error('Only sim run takes a command');
    if (['run','acquire'].includes(action)) {
        parsed.device??=env.RELEASE_TOOLS_SIM_DEVICE;
        if (!parsed.device) throw new Error('Missing --device (or RELEASE_TOOLS_SIM_DEVICE)');
    }
    if (parsed.pid!==undefined && !/^[1-9][0-9]*$/.test(parsed.pid)) throw new Error('Invalid --pid');
    return parsed;
}
export async function simCommand(action:string,args:string[],env:Env,options:PoolOptions=poolOptions(env)):Promise<number> {
    const parsed=parseSim(action,args,env);
    const request=()=>({device:parsed.device!,runtime:parsed.runtime,label:parsed.label??'release-tools',
        holdMs:parsed.hold?duration(parsed.hold):DEFAULT_HOLD_MS,...(parsed.pid?{pid:Number(parsed.pid)}:{})});
    if (action==='run') return runWith(options,request(),parsed.command,env);
    if (action==='acquire') {const device=await acquire(options,request());console.log(JSON.stringify({udid:device.udid,name:device.name,expires:new Date(device.holder!.expires).toISOString()}));}
    else if (action==='release') await release(options,parsed.udid!);
    else if (action==='status') console.log(JSON.stringify(await status(options),null,2));
    else console.log(JSON.stringify(await reap(options,parsed.idle?duration(parsed.idle):DEFAULT_IDLE_MS)));
    return 0;
}
