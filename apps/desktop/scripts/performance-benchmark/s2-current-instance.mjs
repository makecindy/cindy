import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {identifyDesktopProcesses,scanProcessTable} from '../../../../scripts/desktop-whoami.mjs';
import {defaultIsolatedUserDataDir} from '../../../../scripts/restart-desktop-remote.mjs';
import {blockers} from './s1-s2-preflight-review.mjs';

const root=fileURLToPath(new URL('../../../../',import.meta.url));
const [name,...rest]=process.argv.slice(2);
assert(rest.length===0 && /^s2-current-[a-z0-9-]+\.json$/.test(name));
const scan=scanProcessTable();
const visible=scan.error?[]:identifyDesktopProcesses(scan.processes,[{rootDir:root,branch:null}]);
const isolatedCandidates=visible.filter(i=>i.ready && i.userDataDir && /-dev2-[a-z0-9_-]+$/i.test(i.userDataDir));
const fixtureCount=visible.filter(i=>{
  const cmd=scan.processes.find(p=>p.pid===i.pid)?.command??'';
  return /ui-page|companion-performance|resource-stability/i.test(cmd)
    && /stability|fixture|soak|ui-page/i.test(i.userDataDir??'');
}).length;
const knownProfile=defaultIsolatedUserDataDir('otel-companion','cn');
const historicalNamedMatches=visible.filter(i=>i.userDataDir &&
  path.resolve(i.userDataDir).toLowerCase()===path.resolve(knownProfile).toLowerCase()).length;
const result={
  capturedAt:new Date().toISOString(),revision:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),
  scriptSha256:createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex'),
  scope:'process metadata for this checkout only; no profile content, credentials, CDP or provider call',
  processScanOk:!scan.error,checkoutElectronCandidates:scan.error?null:visible.length,fixtureProcesses:scan.error?null:fixtureCount,
  readyNamedIsolationCandidates:scan.error?null:isolatedCandidates.length,
  historicalNamedProfileProcessCount:scan.error?null:historicalNamedMatches,
  reason:scan.error?'process-scan-unavailable':isolatedCandidates.length?'candidate-requires-owned-fresh-launch-receipt':'no-ready-named-checkout-instance',
  authenticated:null,usableRoute:{'claude-code':null,codex:null,pi:null},attempts:[],
};
for(const engine of Object.keys(result.usableRoute))for(const intended of ['success','failure','cancel']){
  result.attempts.push({engine,intended,dispatch:'not-started',observedTerminal:null,
    prerequisites:blockers({ownedFreshProfile:scan.error||isolatedCandidates.length?null:false,login:null,route:null},intended)});
}
await writeFile(path.resolve(root,'../../outputs/cindy-performance-benchmark',name),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(result.capturedAt,result.reason,result.readyNamedIsolationCandidates);
