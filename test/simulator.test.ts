import {describe,test,expect} from 'vitest';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {type Runner} from '../src/core';
import {type PoolOptions,acquire,release,runWith,reap,status,duration,resolveTarget} from '../src/simulator';
import {parseSim} from '../src/cli';

const HOUR=3_600_000;
const runtime=(version:string,available=true)=>({identifier:`com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.','-')}`,name:'iOS '+version,version,platform:'iOS',isAvailable:available,
    supportedDeviceTypes:[{identifier:'com.apple.CoreSimulator.SimDeviceType.iPhone-17',name:'iPhone 17'},{identifier:'com.apple.CoreSimulator.SimDeviceType.iPad-A16',name:'iPad (A16)'}]});

/** In-memory simctl: tracks devices, records every call. */
function fakeSimctl(runtimes=[runtime('26.2'),runtime('27.2')]) {
    const devices=new Map<string,{name:string;runtime:string;state:string;dirty:boolean}>(),calls:string[][]=[];let next=0;
    const exec:Runner=async(args,options)=>{
        calls.push(args);
        if (args[0]!=='xcrun') {if (args[0]==='false') throw new Error('false failed with exit code 3');return '';}
        const [,,verb,...rest]=args;
        if (verb==='list') {
            const grouped:Record<string,any[]>={};
            for (const [udid,device] of devices) (grouped[device.runtime]??=[]).push({udid,name:device.name,state:device.state,isAvailable:runtimes.some(entry=>entry.identifier===device.runtime && entry.isAvailable)});
            return JSON.stringify({devices:grouped,runtimes});
        }
        if (verb==='create') {const udid=`00000000-0000-0000-0000-${String(++next).padStart(12,'0')}`;devices.set(udid,{name:rest[0],runtime:rest[2],state:'Shutdown',dirty:false});return udid;}
        const device=devices.get(rest[0]);
        if (verb==='shutdown') {if (device) device.state='Shutdown';return '';}
        if (verb==='erase') {if (!device) throw new Error('erase failed with exit code 1');device.dirty=false;return '';}
        if (verb==='delete') {devices.delete(rest[0]);return '';}
        throw new Error('unexpected simctl '+verb);
    };
    return {devices,calls,exec,runtimes};
}
async function pool(fn:(options:PoolOptions,sim:ReturnType<typeof fakeSimctl>,clock:{now:number},dead:Set<number>)=>Promise<void>,sim=fakeSimctl()):Promise<void> {
    const home=await mkdtemp(join(tmpdir(),'release-tools-sim-')),clock={now:1_000_000},dead=new Set<number>();
    try {await fn({home,exec:sim.exec,now:()=>clock.now,alive:pid=>!dead.has(pid),lockTimeoutMs:2000},sim,clock,dead);}
    finally {await rm(home,{recursive:true,force:true});}
}
const ask={device:'iPhone 17',label:'test',holdMs:2*HOUR};

