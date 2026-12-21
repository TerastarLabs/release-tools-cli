import {type Json,type Env} from '../src/core';
import {type Api} from '../src/http';
import {type AppleConfig} from '../src/apple';
export const sha='a'.repeat(40);
export const env:Env={CI_REPO:'org/pilot',CI_PIPELINE_EVENT:'push',CI_COMMIT_SHA:sha,CI_COMMIT_BRANCH:'main',
    CHANNEL:'Beta',SOURCE_SHA:sha,PR_NUMBER:'',APPLE_TEAM_ID:'TEAM',BUILD_NUMBER:'1',CI_PIPELINE_NUMBER:'1'};
export const release={platform:'iOS',buildNumber:'1',marketingVersion:'1.0.1'} as const;
export const config:AppleConfig={name:'Pilot',bundleId:'net.example.pilot',appStoreConnectAppId:'123'};
export const pull=()=>({number:7,labels:[{name:'alpha'}],draft:false,head:{sha,ref:'feature',repo:{full_name:'org/pilot'}}});
export class Github implements Api {
    constructor(public prs:Json[]=[],public head=sha){}
    async request(method:string,path:string,body?:Json):Promise<any> {
        if (path.includes('pulls?state=open')) return this.prs;
        if (path.endsWith('git/ref/heads/main')) return {object:{sha:this.head}};
        if (path.endsWith('/pulls')) return [];
        if (/pulls\/\d+$/.test(path)) return {title:'Try Pilot',body:'## What to test\nTry the button.'};
        throw new Error(path);
    }
    async all():Promise<any[]> {return [];}
}
export class Apple implements Api {
    writes:{method:string;path:string;body?:Json}[]=[];
    buildQueries:string[]=[];
    assigned=false; externalAssigned=false; ready=true; automatic=false; internal=true; app='123'; processing='VALID';
    async all(path:string):Promise<any[]> {
        if (path.startsWith('apps?')) return [{id:this.app,attributes:{bundleId:config.bundleId}}];
        if (path.endsWith('/betaGroups')) return [{id:'g',attributes:{name:'Beta',isInternalGroup:this.internal,hasAccessToAllBuilds:this.automatic}},
            {id:'external',attributes:{name:'Testers',isInternalGroup:false}}];
        if (path.startsWith('builds?')) {
            this.buildQueries.push(path);
            return [{id:'b',attributes:{processingState:this.processing}}];
        }
        if (path.endsWith('/betaBuildLocalizations')) return [];
        if (path.endsWith('/builds')) return (path.includes('/external/')?this.externalAssigned:this.assigned) ? [{id:'b'}] : [];
        throw new Error(path);
    }
    async request(method:string,path:string,body?:Json):Promise<any> {
        if (path.endsWith('/buildBetaDetail')) return {data:{attributes:{internalBuildState:this.ready?'READY_FOR_BETA_TESTING':'MISSING_EXPORT_COMPLIANCE'}}};
        this.writes.push({method,path,body});
        if (path.endsWith('/relationships/builds')) {
            if (path.includes('/external/')) this.externalAssigned=true;else this.assigned=true;
        }
        return {};
    }
}
export const noPause=async()=>{};
