import {existsSync} from 'node:fs';
import {parse} from 'yaml';
import {readFile} from 'node:fs/promises';
import {extname} from 'node:path';
import {type Json,readJson} from './core';

export async function appConfig<T>(kind:'apple'|'play'|'firebase',path?:string):Promise<T> {
    if (!path) {
        for (const candidate of ['app.yaml','app.yml']) {
            if (existsSync(candidate)) {path=candidate;break;}
        }
        if (!path && kind === 'firebase') throw new Error('Missing Firebase configuration in app.yaml or app.yml');
        path ??= `${kind}/app.json`;
    }
    if (extname(path)==='.json') return readJson<T>(path);
    const root=parse(await readFile(path,'utf8')) as Json;
    const section = kind === 'apple' ? 'appStore' : kind;
    if (!root || typeof root!=='object' || Array.isArray(root) || !root[section] || typeof root[section]!=='object' || Array.isArray(root[section]))
        throw new Error(`Missing ${kind} configuration in ${path}`);
    if (kind === 'firebase') {
        const {projectId, appId} = root.firebase;
        if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]*[a-z0-9]$/.test(projectId))
            throw new Error(`Invalid firebase.projectId in ${path}`);
        if (typeof appId !== 'string' || !appId)
            throw new Error(`Missing firebase.appId in ${path}`);
        return {projectId, appId} as T;
    }
    const store=root[kind==='apple'?'appStore':'playStore'];
    if (!store || typeof store!=='object') throw new Error(`Missing store identity in ${path}`);
    // Catalogue identity wins; release settings cannot override the shared identity.
    const identity=kind==='apple' ? {name:store.name,bundleId:store.bundle,appStoreConnectAppId:store.appId} : {package:store.package};
    for (const value of Object.values(identity)) if (typeof value!=='string' || !value) throw new Error(`Invalid ${kind} identity in ${path}`);
    return (kind === 'apple' ? identity : {...root.play,...identity}) as T;
}