describe('simulator pool',()=>{
    test('creates a device on the newest runtime when none is free',async()=>pool(async(options,sim)=>{
        const device=await acquire(options,ask);
        expect(device.name).toBe('rt-pool iPhone 17 #1');
        expect(device.runtime).toContain('iOS-27-2');
        expect(sim.devices.size).toBe(1);
    }));
    test('grows on demand while devices are held, and reuses them once released',async()=>pool(async(options,sim)=>{
        const first=await acquire(options,ask),second=await acquire(options,ask);
        expect(second.udid).not.toBe(first.udid);expect(second.name).toBe('rt-pool iPhone 17 #2');
        await release(options,first.udid);
        const third=await acquire(options,ask);
        expect(third.udid).toBe(first.udid);
        expect(sim.devices.size).toBe(2);
    }));
    test('release erases the device before it is free again',async()=>pool(async(options,sim)=>{
        const device=await acquire(options,ask);sim.calls.length=0;
        await release(options,device.udid);
        expect(sim.calls).toContainEqual(['xcrun','simctl','erase',device.udid]);
        expect((await status(options)).devices[0]).toMatchObject({clean:true,holder:undefined});
    }));
    test('devices are matched by type and runtime',async()=>pool(async options=>{
        const phone=await acquire(options,ask);await release(options,phone.udid);
        const pad=await acquire(options,{...ask,device:'iPad (A16)'});
        const older=await acquire(options,{...ask,runtime:'26.2'});
        expect(new Set([phone.udid,pad.udid,older.udid]).size).toBe(3);
        expect(older.runtime).toContain('iOS-26-2');
    }));
    test('a lease whose holder died is reclaimed and erased before reuse',async()=>pool(async(options,sim,_clock,dead)=>{
        const abandoned=await acquire(options,{...ask,pid:4242});dead.add(4242);sim.calls.length=0;
        const device=await acquire(options,ask);
        expect(device.udid).toBe(abandoned.udid);
        expect(sim.calls).toContainEqual(['xcrun','simctl','erase',device.udid]);
    }));
    test('an expired lease is reclaimed; an unexpired one is not',async()=>pool(async(options,_sim,clock)=>{
        const held=await acquire(options,{...ask,holdMs:HOUR});
        clock.now+=HOUR/2;expect((await acquire(options,ask)).udid).not.toBe(held.udid);
        clock.now+=HOUR;expect((await acquire(options,ask)).udid).toBe(held.udid);
    }));
    test('run releases the device after the command fails and passes its exit code back',async()=>pool(async(options,sim)=>{
        const code=await runWith(options,ask,['false'],{});
        expect(code).toBe(3);
        const [device]=(await status(options)).devices;
        expect(device).toMatchObject({clean:true,holder:undefined});
        expect(sim.calls.filter(call=>call[2]==='erase')).toEqual([['xcrun','simctl','erase',device.udid]]);
    }));
    test('run exposes the device ID to the command',async()=>pool(async options=>{
        let seen:string|undefined;
        const exec:Runner=async(args,opts)=>{if (args[0]==='echo') {seen=opts?.env?.RELEASE_TOOLS_SIM_UDID;return '';}return options.exec(args,opts);};
        await runWith({...options,exec},ask,['echo'],{});
        expect(seen).toMatch(/^0{8}-/);
    }));
    test('reap deletes idle devices, keeps recent and held ones, and frees abandoned leases',async()=>pool(async(options,sim,clock,dead)=>{
        const idle=await acquire(options,ask),busy=await acquire(options,{...ask,holdMs:30*24*HOUR}),abandoned=await acquire(options,{...ask,pid:99});
        await release(options,idle.udid);
        clock.now+=8*24*HOUR;
        dead.add(99);
        const result=await reap(options,7*24*HOUR);
        expect(result.deleted).toEqual([idle.name,abandoned.name]);
        expect(result.reclaimed).toContain(abandoned.name);
        expect([...sim.devices.keys()]).toEqual([busy.udid]);
    }));
    test('reap deletes devices whose runtime was removed',async()=>{
        const sim=fakeSimctl();
        await pool(async options=>{
            const old=await acquire(options,{...ask,runtime:'26.2'});await release(options,old.udid);
            sim.runtimes[0].isAvailable=false;
            expect((await reap(options,7*24*HOUR)).deleted).toEqual([old.name]);
        },sim);
    });
    test('records for devices deleted outside the pool are dropped',async()=>pool(async(options,sim)=>{
        const device=await acquire(options,ask);await release(options,device.udid);
        sim.devices.delete(device.udid);
        expect((await status(options)).devices).toEqual([]);
        expect((await acquire(options,ask)).name).toBe('rt-pool iPhone 17 #1');
    }));
    test('concurrent acquires never share a device',async()=>pool(async options=>{
        const devices=await Promise.all(Array.from({length:6},()=>acquire(options,ask)));
        expect(new Set(devices.map(device=>device.udid)).size).toBe(6);
    }));
    test('a lock left by a dead process is broken',async()=>pool(async(options,_sim,_clock,dead)=>{
        await acquire(options,ask);
        await writeFile(join(options.home,'pool.lock'),'777');dead.add(777);
        await expect(acquire(options,ask)).resolves.toBeTruthy();
    }));
    test('unknown devices and runtimes are rejected',()=>{
        const runtimes=[runtime('27.2')].map(entry=>({identifier:entry.identifier,name:entry.name,version:entry.version,types:entry.supportedDeviceTypes}));
        expect(()=>resolveTarget(runtimes,'iPhone 3G')).toThrow('iPhone 3G');
        expect(()=>resolveTarget(runtimes,'iPhone 17','9.0')).toThrow('9.0');
        expect(resolveTarget(runtimes,'iPhone 17','iOS 27.2').deviceName).toBe('iPhone 17');
    });
});
describe('sim arguments',()=>{
    test('run splits its own flags from the command',()=>{
        expect(parseSim('run',['--device','iPhone 17','--','xcodebuild','test','--help'])).toMatchObject({device:'iPhone 17',command:['xcodebuild','test','--help']});
    });
    test('device falls back to RELEASE_TOOLS_SIM_DEVICE',()=>{
        expect(parseSim('acquire',[],{RELEASE_TOOLS_SIM_DEVICE:'iPhone 17'}).device).toBe('iPhone 17');
        expect(()=>parseSim('acquire',[])).toThrow('--device');
    });
    test('bad arguments are rejected',()=>{
        expect(()=>parseSim('run',['--device','iPhone 17'])).toThrow('Missing command');
        expect(()=>parseSim('status',['--','ls'])).toThrow();
        expect(()=>parseSim('release',[])).toThrow('device ID');
        expect(()=>parseSim('acquire',['--device','a','--idle','1d'])).toThrow('--idle');
        expect(()=>parseSim('acquire',['--device','a','--pid','abc'])).toThrow('--pid');
    });
    test('durations',()=>{
        expect(duration('30m')).toBe(30*60_000);expect(duration('2h')).toBe(2*HOUR);expect(duration('7d')).toBe(7*24*HOUR);
        for (const bad of ['','0h','2','1.5h','2w']) expect(()=>duration(bad)).toThrow();
    });
});
