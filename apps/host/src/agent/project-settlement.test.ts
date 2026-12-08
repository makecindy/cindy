import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createClosedProjectSettlement } from '../assembly/closed-project-settlement.js';
import { captureDirIdentity, lockDomainKey } from '../device-link/fsDomainKey.js';
import { reconcileProjectSettlement, settleProjectConfiguration } from './project-settlement.js';

function fixture(t: TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-settle-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return (name: string) => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir);
    const root = captureDirIdentity(dir);
    assert.equal(root.kind, 'directory');
    const file = path.join(dir, '.cindy', 'automations', 'schedules.json');
    return { dir, file, ports: { root, accountInfo: () => ({ homedir: home }), assertWritable() {}, assertWritersCompatible() {} } };
  };
}

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test('projects share the settlement lock through database failure and rollback, including identical file contents',
  { skip: process.platform === 'win32' }, async t => {
    const project = fixture(t);
    const a = project('a'), b = project('b');
    const started = latch(), finish = latch();
    const order: string[] = [];
    const rows = new Map<string, string>();
    const write = (target: typeof a, value: string, fail: boolean) =>
      settleProjectConfiguration(target.ports, async previous => {
        order.push(target.dir);
        assert.equal(previous, null);
        return { next: value, definitelyNotCommitted: () => fail, async apply(current) {
          if (fail) {
            const key = lockDomainKey('project-automations', target.ports.accountInfo);
            assert.equal(key.kind, 'key');
            const attempt = await withSecurityBoundaryLock(key.lockPath, { label: 'concurrent-writer', waitMs: 0 }, async s => s);
            started.release();
            await finish.ready;
            assert.deepEqual(attempt, { held: false, reason: 'busy' });
            throw new Error('rejected before commit');
          }
          current();
          rows.set(target.dir, value);
        } };
      });
    const first = assert.rejects(write(a, 'same', true), /rejected before commit/);
    await started.ready;
    const reached = latch();
    const secondPorts = { ...b.ports, assertWritable: reached.release };
    const second = write({ ...b, ports: secondPorts }, 'other', false);
    const same = write(a, 'same', false);
    const drain = Promise.allSettled([first, second, same]);
    try {
      await reached.ready;
      assert.deepEqual(order, [a.dir]);
      assert.equal(fs.readFileSync(a.file, 'utf8'), 'same');
      assert.equal(fs.existsSync(b.file), false);
    } finally { finish.release(); await drain; }
    await Promise.all([first, second, same]);
    assert.deepEqual([...rows].sort(), [[a.dir, 'same'], [b.dir, 'other']]);
    assert.equal(fs.readFileSync(a.file, 'utf8'), 'same');
    assert.equal(fs.readFileSync(b.file, 'utf8'), 'other');
  });

test('root replacement closes one project while a second root can still settle',
  { skip: process.platform === 'win32' }, async t => {
    const project = fixture(t);
    const a = project('a'), b = project('b');
    fs.renameSync(a.dir, a.dir + '-old');
    fs.mkdirSync(a.dir);
    let writes = 0;
    const plan = async () => ({ next: 'other', async apply() { writes++; }, definitelyNotCommitted: () => false });
    await assert.rejects(settleProjectConfiguration(a.ports, plan), { code: 'PRECONDITION_FAILED' });
    await settleProjectConfiguration(b.ports, plan);
    assert.equal(writes, 1);
    assert.equal(fs.existsSync(a.file), false);
    assert.equal(fs.readFileSync(b.file, 'utf8'), 'other');
  });

