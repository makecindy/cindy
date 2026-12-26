import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import {
  readAccountBinding, replaceTaskAccountBinding, writeAccountBindings,
} from '../../../../desktop/src/main/subscription-accounts/store.js';
import { configureHostOwner } from '../claude-auth.mjs';

const task = 'task:route';
const target = () => ({ providerId: 'openai' as const, accountId: 'cindy-0123456789ab-' + randomUUID() });
const initial = { accountId: 'default', providerId: 'anthropic', via: ' old ' } as const;
const read = () => readAccountBinding(task, 'openai');
const original = () => readAccountBinding(task, 'anthropic');

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-binding-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId: randomUUID() });
  const file = ownerScopedUserDataPath('subscription-accounts.json');
  await writeAccountBindings([task], initial.providerId, initial.accountId, initial.via);
  assert.deepEqual(original(), initial);
  const bytes = () => fs.readFileSync(file);
  let active = true;
  const check = () => { if (!active) throw new Error('retired'); };
  const change = (next?: ReturnType<typeof target>) => replaceTaskAccountBinding('route', next, check);
  const replace = (key: string, binding: unknown) => {
    const body = JSON.parse(bytes().toString());
    body.bindings[key] = binding;
    fs.writeFileSync(file + '.stage', JSON.stringify(body), { flag: 'wx' });
    fs.renameSync(file + '.stage', file);
  };
  const overlap = async (work: () => Promise<unknown>, edit: () => void) => {
    let pending!: Promise<unknown>;
    await withCrossProcessLock(file + '.lock', { label: 'provider-test' }, async lock => {
      assert.ok(lock.held);
      pending = work();
      void pending.catch(() => {});
      edit();
    });
    return pending;
  };
  return { bytes, check, change, replace, overlap, revoke() { active = false; } };
}

for (const op of ['write', 'delete']) {
  test('provider binding compares all task slots after the lock refresh on ' + op, async t => {
    const f = await fixture(t);
    const other = target();
    await assert.rejects(f.overlap(() => f.change(op === 'write' ? target() : undefined),
      () => f.replace(task, other)), /conflict/i);
    assert.deepEqual(read(), other);
    assert.deepEqual(original(), initial);
  });

  test('provider binding handles unrelated writes and restores the original slots on ' + op, async t => {
    const f = await fixture(t);
    const other = target();
    const rollback = await f.overlap(() => f.change(op === 'write' ? target() : undefined),
      () => f.replace('openai:task:unrelated', other)) as () => Promise<void>;
    assert.equal(original(), undefined);
    await rollback();
    assert.deepEqual(original(), initial);
    assert.deepEqual(readAccountBinding('task:unrelated', 'openai'), other);
    const saved = f.bytes();
    await rollback();
    assert.deepEqual(f.bytes(), saved);
  });
}

for (const mode of ['replaced', 'same-value', 'new-slot', 'revoked']) {
  test('provider binding blocks a stale rollback on ' + mode, async t => {
    const f = await fixture(t);
    const next = target();
    const rollback = await f.change(next);
    if (mode === 'revoked') f.revoke();
    else if (mode === 'new-slot') f.replace(task, initial);
    else await writeAccountBindings([task], 'openai', mode === 'replaced' ? target().accountId : next.accountId);
    const saved = f.bytes();
    await assert.rejects(rollback(), mode === 'revoked' ? /retired/ : /conflict/i);
    assert.deepEqual(f.bytes(), saved);
  });
}

test('provider binding rejects revoked authority during lock acquisition', async t => {
  const f = await fixture(t);
  const before = f.bytes();
  await assert.rejects(f.overlap(() => f.change(target()), f.revoke), /retired/);
  assert.deepEqual(f.bytes(), before);
});

test('provider binding rejects a stale delete rollback after another replacement and removal', async t => {
  const f = await fixture(t);
  const undo = await f.change();
  await f.change(target());
  await f.change();
  await assert.rejects(undo(), /conflict/i);
  assert.equal(original(), undefined);
  assert.equal(read(), undefined);
});

test('provider binding never claims a same-value replacement by a second file writer', async t => {
  const f = await fixture(t);
  const next = target();
  const undo = await f.change(next);
  f.replace('openai:' + task, next);
  const before = f.bytes();
  await assert.rejects(undo(), /conflict/i);
  assert.deepEqual(f.bytes(), before);
});

test('provider binding will not resurrect a removed slot from a recreated file with the same remaining bindings', async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:untouched'], 'openai', target().accountId);
  const undo = await f.change();
  const file = ownerScopedUserDataPath('subscription-accounts.json');
  const published = f.bytes();
  fs.writeFileSync(file + '.replacement', published, { flag: 'wx' });
  fs.renameSync(file + '.replacement', file);
  await assert.rejects(undo(), /conflict/i);
  assert.deepEqual(f.bytes(), published);
  assert.equal(original(), undefined);
});
