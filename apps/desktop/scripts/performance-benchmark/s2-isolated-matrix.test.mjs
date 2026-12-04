import assert from 'node:assert/strict';
import test from 'node:test';
import { counts, plan } from './s2-isolated-matrix.mjs';

test('unstarted, uncertain sends, absent terminals and missing DOM have independent denominators', () => {
  const attempts=plan('no-owned-login');
  Object.assign(attempts[0],{dispatch:'unknown'});
  Object.assign(attempts[1],{dispatch:'acknowledged',terminal:null});
  Object.assign(attempts[2],{dispatch:'acknowledged',terminal:'success',receipt:{finalSnapshotToExpectedRowMutationMs:0}});
  Object.assign(attempts[3],{dispatch:'acknowledged',terminal:'cancel'});
  Object.assign(attempts[4],{dispatch:'acknowledged',terminal:'failure'});
  assert.deepEqual(counts(attempts),{planned:9,notStarted:4,dispatchUnknown:1,dispatched:4,
    success:1,failure:1,cancel:1,unknownTerminal:1,missingFinalDom:3});
  assert.equal(new Set(attempts.map(a=>a.engine+'-'+a.intended)).size,9);
});
