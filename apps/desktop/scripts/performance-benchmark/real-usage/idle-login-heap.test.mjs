import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {waitForHeapBeforeDriver} from './candidate-ui.mjs';

test('the pre-CDP handoff can carry a missing heap metric but must identify this live candidate',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-idle-login-probe-')), file=path.join(dir,'heap-probe-settled.json');
  const env={CINDY_PERFORMANCE_RUN_ID:'run',CINDY_PERFORMANCE_BUILD_ID:'build'};
  const receipt={mainPid:610,runId:'run',buildId:'build',scenarioId:'idle-login',windowId:'startup',
    webContentsId:2,probeId:'11111111-1111-4111-8111-111111111111',status:'zero-ambiguous',probeWallMs:4,ownDebuggerReleased:true};
  try {
    await assert.rejects(waitForHeapBeforeDriver(file,env,610,undefined,1),/No settled renderer heap probe/);
    await writeFile(file,JSON.stringify(receipt));
    assert.deepEqual(await waitForHeapBeforeDriver(file,env,610),receipt);
    for(const change of [{mainPid:1},{runId:'other'},{buildId:'other'},{windowId:'other'},{webContentsId:0},{probeWallMs:-1},{ownDebuggerReleased:false},{status:'late-completion'},{status:'success'},{probeId:'-'.repeat(36)}]) {
      await writeFile(file,JSON.stringify({...receipt,...change}));
      await assert.rejects(waitForHeapBeforeDriver(file,env,610),/Unbound renderer heap probe/);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});