test('unknown database outcome preserves the file and blocks subsequent writes until reconciliation',
  { skip: process.platform === 'win32' }, async t => {
    const a = fixture(t)('a');
    let attempts = 0;
    const write = () => settleProjectConfiguration(a.ports, async () => ({
      next: 'pending', definitelyNotCommitted: () => false,
      async apply() { attempts++; throw new Error('unknown'); },
    }));
    await assert.rejects(write(), { code: 'RESULT_UNKNOWN' });
    await assert.rejects(write(), { code: 'RESULT_UNKNOWN' });
    assert.equal(attempts, 1);
    await assert.rejects(reconcileProjectSettlement(a.ports, async () => false), { code: 'RESULT_UNKNOWN' });
    await reconcileProjectSettlement(a.ports, async bytes => bytes?.toString() === 'pending');
    await assert.rejects(write(), { code: 'RESULT_UNKNOWN' });
    assert.equal(attempts, 2);
  });

test('closed assembly refuses a shared hook and stores a new draft without invoking the DB or executor',
  { skip: process.platform === 'win32' }, async t => {
    const project = fixture(t);
    const prior = project('shared'), fresh = project('new');
    const stateDirectory = path.join(path.dirname(fresh.dir), 'owner');
    fs.mkdirSync(stateDirectory);
    const definition = { command: 'fixture-check' };
    const config = { version: 1, schedules: [{ id: 'daily', preRunHook: definition }] };
    const bytes = JSON.stringify(config);
    fs.mkdirSync(path.dirname(prior.file), { recursive: true });
    fs.writeFileSync(prior.file, bytes);
    const before = fs.statSync(prior.file, { bigint: true });
    let prepared = 0, rows = 0, dispatched = 0;
    const prepare = async () => {
      prepared++;
      return { next: bytes, async apply(check: () => void) { check(); rows++; dispatched++; }, definitelyNotCommitted: () => false };
    };
    const assembly = (target: typeof prior) => createClosedProjectSettlement({
      ...target.ports, stateDirectory, owner: 'owner', device: 'device', managedScriptRoot: target.dir, captureExecutorFence: () => null,
    });
    const action = { definition, action: 'daily', plan: config };
    assert.deepEqual(await assembly(prior).settle(prepare, { ...action, source: 'shared' }), { kind: 'unavailable' });
    assert.equal(fs.readFileSync(prior.file, 'utf8'), bytes);
    assert.equal(fs.statSync(prior.file, { bigint: true }).ctimeNs, before.ctimeNs);
    const local = assembly(fresh);
    const grant = local.grant('daily', definition);
    const draft = await local.settle(prepare, { ...action, grant, source: 'new' });
    assert.equal(draft.kind, 'draft');
    assert.equal(fs.existsSync(fresh.file), false);
    assert.deepEqual([prepared, rows, dispatched], [0, 0, 0]);
    await assert.rejects(local.settle(prepare), { code: 'PERMISSION_DENIED' });
    assert.equal(fs.existsSync(fresh.file), false);
    const ready = createClosedProjectSettlement({
      ...fresh.ports, stateDirectory, owner: 'owner', device: 'device', managedScriptRoot: fresh.dir,
      captureExecutorFence: () => () => {},
    });
    const result = await ready.settle(prepare, { ...action, grant, source: 'new' });
    assert.deepEqual(result, { kind: 'settled', value: undefined });
    assert.equal(fs.readFileSync(fresh.file, 'utf8'), bytes);
    assert.deepEqual([prepared, rows, dispatched], [2, 1, 1]);
  });

test('expired writer fence preserves pending bytes and blocks a second write to the same project',
  { skip: process.platform === 'win32' }, async t => {
    const a = fixture(t)('a');
    let current = true;
    const ports = { ...a.ports, assertWritersCompatible() { if (!current) throw new Error('expired'); } };
    await assert.rejects(settleProjectConfiguration(ports, async () => ({
      next: 'pending', definitelyNotCommitted: () => true,
      async apply() { current = false; throw new Error('database rejected'); },
    })), { code: 'RESULT_UNKNOWN' });
    assert.equal(fs.readFileSync(a.file, 'utf8'), 'pending');
    current = true;
    await assert.rejects(settleProjectConfiguration(ports, async () => assert.fail('pending write repeated')), { code: 'RESULT_UNKNOWN' });
  });
