import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {verify} from './verify-s1-owned-lazy.mjs';

const engines=['claude-code','codex','pi'];
const terminals=['success','failure','cancel'];
const nonnegative=value=>Number.isFinite(value)&&value>=0;

// Offline readiness only: even a complete preflight is not a dispatch receipt.
export function blockers(facts,intended){
  assert(terminals.includes(intended));
  const needed=['ownedFreshProfile','boundMainWindow','ownedRecording','login','route',
    'ownedSession','engineConfirmed','cleanupAvailable'];
  if(intended==='failure') needed.push('isolatedFailureControl');
  if(intended==='cancel') needed.push('stopOwnedSessionAfterDispatch');
  return needed.filter(key=>facts[key]!==true).map(key=>({
    key,state:facts[key]===false?'unmet':'unknown',
  }));
}

function checkForeground(report,visible){
  assert.equal(report.passed,true);
  assert.equal(report.mode,visible?'foreground':'hidden');
  assert.deepEqual(report.receipts.map(x=>x.engine).sort(),[...engines].sort());
  assert.equal(new Set(report.receipts.map(x=>x.observationKey)).size,3);
  for(const x of report.receipts){
    assert.match(x.observationKey,/^[a-f0-9]{32}$/);
    assert(x.submitted&&!x.ambiguous&&nonnegative(x.submitToMarkerDomMs));
    if(visible){
      for(const w of [x.nativeBefore,x.nativeAfter]) assert(w.visible&&w.focused&&!w.minimized);
      assert(x.focusAtDom&&x.visibleAtDom&&x.inViewport&&x.visibilityChanges===0);
      assert(nonnegative(x.foregroundSampledPresentationMs));
      assert.equal(x.foregroundSampledPresentationMs,x.submitToMarkerPresentationMs);
    }else{
      assert(!x.nativeBefore.visible&&!x.nativeAfter.visible);
      assert.equal(x.foregroundSampledPresentationMs,null);
    }
  }
}

async function main(name){
  assert(/^s1-s2-preflight-review-[a-z0-9-]+\.json$/.test(name));
  const root=fileURLToPath(new URL('../../../../',import.meta.url));
  const evidence=path.resolve(root,'../../outputs/cindy-performance-benchmark');
  const hashes={};
  async function bytes(file){
    const b=await readFile(path.join(evidence,file));
    hashes[file]=createHash('sha256').update(b).digest('hex');
    return b;
  }
  const json=async file=>JSON.parse(await bytes(file));
  const s1='s1-lazy-owned-02/';
  const joined=verify(await json(s1+'report.json'),await json(s1+'lazy-receipt.json'),
    await bytes(s1+'lazy-trace.json'),await bytes(s1+'lazy-otel.json'));
  const env=await json('s1-s2-readonly-environment-01.json');
  const matrix=await json('s1-s2-driver-smoke-02/report.json');
  assert.equal(env.processScanOk,true);
  assert.equal(env.checkoutInstances,0);
  assert.equal(env.login,null);
  assert.equal(matrix.authenticated,null);
  assert.deepEqual(matrix.liveCounts,{planned:9,notStarted:9,dispatchUnknown:0,dispatched:0,
    success:0,failure:0,cancel:0,unknownTerminal:0,missingFinalDom:0});
  const slots=[];
  for(const engine of engines){
    assert.equal(matrix.route[engine],null);
    assert.equal(env.routes[engine==='claude-code'?'claude':engine],null);
    for(const intended of terminals){
      const matches=matrix.live.filter(r=>r.engine===engine&&r.intended===intended);
      assert.equal(matches.length,1);
      const row=matches[0];
      assert.equal(row.dispatch,'not-started');
      assert.equal(row.terminal,null);
      assert.equal(row.receipt,null);
      slots.push({engine,intended,blockers:blockers({login:env.login,route:matrix.route[engine]},intended),
        dispatch:'not-started',observedTerminal:null,foregroundPresentationMs:null});
    }
  }
  assert.equal(matrix.live.length,slots.length);
  checkForeground(await json('s2-native-foreground-smoke-01.json'),true);
  checkForeground(await json('b1-b3-g2-native-hidden-smoke-02.json'),false);
  const cases=(await json('s2-terminal-row-smoke-02.json')).terminalCases;
  assert.deepEqual(cases.map(x=>x.condition).sort(),['already-present','ambiguous','cancelled','changed','failed']);
  for(const row of cases){
    assert.equal(row.productTerminalToFinalReactCommitMs,null);
    if(row.condition==='changed') assert(nonnegative(row.finalSnapshotToExpectedRowMutationMs));
    else assert.equal(row.finalSnapshotToExpectedRowMutationMs,null);
  }
  const result={kind:'offline-historical-evidence',environmentAsOf:env.utc,s1:joined,
    live:slots,liveDispatched:0,fixture:{foreground:3,hidden:3,terminalControls:5},sha256:hashes};
  await writeFile(path.join(evidence,name),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)
  await main(process.argv[2]);
