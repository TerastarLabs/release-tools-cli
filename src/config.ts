import {readFile} from 'node:fs/promises';
import {extname} from 'node:path';
import {type Json,readJson} from './core';

export async function appConfig<T>(kind:'apple'|'play',path?:string):Promise<T> {
    if (!path) {
        for (const candidate of ['app.yaml','app.yml']) {
            if (await Bun.file(candidate).exists()) {path=candidate;break;}
        }
        path ??= `${kind}/app.json`;
    }
    if (extname(path)==='.json') return readJson<T>(path);
    const root=Bun.YAML.parse(await readFile(path,'utf8')) as Json;
    if (!root || typeof root!=='object' || Array.isArray(root) || !root[kind] || typeof root[kind]!=='object' || Array.isArray(root[kind]))
        throw new Error(`Missing ${kind} configuration in ${path}`);
    const store=root[kind==='apple'?'appStore':'playStore'];
    if (!root.repository || !store || typeof store!=='object') throw new Error(`Missing repository or store identity in ${path}`);
    // Catalogue identity wins; release settings cannot override the shared identity.
    const identity=kind==='apple' ? {name:store.name,bundleId:store.bundle,appStoreConnectAppId:store.appId} : {package:store.package};
    for (const value of Object.values(identity)) if (typeof value!=='string' || !value) throw new Error(`Invalid ${kind} identity in ${path}`);
    return {...root[kind],repository:root.repository,...identity} as T;
}
