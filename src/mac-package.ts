import {mkdir, readdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {checkArtifact, type Env, privateFile, required, type Runner, withPrivateDir} from './core';
import {guard} from './deployment';
import {type Api} from './http';

// Never install the package or execute its scripts. Only the outer application
// is the release target, even when it embeds helper apps and frameworks.
export async function withPackageApp<T>(file: string, exec: Runner, inspect: (app: string)=>Promise<T>): Promise<T> {
    const pkg = resolve(file);
    await checkArtifact(pkg, '.pkg');
    await exec(['pkgutil','--check-signature',pkg],{capture:true});
    return withPrivateDir(async directory=>{
        const root = join(directory,'expanded');
        await exec(['pkgutil','--expand-full',pkg,root],{capture:true});
        const components = (await readdir(root,{withFileTypes:true}))
            .filter(entry=>entry.isDirectory() && entry.name.endsWith('.pkg'));
        const apps: string[] = [];
        for (const component of [root,...components.map(entry=>join(root,entry.name))]) {
            const payload = join(component,'Payload');
            const entries = await readdir(component,{withFileTypes:true});
            if (!entries.some(entry=>entry.name==='Payload' && entry.isDirectory())) continue;
            for (const entry of await readdir(payload,{withFileTypes:true})) {
                if (entry.isDirectory() && entry.name.endsWith('.app')) apps.push(join(payload,entry.name));
            }
        }
        if (apps.length!==1) throw new Error('Expected one top-level app in package payload');
        await exec(['codesign','--verify','--deep','--strict',apps[0]]);
        return inspect(apps[0]);
    });
}

export async function uploadPackage(pkg: string, appId: string, env: Env, gh: Api, exec: Runner): Promise<void> {
    const id = required(env,'ASC_KEY_ID');
    if (!/^[a-zA-Z0-9]+$/.test(id)) throw new Error('Invalid ASC_KEY_ID');
    const issuer = required(env,'ASC_ISSUER_ID');
    await withPrivateDir(async cwd=>{
        const keys = join(cwd,'private_keys');
        await mkdir(keys,{mode:0o700});
        await privateFile(join(keys,`AuthKey_${id}.p8`),required(env,'ASC_PRIVATE_KEY'));
        const options = {cwd,env:{PATH:env.PATH,HOME:env.HOME,TMPDIR:env.TMPDIR,DEVELOPER_DIR:env.DEVELOPER_DIR}};
        // A Mac build can use a shared app record that altool cannot discover by bundle ID alone.
        const args = ['--type','macos','--file',resolve(pkg),'--apple-id',appId,'--apiKey',id,'--apiIssuer',issuer];
        await exec(['xcrun','altool','--validate-app',...args],options);
        await guard(gh,env);
        await exec(['xcrun','altool','--upload-app',...args],options);
    });
}
