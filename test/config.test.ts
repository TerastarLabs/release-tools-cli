import {test,expect} from 'bun:test';
import {join} from 'node:path';
import {appConfig} from '../src/config';
import {withPrivateDir} from '../src/core';

test('one YAML catalogue supplies Apple and Play identities and release settings',async()=>{
    await withPrivateDir(async directory=>{
        const path=join(directory,'app.yaml');
        await Bun.write(path,Bun.YAML.stringify({repository:'org/game',appStore:{name:'Game',bundle:'net.example.game',appId:'123'},playStore:{package:'net.example.game'},testflight:{sync:{feedback:true,crashes:true}},apple:{teamId:'TEAM',scheme:'Game',bundleId:'override-is-ignored'},play:{tracks:{Alpha:'alpha',Beta:'closed-beta'}}}));
        expect(await appConfig('apple',path)).toMatchObject({repository:'org/game',name:'Game',bundleId:'net.example.game',appStoreConnectAppId:'123',teamId:'TEAM',scheme:'Game'});
        expect(await appConfig('play',path)).toMatchObject({repository:'org/game',package:'net.example.game',tracks:{Beta:'closed-beta'}});
    });
});
test('explicit app.yml and legacy JSON configurations are supported',async()=>{
    await withPrivateDir(async directory=>{
        const path=join(directory,'app.yml');await Bun.write(path,'repository: org/game\nplayStore:\n  package: net.example.game\nplay:\n  tracks: {Alpha: alpha, Beta: closed-beta}\n');
        expect(await appConfig('play',path)).toMatchObject({package:'net.example.game'});
        const legacy=join(directory,'app.json');await Bun.write(legacy,'{"bundleId":"net.example.legacy"}');expect(await appConfig('apple',legacy)).toEqual({bundleId:'net.example.legacy'});
    });
});
test('missing release section and invalid catalogue identity fail before store access',async()=>{
    await withPrivateDir(async directory=>{
        const path=join(directory,'app.yaml');await Bun.write(path,'appStore: {}\n');await expect(appConfig('apple',path)).rejects.toThrow('Missing apple');
        await Bun.write(path,'repository: org/game\nappStore: {name: Game, bundle: net.example.game, appId: 123}\napple: {}\n');await expect(appConfig('apple',path)).rejects.toThrow('Invalid apple identity');
    });
});

test('Firebase identity comes from the manifest and requires both fields', async () => {
    await withPrivateDir(async directory => {
        const path = join(directory, 'app.yml');
        const firebase = {projectId: 'example-project', appId: '1:123:android:abc'};
        await Bun.write(path, Bun.YAML.stringify({firebase}));
        expect(await appConfig('firebase', path)).toEqual(firebase);
        for (const field of ['projectId', 'appId'] as const) {
            await Bun.write(path, Bun.YAML.stringify({firebase: {...firebase, [field]: ''}}));
            await expect(appConfig('firebase', path)).rejects.toThrow('firebase.' + field);
        }
    });
});
