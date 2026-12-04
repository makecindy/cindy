import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { writeObservationIndex, readMetricPolicyValidation, verifiedDesktopTarget } from './collection-observations.mjs';
const runId = 'test-run';
const target = {kind:'local-desktop-package',platform:'win32',runId,buildId:'b'.repeat(64),officialBuildInfoSha256:'a'.repeat(64)};
const file = 'frozen/collector-manifest.json';
const manifest = {schemaVersion:'collection-v1',collectorId:'desktop-continuous',packageIncluded:true,
  runId,buildId:target.buildId,platform:'win32',capabilities:[]};

test('only the run-bound desktop candidate and a matching frozen runtime manifest establish the target', () => {
  const receipt = {...manifest,file,sha256:'f'.repeat(64)};
  const prove = (lock,items=[receipt],files=[file]) => verifiedDesktopTarget(lock,runId,files,items);
  assert.equal(prove(target).manifestSha256,receipt.sha256);
  for(const value of [null,{...target,buildId:'no-build'},{...target,officialBuildInfoSha256:null},
    {...target,platform:'future-os'},{...target,platform:'ios'},{...target,kind:'mobile-package'}, {...target,runId:'other'}])
    assert.equal(prove(value),null);
  assert.equal(prove(target,[receipt],[]),null);
  for(const override of [{runId:'other'},{buildId:'c'.repeat(64)},{platform:'darwin'},{collectorId:'untrusted'},{packageIncluded:false}])
    assert.equal(prove(target,[{...receipt,...override}]),null);
  assert.equal(prove(target,[receipt,{...receipt,platform:'linux'}]),null);
});

test('supported targets keep mandatory fields, report platform exclusions with evidence, and never count them as collected', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(),'cindy-platform-report-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  await mkdir(path.join(temp,'frozen'));
  await writeFile(path.join(temp,'frozen/window-0.jsonl'),'');
  for (const platform of ['win32','darwin','android','unknown']) {
    await writeFile(path.join(temp,file),JSON.stringify({...manifest,platform}));
    const index = await writeObservationIndex({raw:temp,out:temp,files:['frozen/window-0.jsonl'],runId,
      collectionTarget:{...target,platform},frozenTargetManifests:[file]});
    const {validation} = await readMetricPolicyValidation({out:temp,runId});
    const required = validation.fieldChecks.filter(f=>f.required);
    const mobile = required.filter(f=>f.capability==='D13');
    assert.equal(mobile.length,9);
    for(const f of mobile) {
      assert.equal(f.acceptanceStatus, ['win32','darwin'].includes(platform) ? 'not-applicable' : 'applicability-unknown');
      assert.equal(index.fieldChecks.find(row=>row.capability==='D13' && row.name===f.name).collected,false);
      if(f.platformApplicability){
        assert.deepEqual(f.platformApplicability.scope.registeredPlatforms,['android','ios']);
        assert.equal(path.normalize(f.platformApplicability.scope.manifest),path.normalize(file));
      }
    }
    const native = required.find(f=>f.capability==='D04'&&f.name==='setterCount');
    assert.equal(native.acceptanceStatus,platform==='win32'?'not-applicable':'applicability-unknown');
    for(const f of required.filter(f=>f.capability==='D14'))assert.equal(f.requiredSatisfied,false);
    assert.equal(validation.requiredDefinitionsSatisfied,false);
    assert.equal(required.filter(f=>f.platformApplicability).length,platform==='win32'?10:platform==='darwin'?9:0);
    if(platform==='win32')assert.match(await readFile(path.join(temp,'collection.html'),'utf8'),/registered-producer-platform-outside-measured-target/);
  }
});
