import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { configureHostOwner } from '../claude-auth.mjs';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir, configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getNewMakerModelTuning } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { applyHostNewMakerDraftPref, getHostNewMakerDefaultsByVendor, applyHostNewMakerWorktreePref } from '../remote-draft-preferences.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createProviderDraftMemory } from './providerDraftMemory.js';

test('provider memory event replaces the original draft and publishes its matching projection', async context => {
  const t = lifoCleanup(context);
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-memory-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  const login = (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId });
  login('memory-owner');
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(p) { assert.equal(p, profile); },
    async fenceDatabases(p) { assert.equal(fs.existsSync(path.join(p, 'cindy-memory-owner.db')), false); },
  }, true);
  t.after(occupancy.release);
  const inner = occupancy.admission!;
  let held = false;
  let holdOnPublish = false;
  const lease = { profile: inner.profile, release: inner.release, assertDeliveryCurrent: inner.assertCurrent,
    assertCurrent() { inner.assertCurrent(); assert.ok(!held, 'WRITER_STILL_RUNNING'); } };
  let hold = 1;
  let authorized = true;
  let sent = 0;
  let expected = 'high';
  const controller = new AbortController();
  const caller = { owner: getActiveDataOwnerPushStamp(), signal: controller.signal, caller: 'local' as const,
    callerDocument: 'original', assertCallerAuthorized() { assert.ok(authorized, 'retired document'); } };
  const send = createProviderDraftMemory({
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => hold, assertWritable() { assert.ok(occupancy.admission); } },
    captureDocument: () => ({ identity: caller, assertCurrent: caller.assertCallerAuthorized }),
    admission: () => lease,
    publish(channel, defaults) {
      assert.equal(channel, 'maker:new-maker-draft:changed');
      assert.equal(defaults.pi.providerModelMemory?.['pi:*']?.effortByModel.m ?? '', expected);
      hold++;
      sent++;
      held ||= holdOnPublish;
    },
  });
  await applyHostNewMakerDraftPref({ agent: 'pi', modelId: 'm', providerId: 'p', effort: 'low',
    active: true, markModelChoice: true, selectDraftAgent: true });
  const memory = { 'pi:*': { effortByModel: { m: 'high' }, fastByModel: {} } };
  await send(caller, memory);
  assert.equal(getNewMakerModelTuning(activeOwnerScopeKey(), 'pi', 'p', 'm').effort, 'high');
  assert.equal((await applyHostNewMakerWorktreePref({ worktreeEnabled: true })).pi.providerModelMemory?.['pi:*'].effortByModel.m, 'high');
  expected = '';
  await send(caller, {});
  const view = (await getHostNewMakerDefaultsByVendor()).pi;
  assert.deepEqual(view.providerModelMemory, {});
  assert.equal(view.worktreeEnabled, true);
  authorized = false;
  await assert.rejects(async () => send(caller, memory), /retired document/);
  authorized = true;
  const retired = send(caller, memory);
  login('other-memory-owner');
  await assert.rejects(retired);
  assert.deepEqual((await getHostNewMakerDefaultsByVendor()).pi.providerModelMemory, {});
  login('memory-owner');
  const current = { ...caller, owner: getActiveDataOwnerPushStamp() };
  holdOnPublish = true;
  expected = 'high';
  await send(current, memory);
  assert.equal(held, true);
  assert.equal(getNewMakerModelTuning(activeOwnerScopeKey(), 'pi', 'p', 'm').effort, 'high');
  expected = '';
  await assert.rejects(async () => send(current, {}), /WRITER_STILL_RUNNING/);
  assert.equal((await getHostNewMakerDefaultsByVendor()).pi.providerModelMemory?.['pi:*']?.effortByModel.m, 'high');
  held = false;
  controller.abort();
  await assert.rejects(async () => send(current, memory));
  assert.equal(sent, 3);
});
