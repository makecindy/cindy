import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { resolveAutoReviewDecision, withAutoReviewContext, type AutoReviewDelegate, type AutoReviewRequest } from './auto-review-decision.js';

for (const engine of ['claude-code', 'codex', 'pi']) {
 const source = readFileSync(new URL(`../${engine}/index.ts`, import.meta.url), 'utf8');
 const start = source.indexOf('    const reviewAutoAction =');
 const closure = source.slice(start, source.indexOf('\n    };', start) + 7);
 const script = ts.transpileModule(`
 let currentAutoReviewIntent = 'Run tests';
 let currentAutoReviewAuthority = undefined;
 let autoReviewDirectoryGeneration = 0;
 let persistencePending = false;
 const directoryPermissionsPendingPersistence = () => persistencePending;
 ${closure}
 return {review:(purpose,subagent)=>${JSON.stringify(engine)}==='claude-code'?reviewAutoAction({kind:'exec',command:'npm test'},['/work'],['/work'],'linux',false,false,purpose??{}):reviewAutoAction({kind:'exec',command:'npm test'},false,false,subagent),
 run:(action={kind:'exec',command:'npm test'})=>${JSON.stringify(engine)}==='claude-code'
   ?reviewAutoAction(action,['/work'],['/work'],'linux'):reviewAutoAction(action),
 invalidate:(kind)=>{if(kind==='intent') currentAutoReviewIntent='Do not publish';
 if(kind==='cache') autoReviewDecisionCache.clear();
 if(kind==='directory') autoReviewDirectoryGeneration++;
 if(kind==='persistence') persistencePending=true;}};
 `, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 describe(`${engine} final Auto runtime fence`,()=>{
  it('looks up the current inherited authorization before using a cached verdict', async () => {
   let revoked = false;
   const reviewer = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'allow' as const }));
   const prepareRequest = vi.fn(async (request: AutoReviewRequest) => ({ ...request,
    ...(revoked ? { userIntent: '' } : {}), orcaLeadAuthorization: { revision: revoked ? 'guest' : 'initial', revoked },
   }));
   const delegate: AutoReviewDelegate = Object.assign(reviewer, { prepareRequest });
   const deps = { withAutoReviewContext, resolveAutoReviewDecision, opts: { sessionId: 's', workingDir: '/work' },
    mutableProviderId: undefined, mutableModel: 'm', mutableCatalogModel: 'm', autoReviewDecisionCache: new Map(),
    autoReviewActionContext: { precedingBlockedActions: [], settle: vi.fn((_request, decision) => decision) }, autoReviewAgentText: { snapshot: () => undefined },
    runtimeWorkspaceRoots: () => ['/work'], runtimeWritableRoots: () => ['/work'], sessionReviewPlatform: 'linux',
    mutableExtraDirs: [], mutableWritableDirs: [] };
   const runtime = new Function(...Object.keys(deps), script).call({ deps: { reviewAutoPermissionAction: delegate } }, ...Object.values(deps));
   expect((await runtime.run()).verdict).toBe('allow');
   expect((await runtime.run()).verdict).toBe('allow');
   revoked = true;
   expect((await runtime.run()).verdict).toBe('ask');
   expect((await runtime.run({ kind: 'file-write', path: '/work/report.txt' })).verdict).toBe('ask');
   expect((await runtime.run({ kind: 'read', path: '/work/report.txt' })).verdict).toBe('allow');
   expect(reviewer).toHaveBeenCalledTimes(1);
   expect(prepareRequest).toHaveBeenCalledTimes(10);
  });
  it('keeps the main agent\'s explanation away from a subagent call',async()=>{
   const snapshot=vi.fn(()=>undefined);
   const delegate:AutoReviewDelegate=async()=>({verdict:'allow'});
   const deps={withAutoReviewContext,opts:{sessionId:'s',workingDir:'/work'},mutableProviderId:undefined,mutableModel:'m',mutableCatalogModel:'m',
    autoReviewActionContext:{precedingBlockedActions:[],settle:vi.fn((_request,decision)=>decision)},autoReviewAgentText:{snapshot},autoReviewDecisionCache:new Map(),
    resolveAutoReviewDecision:vi.fn(async()=>({verdict:'allow'})),runtimeWorkspaceRoots:()=>['/work'],runtimeWritableRoots:()=>['/work'],
    sessionReviewPlatform:'linux',mutableExtraDirs:[],mutableWritableDirs:[]};
   const runtime=new Function(...Object.keys(deps),script).call({deps:{reviewAutoPermissionAction:delegate}},...Object.values(deps));
   await runtime.review(engine==='claude-code'?{toolDescription:'Run tests',mainScope:false}:undefined,true);
   expect(snapshot).toHaveBeenLastCalledWith(engine==='claude-code'?'Run tests':undefined,false);
   await runtime.review(undefined,false);
   expect(snapshot).toHaveBeenLastCalledWith(undefined,true);
  });
  it.each(['unchanged','intent','cache','directory',...(engine==='pi'?['persistence']:[])])('checks %s after the last Host await',async kind=>{
   let calls=0, release!:()=>void, entered!:()=>void;
   const waiting=new Promise<void>(resolve=>{entered=resolve;});
   const barrier=new Promise<void>(resolve=>{release=resolve;});
   const delegate:AutoReviewDelegate=async()=>({verdict:'allow'});
   delegate.prepareRequest=async request=>{if(++calls===2){entered();await barrier;}return request;};
   const settle=vi.fn((_request,decision)=>decision);
   const deps={withAutoReviewContext,opts:{sessionId:'s',workingDir:'/work'},mutableProviderId:undefined,mutableModel:'m',mutableCatalogModel:'m',
    autoReviewActionContext:{precedingBlockedActions:[],settle},autoReviewAgentText:{snapshot:()=>undefined},autoReviewDecisionCache:new Map(),
    resolveAutoReviewDecision:vi.fn(async()=>({verdict:'allow'})),runtimeWorkspaceRoots:()=>['/work'],runtimeWritableRoots:()=>['/work'],
    sessionReviewPlatform:'linux',mutableExtraDirs:[],mutableWritableDirs:[]};
   const runtime=new Function(...Object.keys(deps),script).call({deps:{reviewAutoPermissionAction:delegate}},...Object.values(deps));
   const result=runtime.run();await waiting;
   expect(settle).not.toHaveBeenCalled();runtime.invalidate(kind);release();
   expect((await result).verdict).toBe(kind==='unchanged'?'allow':'block');
   expect(settle).toHaveBeenCalledTimes(kind==='unchanged'?1:0);
  });
 });
}
