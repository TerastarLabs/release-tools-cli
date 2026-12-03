import {createPrivateKey, sign} from 'node:crypto';
import {type Env, type Json, required, sleep} from './core';
export interface Api {
    request(method: string, path: string, body?: Json): Promise<any>;
    all(path: string): Promise<any[]>;
}
export class HttpError extends Error {constructor(public status: number, message: string) {super(message);}}
export function appleToken(env: Env, now = Math.floor(Date.now()/1000)): string {
    const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const message = enc({alg:'ES256',kid:required(env,'ASC_KEY_ID'),typ:'JWT'}) + '.' +
        enc({iss:required(env,'ASC_ISSUER_ID'),iat:now,exp:now+600,aud:'appstoreconnect-v1'});
    const key = createPrivateKey(required(env,'ASC_PRIVATE_KEY'));
    const signature = sign('sha256', Buffer.from(message), {key, dsaEncoding:'ieee-p1363'});
    return message + '.' + signature.toString('base64url');
}
export class RestApi implements Api {
    constructor(readonly base: string, readonly token: () => string, readonly fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
        readonly pause: (ms: number) => Promise<unknown> = sleep) {}
    async request(method: string, path: string, body?: Json): Promise<any> {
        const url = new URL(path, this.base).toString();
        if (!url.startsWith(this.base)) throw new Error('Unexpected API origin');
        for (let attempt=0; attempt<5; attempt++) {
            const response = await this.fetcher(url, {method, signal:AbortSignal.timeout(60_000),
                headers:{Authorization:'Bearer '+this.token(),'Content-Type':'application/json',Accept:'application/json','User-Agent':'TerastarLabs/release-tools'},
                body:body === undefined ? undefined : JSON.stringify(body)});
            if (!response.ok) {
                if (method === 'GET' && [429,500,502,503,504].includes(response.status) && attempt<4) {
                    await this.pause(Math.min(30,2**attempt)*1000); continue;
                }
                let message = `${method} ${new URL(url).pathname}: HTTP ${response.status}`;
                if (new URL(url).hostname === 'api.appstoreconnect.apple.com') {
                    const payload = await response.json().catch(() => null);
                    if (Array.isArray(payload?.errors)) {
                        for (const error of payload.errors) {
                            const fields = [error?.code, error?.title, error?.detail, error?.source?.pointer, error?.source?.parameter];
                            const diagnostic = fields.filter(field => typeof field === 'string' && field).join(' — ');
                            if (diagnostic) message += '\n' + diagnostic;
                        }
                    }
                }
                throw new HttpError(response.status, message);
            }
            const raw = await response.text(); return raw ? JSON.parse(raw) : {};
        }
        throw new Error('Request retries exhausted');
    }
    async all(path: string): Promise<any[]> {
        const result: any[] = [], seen = new Set<string>();
        while (path) {
            if (seen.has(path)) throw new Error('Pagination cycle'); seen.add(path);
            const page = await this.request('GET',path); result.push(...page.data); path=page.links?.next ?? '';
        }
        return result;
    }
}
export function github(env: Env): Api {return new RestApi('https://api.github.com/',()=>required(env,'GH_TOKEN'));}
export function apple(env: Env): Api {return new RestApi('https://api.appstoreconnect.apple.com/v1/',()=>appleToken(env));}
