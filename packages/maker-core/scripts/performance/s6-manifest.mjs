/** S6 read-only readiness manifest. Never dispatches collectors or SSH. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const raw = path.resolve(repo,'../../outputs/cindy-performance-benchmark');
const ssh = path.resolve(repo,'../../outputs/cindy-otel');
const relative = file => path.relative(repo,file).replaceAll('\\','/');
const digest = async file => { const h=createHash('sha256'); for await(const b of createReadStream(file))h.update(b); return h.digest('hex'); };
const json = async file => JSON.parse(await readFile(file,'utf8'));
async function build() {
 const files=[],samples=[],issues=[];
 async function bind(file,kind) { const p=await realpath(file); const info=await stat(p); files.push({path:relative(p),kind,bytes:info.size,sha256:await digest(p)}); }
 async function walk(dir) { for(const item of await readdir(dir,{withFileTypes:true})) {
  if(item.isSymbolicLink()) throw new Error('Evidence symlink rejected');
  const p=path.join(dir,item.name);
  if(item.isDirectory())await walk(p);
  else if(/\.(jsonl|json|sqlite|mjs|ts|txt)$/.test(item.name)&&!/(auth|credentials)\.json$/i.test(item.name))await bind(p,'historical-synthetic-evidence');
 } }
 const scripts='packages/maker-core/scripts/performance/';
 for(const f of ['s6-manifest.mjs','s6-claude-method-smoke.mjs','i3-ssh-recovery.mjs','fork-clone-pi.ts','fork-clone-codex.mjs','fork-clone-claude.ts'])await bind(path.join(repo,scripts,f),'current-source');
 for(const f of ['packages/maker-core/src/agents/pi/index.ts','packages/maker-core/src/agents/codex/index.ts','packages/maker-core/src/agents/claude-code/index.ts','packages/maker-core/src/agents/claude-code/profile-session-store.ts','packages/maker-core/src/agents/claude-code/fork-jsonl-repair.ts','packages/maker-core/src/agents/claude-code/transcript-relocation.ts','packages/maker-remote-ssh/src/RemoteHost.ts','packages/maker-pi-manager/src/client.ts','packages/maker-pi-manager/src/server.ts','packages/maker-pi-manager/src/session-registry.ts','packages/maker-pi-manager/dist/pi-manager.mjs','apps/desktop/scripts/performance-benchmark/fork-clone-desktop.ts','apps/desktop/src/main/maker-orchestration/fork.ts'])await bind(path.join(repo,f),'current-source-not-historical-build-claim');
 async function add(name,boundary,classification) {
  const dir=path.join(raw,name); await walk(dir);
  const reportFiles=files.filter(f=>f.path.startsWith(relative(dir)+'/')&&f.path.endsWith('/report.json'));
  const receipts=[];
  for(const file of reportFiles) {
   const r=await json(path.resolve(repo,file.path));
   receipts.push({path:file.path,sha256:file.sha256,kind:r.kind??classification,passed:r.passed??null,error:r.error??null,
    identity:r.identity??{sourceSdkSessionId:r.sourceFile?path.basename(r.sourceFile):null,childSdkSessionId:r.childId??(r.childFile?path.basename(r.childFile):null),appTaskId:null,traceId:null},
    sourceRows:r.sourceRows??null,childRows:r.childRows??r.childUserRows??null,
    sourcePreserved:r.sourceUnchanged??r.sourceHistoryUnchanged??null,
    rpc:r.rpc??null,processes:r.processes??null,
    historyValidation:r.childHistoryValid??r.childSessionIdsValid??null});
  }
  samples.push({name,boundary,classification,denominator:{reports:receipts.length,measured:receipts.filter(r=>r.kind==='measured').length,explicitPassed:receipts.filter(r=>r.passed===true).length,explicitFailed:receipts.filter(r=>r.passed===false).length,unclassified:receipts.filter(r=>r.passed===null).length},receipts});
 }
 for(const family of ['claude','desktop','pi-clone','pi-rewind','codex-clone'])for(const n of [100,1000,5000])
  await add(`f3-${family}-${n}x512-formal-20261123`,family==='claude'?'native SDK + profile store; not full method':family==='desktop'?'inline SQLite transaction; no full IPC/UI/DbClient boundary':'production forkSdkSession; no model first turn','historical-formal');
 await add('f3-codex-native-tail-smoke-20261123-c','explicit lastTurnId, completed synthetic turns, native tail-drop=1','functional');
 await add('f3-codex-timestamp-tail-smoke-20261123-c','expected source-prepare rejection: completed fixture turns lack startedAt','retained-failure');
 await add('s6-claude-method-functional-20261123-a','production selected-profile method + relocation; clean history only','functional');
 const claude=await json(path.join(raw,'s6-claude-method-functional-20261123-a/report.json'));
 assert(claude.passed&&claude.childUserRows===10&&claude.sourceUnchanged&&claude.targetReadable&&claude.authReads===0&&claude.processRegistrations===0);
 assert.equal(await digest(claude.sourceFile),claude.sourceJsonlSha256); assert.equal(await digest(claude.targetFile),claude.childJsonlSha256);
 const rows=async file=>(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse).filter(r=>r.type==='user');
 const source=await rows(claude.sourceFile),child=await rows(claude.targetFile); const map=new Map(claude.uuidMap);
 assert.equal(source.length,10);assert.equal(child.length,10);
 source.forEach((s,i)=>{assert.equal(child[i].uuid,map.get(s.uuid));assert.deepEqual(child[i].message,s.message);assert.equal(child[i].parentUuid,i?child[i-1].uuid:null);});
 for(const f of ['i3-ssh-fault-injection-20261123.json','i3-ssh-fault-injection-20261123.mjs','i3-manager-client-20261123.mjs','ssh-pi-restart-20261117.json','s6-i3-no-overwrite-verification-20261123.json'])await bind(path.join(ssh,f),'ssh-original-or-local-preflight');
 await walk(path.join(ssh,'s6-i3-safe-preflight-20261123-a'));
 const recovery=await json(path.join(ssh,'i3-ssh-fault-injection-20261123.json'));
 const phase=name=>{const p=recovery.phases.find(p=>p.name===name);assert(p,`Missing SSH phase ${name}`);return p;};
 assert(recovery.passed);assert.equal(phase('session_created').piPid,phase('reattached_state').piPid);
 const reconciliation=phase('request_reconciliation');assert.deepEqual(reconciliation.executedIds,['inflight-1','after-reconnect-2']);assert.equal(new Set(reconciliation.executedIds).size,2);assert.equal(reconciliation.postReconnectCounter,2);assert.equal(reconciliation.firstResponseReceived,false);assert.equal(phase('session_cleanup').remainingSessions,0);
 const noOverwrite=await json(path.join(ssh,'s6-i3-no-overwrite-verification-20261123.json'));assert(noOverwrite.passed);assert.deepEqual(noOverwrite.before,noOverwrite.after);
 return {schema:'cindy-s6-readiness-v1',createdAt:new Date().toISOString(),mode:'read-only-dry-run',dispatch:{collectors:0,ssh:0,modelCalls:0},files,samples,issues,
 accuracy:{claudeProductionMethod:{passed:true,userRows:10,uuidMap:true,parentChain:true,messageEquality:true,sourceHash:true,targetHash:true},i3:{passed:true,sameNativePid:phase('session_created').piPid,remoteDirectory:recovery.remoteDirectory,controlSessionId:'i3-isolated (historical source only)',appTaskId:null,traceId:null,requestDenominator:2,executedExactlyOnce:2,oldClientResult:'unknown-after-response-loss',knownPostReconnectResponse:1,modelTurns:0,originalRemoteLedgerArchived:false,elapsedIncludesDeliberate2750msWait:true},safeOutput:{passed:true,newDirectoryPreflight:true,reuseRejected:'EEXIST',priorBytesUnchanged:true,newSshRuns:0}},
 planned:[{scenario:'full Desktop fork',status:'pending-central-validation',identityRequired:['Cindy task ID','native source/child ID','IPC request','transaction outcome','UI receipt']},{scenario:'first model turn after fork per engine',status:'pending-central-validation',model:'fixed local fake gateway',failureDenominator:'every attempted fork + first turn, including timeout/rejection'},{scenario:'SSH rerun',status:'ready-local-preflight-only',command:['node',scripts+'i3-ssh-recovery.mjs','--run','--out','NEW_ABSOLUTE_DIRECTORY','--host','AUTHORIZED_ALIAS'],failureDenominator:'each injected disconnect; lost response stays unknown'},{scenario:'Device Link / second device',status:'external-blocker',reason:'no authorized isolated second-device fixture/identity receipt'}],
 gaps:['No joined Cindy task/trace identity in existing native-only originals','No full Electron Renderer/IPC/DbClient fork receipt','No post-fork model first turn','Claude compact-metadata repair/retry not exercised','Codex timestamp fixture missing startedAt; explicit anchor separately succeeds; rollback not exercised','SSH fake protocol recovery is not business model/tool completion or cost reconciliation','Historical fingerprint fields are originals; current source hashes do not retroactively attest historical binaries','Desktop inline SQLite probe is not default file Worker']};
}
const [mode,file]=process.argv.slice(2);assert(['--dry-run','--verify'].includes(mode)&&file,'Expected --dry-run NEW.json | --verify EXISTING.json');
if(mode==='--verify') {const m=await json(path.resolve(file));for(const f of m.files){assert.equal(await digest(path.resolve(repo,f.path)),f.sha256,f.path);}console.log(JSON.stringify({passed:true,files:m.files.length,samples:m.samples.length,dispatch:m.dispatch}));}
else {const m=await build();await writeFile(path.resolve(file),JSON.stringify(m,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({path:path.resolve(file),sha256:await digest(path.resolve(file)),files:m.files.length,samples:m.samples.length,issues:m.issues.length,accuracy:m.accuracy}));}
