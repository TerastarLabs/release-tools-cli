import {open,readFile,rm,writeFile,rename,mkdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {type Env,type Runner,run,sleep} from './core';

// A shared pool of iOS simulators. Callers lease a device, use it, and release it; release erases the device so the
// next holder starts clean. The pool grows when no free device matches and `reap` removes devices left idle.
// Devices live in Xcode's default device set because xcodebuild cannot target devices in a custom set.

export interface Lease {pid?:number;label:string;expires:number}
export interface PoolDevice {udid:string;name:string;deviceType:string;runtime:string;clean:boolean;lastUsed:number;holder?:Lease}
export interface PoolState {devices:PoolDevice[]}
export interface PoolOptions {home:string;exec:Runner;now:()=>number;alive:(pid:number)=>boolean;lockTimeoutMs?:number}
export interface AcquireRequest {device:string;runtime?:string;label:string;pid?:number;holdMs:number}

const PREFIX='rt-pool ';
const HOUR=3_600_000;
export const DEFAULT_HOLD_MS=2*HOUR;
export const DEFAULT_IDLE_MS=7*24*HOUR;

export function poolOptions(env:Env,exec:Runner=run):PoolOptions {
    return {home:env.RELEASE_TOOLS_SIM_HOME || join(homedir(),'Library/Application Support/release-tools/simulators'),exec,
        now:Date.now,alive:pid=>{try {process.kill(pid,0);return true;} catch (error:any) {return error?.code==='EPERM';}}};
}
export function duration(value:string):number {
    const match=/^([1-9][0-9]*)(m|h|d)$/.exec(value);
    if (!match) throw new Error('Durations look like 30m, 2h or 7d');
    return Number(match[1])*{m:60_000,h:HOUR,d:24*HOUR}[match[2] as 'm'|'h'|'d'];
}

function held(device:PoolDevice,options:PoolOptions):boolean {
    const holder=device.holder;
    if (!holder || holder.expires<=options.now()) return false;
    return holder.pid===undefined || options.alive(holder.pid);
}
async function withLock<T>(options:PoolOptions,fn:(state:PoolState)=>Promise<T>):Promise<T> {
    await mkdir(options.home,{recursive:true});
    const lock=join(options.home,'pool.lock'),deadline=Date.now()+(options.lockTimeoutMs??120_000);
    for (;;) {
        try {const file=await open(lock,'wx');await file.writeFile(String(process.pid));await file.close();break;}
        catch (error:any) {
            if (error?.code!=='EEXIST') throw error;
            const owner=Number(await readFile(lock,'utf8').catch(()=>''));
            if (owner && !options.alive(owner)) {await rm(lock,{force:true});continue;}
            if (Date.now()>deadline) throw new Error('Timed out waiting for the simulator pool lock: '+lock);
            await sleep(100);
        }
    }
    try {
        const path=join(options.home,'pool.json');
        const state:PoolState=await readFile(path,'utf8').then(JSON.parse,()=>({devices:[]}));
        const result=await fn(state);
        await writeFile(path+'.tmp',JSON.stringify(state,null,2)+'\n');await rename(path+'.tmp',path);
        return result;
    } finally {await rm(lock,{force:true});}
}

interface Inventory {devices:Map<string,{available:boolean;state:string}>;runtimes:{identifier:string;name:string;version:string;types:{identifier:string;name:string}[]}[]}
async function inventory(exec:Runner):Promise<Inventory> {
    const listed=JSON.parse(await exec(['xcrun','simctl','list','-j','devices','runtimes'],{capture:true}));
    const devices=new Map<string,{available:boolean;state:string}>();
    for (const group of Object.values(listed.devices??{}) as any[]) for (const device of group) devices.set(device.udid,{available:device.isAvailable!==false,state:device.state});
    const runtimes=(listed.runtimes??[]).filter((runtime:any)=>runtime.isAvailable && runtime.platform==='iOS')
        .map((runtime:any)=>({identifier:runtime.identifier,name:runtime.name,version:runtime.version,types:(runtime.supportedDeviceTypes??[]).map((type:any)=>({identifier:type.identifier,name:type.name}))}));
    return {devices,runtimes};
}
function newer(a:string,b:string):number {
    const x=a.split('.').map(Number),y=b.split('.').map(Number);
    for (let i=0;i<Math.max(x.length,y.length);i++) if ((x[i]??0)!==(y[i]??0)) return (y[i]??0)-(x[i]??0);
    return 0;
}
export function resolveTarget(runtimes:Inventory['runtimes'],device:string,runtime?:string):{deviceType:string;deviceName:string;runtime:string} {
    const candidates=runtimes.filter(entry=>!runtime || [entry.identifier,entry.name,entry.version].includes(runtime)).sort((a,b)=>newer(a.version,b.version));
    for (const entry of candidates) {
        const type=entry.types.find(type=>type.name===device || type.identifier===device);
        if (type) return {deviceType:type.identifier,deviceName:type.name,runtime:entry.identifier};
    }
    throw new Error(`No available iOS runtime${runtime?' '+runtime:''} supports device "${device}"`);
}
function prune(state:PoolState,known:Inventory['devices']):void {
    state.devices=state.devices.filter(device=>known.has(device.udid));
}
async function erase(exec:Runner,udid:string):Promise<void> {
    await exec(['xcrun','simctl','shutdown',udid],{allowFailure:true,capture:true,quiet:true});
    await exec(['xcrun','simctl','erase',udid],{capture:true});
}

/** Lease a matching device, creating one when none is free. Returns the device once it is clean and shut down. */
export async function acquire(options:PoolOptions,request:AcquireRequest):Promise<PoolDevice> {
    const known=await inventory(options.exec);
    const target=resolveTarget(known.runtimes,request.device,request.runtime);
    const holder:Lease={label:request.label,expires:options.now()+request.holdMs,...(request.pid===undefined?{}:{pid:request.pid})};
    const chosen=await withLock(options,async state=>{
        prune(state,known.devices);
        const free=state.devices.filter(device=>device.deviceType===target.deviceType && device.runtime===target.runtime && !held(device,options))
            .sort((a,b)=>Number(b.clean)-Number(a.clean) || b.lastUsed-a.lastUsed);
        let device=free[0];
        if (!device) {
            const taken=new Set(state.devices.map(device=>device.name));
            let index=1;while (taken.has(`${PREFIX}${target.deviceName} #${index}`)) index++;
            const name=`${PREFIX}${target.deviceName} #${index}`;
            const udid=(await options.exec(['xcrun','simctl','create',name,target.deviceType,target.runtime],{capture:true})).trim();
            if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new Error('simctl create returned an unexpected device ID');
            device={udid,name,deviceType:target.deviceType,runtime:target.runtime,clean:true,lastUsed:options.now()};
            state.devices.push(device);
        }
        // A leased device counts as dirty until release erases it, so an abandoned lease is erased before reuse.
        const handed={...device,holder};
        device.holder=holder;device.lastUsed=options.now();device.clean=false;
        return handed;
    });
    if (!chosen.clean) {await erase(options.exec,chosen.udid);chosen.clean=true;}
    return chosen;
}

/** Erase a leased device and return it to the pool. */
export async function release(options:PoolOptions,udid:string):Promise<void> {
    await withLock(options,async state=>{
        const device=state.devices.find(device=>device.udid===udid);
        if (!device) throw new Error('Device is not in the simulator pool: '+udid);
        device.holder={label:'erasing',pid:process.pid,expires:options.now()+HOUR};device.clean=false;
    });
    let erased=false;
    try {await erase(options.exec,udid);erased=true;}
    finally {
        await withLock(options,async state=>{
            const device=state.devices.find(device=>device.udid===udid);
            if (device && device.holder?.pid===process.pid) {delete device.holder;device.clean=erased;device.lastUsed=options.now();}
        });
    }
}

/** Lease a device, run a command against it, and release it whatever the command's outcome. */
export async function runWith(options:PoolOptions,request:AcquireRequest,command:string[],env:Env):Promise<number> {
    const device=await acquire(options,{...request,pid:process.pid});
    console.error(`release-tools: leased ${device.name} (${device.udid})`);
    try {
        await options.exec(command,{env:{...env,RELEASE_TOOLS_SIM_UDID:device.udid,RELEASE_TOOLS_SIM_NAME:device.name}});
        return 0;
    } catch (error:any) {
        const code=/exit code (\d+)/.exec(String(error?.message))?.[1];
        if (!code) throw error;
        return Number(code);
    } finally {await release(options,device.udid);}
}

/** Drop records for vanished devices, free expired or abandoned leases, and delete devices idle beyond idleMs or whose runtime is gone. */
export async function reap(options:PoolOptions,idleMs:number):Promise<{deleted:string[];reclaimed:string[]}> {
    const known=await inventory(options.exec),deleted:string[]=[],reclaimed:string[]=[];
    const runtimes=new Set(known.runtimes.map(runtime=>runtime.identifier));
    const doomed=await withLock(options,async state=>{
        prune(state,known.devices);
        const doomed:PoolDevice[]=[];
        for (const device of state.devices) {
            if (device.holder && !held(device,options)) {delete device.holder;device.clean=false;reclaimed.push(device.name);}
            if (device.holder) continue;
            if (!runtimes.has(device.runtime) || !known.devices.get(device.udid)?.available || options.now()-device.lastUsed>idleMs) doomed.push(device);
        }
        state.devices=state.devices.filter(device=>!doomed.includes(device));
        return doomed;
    });
    for (const device of doomed) {
        await options.exec(['xcrun','simctl','shutdown',device.udid],{allowFailure:true,capture:true,quiet:true});
        await options.exec(['xcrun','simctl','delete',device.udid],{allowFailure:true,capture:true,quiet:true});
        deleted.push(device.name);
    }
    return {deleted,reclaimed};
}

export async function status(options:PoolOptions):Promise<PoolState> {
    const known=await inventory(options.exec);
    return withLock(options,async state=>{prune(state,known.devices);return {devices:state.devices.map(device=>({...device,...(held(device,options)?{}:{holder:undefined})}))};});
}
