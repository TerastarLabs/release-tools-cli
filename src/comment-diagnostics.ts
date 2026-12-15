import {setTimeout as delay} from 'node:timers/promises';
import {type Json} from './core';
import {HttpError, RestApi} from './http';

// Never interpolate an exception, response body, arbitrary header or URL into CI logs.
export class CommentError extends Error {}

function operation(method:string, path:string):string {
    if (path==='user') return 'GET authenticated user';
    if (path.includes('/deployments/')) return 'GET deployment';
    if (path.includes('/commits/')) return 'GET pull requests for commit';
    if (path.includes('/pulls/')) return 'GET pull request';
    if (path.includes('/issues/comments/')) return method+' existing comment';
    return method==='POST' ? 'POST new PR comment' : 'GET PR comments';
}

function reason(error:unknown, headers:Headers|undefined, deadline:AbortSignal):string {
    if (deadline.aborted) return '12s deadline exceeded';
    if (error instanceof SyntaxError) return 'invalid GitHub JSON';
    if (!(error instanceof HttpError)) return 'GitHub network or transport failure';
    const status=error.status;
    const request=headers?.get('x-github-request-id') ?? '';
    const id=/^[0-9a-f]{1,16}(:[0-9a-f]{1,16}){3,6}$/i.test(request) ? ' (GitHub request '+request+')' : '';
    let hint='';
    if (status===429 || (status===403 && (headers?.get('x-ratelimit-remaining')==='0' || headers?.has('retry-after'))))
        hint=' — rate limited';
    else if (status===401) hint=' — check token validity';
    else if (status===403) hint=' — check token permissions and organization policy';
    else if (status===404) hint=' — check resource and repository access';
    else if (status===422) hint=' — validation failed or request flagged as spam';
    const accepted=headers?.get('x-accepted-github-permissions') ?? '';
    const permissions=accepted.match(/\b(?:pull_requests|issues|deployments|contents)=(?:read|write)\b/g);
    if (permissions?.length) hint+=' (accepted: '+[...new Set(permissions)].join(', ')+')';
    return 'HTTP '+status+id+hint;
}

// Scope diagnostics to the comment client. Apple, Play and Firebase keep their own errors.
export function commentClient(token:string):RestApi {
    const deadline=AbortSignal.timeout(12_000);
    let headers:Headers|undefined;
    class CommentClient extends RestApi {
        override async request(method:string,path:string,body?:Json):Promise<any> {
            headers=undefined;
            try {return await super.request(method,path,body);}
            catch (error) {
                throw new CommentError(operation(method,path)+' failed — '+reason(error,headers,deadline));
            }
        }
    }
    return new CommentClient('https://api.github.com/',()=>token,async (url,init)=>{
        const response=await fetch(url,{...init,signal:deadline});
        headers=response.headers;
        return response;
    },ms=>delay(ms,undefined,{signal:deadline}));
}
