import {rmSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export type Env = Record<string, string | undefined>;
export type Json = Record<string, any>;
export interface RunOptions {env?: Env; cwd?: string; capture?: boolean; allowFailure?: boolean}
export type Runner = (args: string[], options?: RunOptions) => Promise<string>;
const children=new Set<ReturnType<typeof Bun.spawn>>();
const privateDirectories=new Set<string>();
export function installCleanup():void {
    process.once('exit',()=>{for (const child of children) child.kill();for (const path of privateDirectories) rmSync(path,{recursive:true,force:true});});
    process.once('SIGINT',()=>process.exit(130));process.once('SIGTERM',()=>process.exit(143));
}
export const run: Runner = async (args, options = {}) => {
    const child = Bun.spawn(args, {cwd: options.cwd, env: options.env ?? process.env,
        stdin: 'ignore', stdout: options.capture ? 'pipe' : 'inherit', stderr: 'inherit'});
    children.add(child);
    const output = options.capture ? await new Response(child.stdout).text() : '';
    const code = await child.exited;children.delete(child);
    if (code && !options.allowFailure) throw new Error(`${args[0]} failed with exit code ${code}`);
    return output.trimEnd();
};
export const sleep = (ms: number) => Bun.sleep(ms);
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
export async function bitwarden(exec: Runner = run, wanted?: Set<string>): Promise<Record<string, string>> {
    let entries: {key: string; value: string}[];
    try {entries=JSON.parse(await exec(['bws', 'secret', 'list', '--output', 'json'], {capture: true}));}
    catch {throw new Error('Invalid Bitwarden response');}
    const result: Record<string, string> = {};
    for (const item of entries) {
        if (wanted && !wanted.has(item.key)) continue;
        if (Object.hasOwn(result, item.key)) throw new Error(`Duplicate Bitwarden secret: ${item.key}`);
        result[item.key] = item.value;
    }
    return result;
}
export function ownerTokenKey(env: Env): string {
    return 'GH_TOKEN_' + (env.CI_REPO_OWNER ?? env.CI_REPO?.split('/')[0] ?? '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}
export async function githubEnv(env: Env, exec: Runner = run): Promise<Env> {
    if (env.GH_TOKEN) return {...env};
    const secrets = await bitwarden(exec,new Set([ownerTokenKey(env),'GH_TOKEN']));
    const token = secrets[ownerTokenKey(env)] || secrets.GH_TOKEN;
    if (!token) throw new Error('GitHub credential missing');
    return {...env, GH_TOKEN: token};
}
export async function appleEnv(env: Env, exec: Runner = run): Promise<Env> {
    const names = ['APPLE_TEAM_ID','ASC_KEY_ID','ASC_ISSUER_ID','ASC_PRIVATE_KEY'];
    if (env.GH_TOKEN && names.every(key => env[key])) return {...env};
    const secrets = await bitwarden(exec,new Set([...names,ownerTokenKey(env),'GH_TOKEN']));
    const result = {...env};
    for (const key of names) result[key] = env[key] || secrets[key];
    result.GH_TOKEN = env.GH_TOKEN || secrets[ownerTokenKey(env)] || secrets.GH_TOKEN;
    for (const key of [...names, 'GH_TOKEN']) required(result, key);
    delete result.BWS_ACCESS_TOKEN;
    return result;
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
