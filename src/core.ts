import {spawn, type ChildProcess} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {rmSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, writeFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname,join} from 'node:path';

export type Env = Record<string, string | undefined>;
export type Json = Record<string, any>;
export interface RunOptions {env?: Env; cwd?: string; capture?: boolean; allowFailure?: boolean; quiet?: boolean}
export type Runner = (args: string[], options?: RunOptions) => Promise<string>;
const children=new Set<ChildProcess>();
const privateDirectories=new Set<string>();
export function installCleanup():void {
    process.once('exit',()=>{for (const child of children) child.kill();for (const path of privateDirectories) rmSync(path,{recursive:true,force:true});});
    process.once('SIGINT',()=>process.exit(130));process.once('SIGTERM',()=>process.exit(143));
}
export const run: Runner = async (args, options = {}) => {
    const [command, ...parameters] = args;
    const child = spawn(command, parameters, {
        cwd: options.cwd, env: options.env ?? process.env,
        stdio: ['ignore', options.capture ? 'pipe' : 'inherit', options.quiet ? 'ignore' : 'inherit'],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', chunk => chunks.push(chunk));
    children.add(child);
    try {
        const code = await new Promise<number | null>((resolve, reject) => {
            child.once('error', reject);
            child.once('close', resolve);
        });
        if (code !== 0 && !options.allowFailure) throw new Error(`${command} failed with exit code ${code}`);
        return Buffer.concat(chunks).toString().trimEnd();
    } finally {
        children.delete(child);
    }
};
export const sleep = (ms: number) => delay(ms);
export function required(env: Env, key: string): string {
    const value = env[key]; if (!value) throw new Error(`Missing ${key}`); return value;
}
export async function readJson<T = Json>(path: string): Promise<T> {return JSON.parse(await readFile(path, 'utf8'));}
export async function writeJson(path: string, value: unknown): Promise<void> {
    await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
export async function privateFile(path: string, data: string | Uint8Array): Promise<void> {
    await writeFile(path, data, {flag: 'wx', mode: 0o600});
}
export async function withPrivateDir<T>(fn: (directory: string) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'release-tools-'));
    privateDirectories.add(directory);
    try {return await fn(directory);} finally {await rm(directory, {recursive: true, force: true});privateDirectories.delete(directory);}
}
export async function checkArtifact(path: string, extension: '.apk' | '.aab'): Promise<void> {
    const info = await stat(path);
    if (!info.isFile() || !info.size || extname(path).toLowerCase() !== extension)
        throw new Error(`Expected a nonempty ${extension} file: ${path}`);
}
export async function ensureDirectory(path: string): Promise<void> {await mkdir(path, {recursive: true});}
export function numbered(env: Env, key: string, offset: number): string {
    const value = required(env, key);
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value) + offset)) throw new Error(`Invalid ${key}`);
    return String(Number(value) + offset);
}

export function credentialJson(value:string,label:string):Json {
    try {const result=JSON.parse(value);if (!result || typeof result!=='object' || Array.isArray(result)) throw new Error();return result;}
    catch {throw new Error('Invalid '+label+' credential JSON');}
}
