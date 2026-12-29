import assert from 'node:assert/strict';
import test from 'node:test';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createSessionPreferenceWriter } from '../../../desktop/src/main/maker-ipc/sessionModelPreferenceCore.ts';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.ts';
import { sessionModelPreferenceAssembly } from './session-model-preference.ts';

test('local binding and controller share ordering; cancellation before commit skips storage and publication', async t => {
  const owner = { dataOwnerId: 'member', ownerGeneration: 1 };
  const database = { queryOne: async (_sql, [id]) => id === 'task' ? { id } : undefined };
  setCurrentDbClient(database, 'member');
  t.after(() => clearCurrentDbClient());
  const opened = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const prepares = [], commits = [], published = [];
  const admission = { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0, assertWritable() {} };
  const writer = createSessionPreferenceWriter(request => captureHostTaskWriteAdmission(admission, request),
    async op => {
      if (op.method === 'preference.prepareSessionModel') {
        prepares.push(op.pref.model);
        if (op.pref.model === 'first') { opened.resolve(); await ready.promise; }
        return op.pref.model;
      }
      commits.push(op.ticket);
      return op.ticket;
    }, pref => published.push(pref.model), stamp => assertHostTaskOwner(admission, stamp));
  const binding = sessionModelPreferenceAssembly.bind({ applySessionModelPreference: writer })['maker:set-session-model-pref'];
  const first = { sessionId: 'task', providerId: 'provider', model: 'first', agent: 'pi', fast: 'ultrafast' };
  const cancel = new AbortController();
  const request = { owner, signal: new AbortController().signal };
  const pending = binding([first], { ...request, signal: cancel.signal });
  await opened.promise;
  const next = writer({ ...first, model: 'second' }, request);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prepares, ['first']);
  cancel.abort();
  ready.resolve();
  await assert.rejects(pending);
  await next;
  await assert.rejects(binding([{ ...first, sessionId: 'missing' }], request), /Session unavailable/);
  assert.deepEqual(commits, ['second']);
  assert.deepEqual(published, ['second']);
});

test('a changed database, hold generation, or controller cannot authorize a prepared write', async t => {
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  const db = { queryOne: async () => ({ id: 'task' }) };
  t.after(() => clearCurrentDbClient());
  const pref = { sessionId: 'task', providerId: 'provider', model: 'model', agent: 'codex' };
  for (const changed of ['owner', 'database', 'hold', 'controller']) {
    setCurrentDbClient(db, 'a');
    let generation = 0, allowed = true;
    const request = { owner: { ...owner }, signal: new AbortController().signal,
      assertAccess() { if (!allowed) throw Error('controller revoked'); } };
    const admission = { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => generation, assertWritable() {} };
    const stages = [];
    const write = createSessionPreferenceWriter(caller => captureHostTaskWriteAdmission(admission, caller),
      async op => {
        stages.push(op.method);
        if (changed === 'owner') owner.ownerGeneration++;
        if (changed === 'database') setCurrentDbClient(db, 'a');
        if (changed === 'hold') generation++;
        if (changed === 'controller') allowed = false;
        return 'ticket';
      }, () => assert.fail('published revoked write'), stamp => assertHostTaskOwner(admission, stamp));
    await assert.rejects(write(pref, request));
    assert.deepEqual(stages, ['preference.prepareSessionModel'], changed);
  }
});

test('after the window saves, a hold change still publishes but an owner generation change does not', async t => {
  const db = { queryOne: async () => ({ id: 'task' }) };
  t.after(() => clearCurrentDbClient());
  const pref = { sessionId: 'task', providerId: 'provider', model: 'model', agent: 'codex' };
  for (const changed of ['hold', 'owner']) {
    setCurrentDbClient(db, 'a');
    const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
    let generation = 0;
    const admission = { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => generation, assertWritable() {} };
    const published = [];
    const write = createSessionPreferenceWriter(caller => captureHostTaskWriteAdmission(admission, caller),
      async op => {
        if (op.method === 'preference.applySessionModel') {
          if (changed === 'hold') generation++;
          else owner.ownerGeneration++;
        }
        return 'ticket';
      }, (saved, stamp) => published.push([saved.model, stamp.ownerGeneration]), stamp => assertHostTaskOwner(admission, stamp));
    const request = { owner: { dataOwnerId: 'a', ownerGeneration: 1 }, signal: new AbortController().signal };
    if (changed === 'hold') {
      await write(pref, request);
      assert.deepEqual(published, [['model', 1]]);
    } else {
      await assert.rejects(write(pref, request), /Active account changed/);
      assert.deepEqual(published, []);
    }
  }
});
