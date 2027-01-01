import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createClosedProjectSettlement } from '../assembly/closed-project-settlement.js';
import { captureDirIdentity, lockDomainKey } from '../device-link/fsDomainKey.js';
import { installDevRenumbering } from '../test-support/renumber-dev.js';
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
    await assert.rejects(reconcileProjectSettlement(a.ports, async () => 'unknown'), { code: 'RESULT_UNKNOWN' });
    await reconcileProjectSettlement(a.ports, async (_record, bytes) => bytes?.toString() === 'pending' ? 'committed' : 'unknown');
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
    await assert.rejects(local.settle(async () => ({ ...await prepare(), next: '{"schedules":[null]}' })), { code: 'INVALID_PARAMS' });
    const ready = createClosedProjectSettlement({
      ...fresh.ports, stateDirectory, owner: 'owner', device: 'device', managedScriptRoot: fresh.dir,
      captureExecutorFence: () => () => {},
    });
    const result = await ready.settle(prepare, { ...action, grant, source: 'new' });
    assert.deepEqual(result, { kind: 'settled', value: undefined });
    assert.equal(fs.readFileSync(fresh.file, 'utf8'), bytes);
    assert.deepEqual([prepared, rows, dispatched], [3, 1, 1]);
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

const localVolume = { skip: process.platform === 'win32' };
const noCommit = () => true;

for (const committed of [false, true]) {
  test('external edit after DB outcome: committed=' + committed, localVolume, async t => {
    const a = fixture(t)('project');
    fs.mkdirSync(path.dirname(a.file), { recursive: true });
    fs.writeFileSync(a.file, 'original');
    let rows = 0;
    await assert.rejects(settleProjectConfiguration(a.ports, async () => ({
      next: 'original', definitelyNotCommitted: noCommit, async apply() {
        fs.writeFileSync(a.file, 'external');
        if (!committed) throw new Error('db refused');
        rows++;
      },
    })), { code: committed ? 'RESULT_UNKNOWN' : 'PRECONDITION_FAILED' });
    assert.equal(rows, Number(committed));
    assert.equal(fs.readFileSync(a.file, 'utf8'), 'external');
    assert.equal(await reconcileProjectSettlement(a.ports, async () => committed ? 'committed' : 'not-committed'), 'external-edit');
    await settleProjectConfiguration(a.ports, async () => ({ next: 'external', definitelyNotCommitted: noCommit, async apply() {} }));
  });
}

for (const phase of ['prepare', 'publish'] as const) {
  test('reject external edit before ' + phase + ' completes without leaving pending state', localVolume, async t => {
    const a = fixture(t)('project');
    fs.mkdirSync(path.dirname(a.file), { recursive: true });
    let links = 0, calls = 0;
    const link = fs.linkSync;
    const mock = t.mock.method(fs, 'linkSync', (...args: Parameters<typeof link>) => {
      if (String(args[1]).endsWith('.pending')) {
        links++;
        if (phase === 'publish') fs.writeFileSync(a.file, 'external');
      }
      return link(...args);
    });
    await assert.rejects(settleProjectConfiguration(a.ports, async () => {
      if (phase === 'prepare') fs.writeFileSync(a.file, 'external');
      return { next: 'new', definitelyNotCommitted: noCommit, async apply() { calls++; } };
    }), { code: 'PRECONDITION_FAILED' });
    mock.mock.restore();
    assert.equal(links, Number(phase === 'publish'));
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(a.file, 'utf8'), 'external');
    await settleProjectConfiguration(a.ports, async () => ({ next: 'retry', definitelyNotCommitted: noCommit, async apply() {} }));
  });
}

test('replacement lock inode stops compensation', localVolume, async t => {
  const a = fixture(t)('project');
  const domain = lockDomainKey('project-automations', a.ports.accountInfo);
  assert.equal(domain.kind, 'key');
  await assert.rejects(settleProjectConfiguration(a.ports, async () => ({
    next: 'published', definitelyNotCommitted: noCommit, async apply() {
      fs.renameSync(domain.lockPath, domain.lockPath + '.old');
      fs.writeFileSync(domain.lockPath, 'other owner');
      throw new Error('db refused');
    },
  })), { code: 'RESULT_UNKNOWN' });
  assert.equal(fs.readFileSync(a.file, 'utf8'), 'published');
  assert.equal(fs.readFileSync(domain.lockPath, 'utf8'), 'other owner');
});

for (const phase of ['before publish', 'before apply', 'after commit'] as const) {
  test('recover interrupted settlement ' + phase, localVolume, async t => {
    const a = fixture(t)('project');
    fs.mkdirSync(path.dirname(a.file), { recursive: true });
    fs.writeFileSync(a.file, 'old');
    fs.chmodSync(a.file, 0o644);
    let admitted = true, calls = 0, appliedId: string | undefined;
    const ports = { ...a.ports, assertWritable() { if (!admitted) throw new Error('expired'); } };
    const link = fs.linkSync, rename = fs.renameSync;
    t.mock.method(fs, 'linkSync', (...args: Parameters<typeof link>) => {
      link(...args);
      if (phase === 'before publish' && String(args[1]).endsWith('.pending')) throw new Error('interrupted');
    });
    t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
      rename(...args);
      if (phase === 'before apply' && args[1] === a.file) admitted = false;
    });
    await assert.rejects(settleProjectConfiguration(ports, async () => ({
      next: 'new', definitelyNotCommitted: () => false, async apply(_check, id) {
        calls++;
        appliedId = id;
        throw new Error('receipt lost');
      },
    })));
    t.mock.restoreAll();
    admitted = true;
    assert.equal(calls, Number(phase === 'after commit'));
    assert.equal(fs.readFileSync(a.file, 'utf8'), phase === 'before publish' ? 'old' : 'new');
    assert.equal(fs.statSync(a.file).mode & 0o777, 0o644);
    const outcome = await reconcileProjectSettlement(ports, async ({ before, after, transactionId }) => {
      assert.equal(before, createHash('sha256').update('old').digest('hex'));
      assert.equal(after, createHash('sha256').update('new').digest('hex'));
      return appliedId === transactionId ? 'committed' : 'not-committed';
    });
    assert.equal(outcome, appliedId ? 'committed' : 'not-committed');
    assert.equal(fs.readFileSync(a.file, 'utf8'), appliedId ? 'new' : 'old');
    assert.equal(fs.statSync(a.file).mode & 0o777, 0o644);
    await settleProjectConfiguration(ports, async () => ({ next: 'open', definitelyNotCommitted: noCommit, async apply() {} }));
  });
}

for (const checksBeforeCommit of [true, false]) {
  test('apply timeout keeps the settlement locked until apply exits: checksBeforeCommit=' + checksBeforeCommit, localVolume, async t => {
    const project = fixture(t), a = project('project'), b = project('other');
    const started = latch(), finish = latch(), drained = latch();
    const key = lockDomainKey('project-automations', a.ports.accountInfo);
    assert.equal(key.kind, 'key');
    let lateWrites = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const task = settleProjectConfiguration(a.ports, async () => ({
      next: 'pending', definitelyNotCommitted: noCommit, async apply(check) {
        started.release();
        await finish.ready;
        try {
          if (checksBeforeCommit) check();
          lateWrites++;
        } finally { drained.release(); }
      },
    }));
    try {
      await started.ready;
      fs.writeFileSync(path.join(a.dir, 'desktop-default'), '');
      assert.equal(fs.statSync(a.file).mode, fs.statSync(path.join(a.dir, 'desktop-default')).mode);
      t.mock.timers.tick(30_000);
      await assert.rejects(task, { code: 'RESULT_UNKNOWN' });
      const contender = await withSecurityBoundaryLock(key.lockPath, { label: 'reconcile-contender', waitMs: 0 }, async status => status);
      assert.equal(contender.held, false);
      assert.equal(fs.readFileSync(a.file, 'utf8'), 'pending');
    } finally {
      finish.release();
      await drained.ready;
      t.mock.timers.reset();
    }
    await assert.rejects(settleProjectConfiguration(a.ports, async () => assert.fail('replayed')), { code: 'RESULT_UNKNOWN' });
    assert.equal(lateWrites, checksBeforeCommit ? 0 : 1);
    const terminal = lateWrites ? 'committed' : 'not-committed';
    assert.equal(await reconcileProjectSettlement(a.ports, async () => terminal), terminal);
    assert.equal(fs.existsSync(a.file), !checksBeforeCommit);
    if (!checksBeforeCommit) assert.equal(fs.readFileSync(a.file, 'utf8'), 'pending');
    await settleProjectConfiguration(b.ports, async () => ({ next: 'ok', definitelyNotCommitted: noCommit, async apply() {} }));
  });
}

test('an explicit DB rejection restores prior bytes and permissions after replacing or deleting a config', localVolume, async t => {
  const a = fixture(t)('modes');
  fs.mkdirSync(path.dirname(a.file), { recursive: true });
  fs.writeFileSync(a.file, 'original');
  fs.chmodSync(a.file, 0o644);
  for (const next of ['different', null]) {
    await assert.rejects(settleProjectConfiguration(a.ports, async () => ({
      next, definitelyNotCommitted: noCommit, async apply() {
        if (next !== null) assert.equal(fs.statSync(a.file).mode & 0o777, 0o644);
        throw new Error('db rejected');
      },
    })), /db rejected/);
    assert.equal(fs.readFileSync(a.file, 'utf8'), 'original');
    assert.equal(fs.statSync(a.file).mode & 0o777, 0o644);
  }
});

test('reconciles a pending settlement and blocks overwrites after a reboot changes st_dev while rejecting same-run drift and replaced roots', localVolume, async t => {
  const project = fixture(t);
  const a = project('reboot-project');
  const dev = await installDevRenumbering(t, a.dir);
  fs.mkdirSync(path.dirname(a.file), { recursive: true });
  fs.writeFileSync(a.file, 'original');
  fs.chmodSync(a.file, 0o644);

  await assert.rejects(settleProjectConfiguration(a.ports, async () => ({
    next: 'half-settled',
    definitelyNotCommitted: () => false,
    async apply() { throw new Error('crash before db receipt'); },
  })), { code: 'RESULT_UNKNOWN' });
  assert.equal(fs.readFileSync(a.file, 'utf8'), 'half-settled');

  dev.bump([a.dir]);

  await assert.rejects(
    reconcileProjectSettlement(a.ports, async () => 'not-committed'),
    { code: 'PRECONDITION_FAILED' },
  );

  const recaptured = captureDirIdentity(a.dir);
  assert.equal(recaptured.kind, 'directory');
  assert.notEqual(recaptured.identity.dev, a.ports.root.identity.dev);
  assert.equal(recaptured.identity.ino, a.ports.root.identity.ino);
  assert.equal(recaptured.identity.birthtimeNs, a.ports.root.identity.birthtimeNs);
  const postRebootPorts = { ...a.ports, root: recaptured };

  await assert.rejects(
    settleProjectConfiguration(postRebootPorts, async () => assert.fail('must not overwrite unreconciled pending state')),
    { code: 'RESULT_UNKNOWN' },
  );
  assert.equal(fs.readFileSync(a.file, 'utf8'), 'half-settled');

  const outcome = await reconcileProjectSettlement(postRebootPorts, async () => 'not-committed');
  assert.equal(outcome, 'not-committed');
  assert.equal(fs.readFileSync(a.file, 'utf8'), 'original');
  assert.equal(fs.statSync(a.file).mode & 0o777, 0o644);

  await assert.rejects(settleProjectConfiguration(postRebootPorts, async () => ({
    next: 'pending-before-replace',
    definitelyNotCommitted: () => false,
    async apply() { throw new Error('crash'); },
  })), { code: 'RESULT_UNKNOWN' });
  fs.renameSync(a.dir, a.dir + '-orig');
  fs.mkdirSync(a.dir);
  const replacedRoot = captureDirIdentity(a.dir);
  assert.equal(replacedRoot.kind, 'directory');
  assert.notEqual(replacedRoot.identity.ino, postRebootPorts.root.identity.ino);
  assert.equal(
    await reconcileProjectSettlement({ ...postRebootPorts, root: replacedRoot }, async () => assert.fail('must not reconcile another inode')),
    undefined,
  );
});

test('reconciles a legacy dev-hashed pending journal on the same dev and blocks overwrites until cleared', localVolume, async t => {
  const project = fixture(t);
  const a = project('legacy-pending');
  fs.mkdirSync(path.dirname(a.file), { recursive: true });
  fs.writeFileSync(a.file, 'half-settled');
  fs.chmodSync(a.file, 0o644);

  const domain = lockDomainKey('project-automations', a.ports.accountInfo);
  assert.equal(domain.kind, 'key');
  const locks = path.dirname(domain.lockPath);
  fs.mkdirSync(locks, { recursive: true, mode: 0o700 });
  const { dev, ino, birthtimeNs } = a.ports.root.identity;
  const legacyDigest = createHash('sha256').update([dev, ino, birthtimeNs].join(':')).digest('hex');
  const legacyJournal = path.join(locks, `project-automations-${legacyDigest}.pending`);
  fs.writeFileSync(legacyJournal, JSON.stringify({
    transactionId: 'legacy-tx-1',
    before: createHash('sha256').update('original').digest('hex'),
    after: createHash('sha256').update('half-settled').digest('hex'),
    mode: 0o644,
    original: Buffer.from('original', 'utf8').toString('base64'),
  }), { mode: 0o600 });

  await assert.rejects(
    settleProjectConfiguration(a.ports, async () => assert.fail('must block until legacy pending journal is reconciled')),
    { code: 'RESULT_UNKNOWN' },
  );
  const outcome = await reconcileProjectSettlement(a.ports, async () => 'not-committed');
  assert.equal(outcome, 'not-committed');
  assert.equal(fs.readFileSync(a.file, 'utf8'), 'original');
  assert.equal(fs.existsSync(legacyJournal), false);
  await settleProjectConfiguration(a.ports, async () => ({ next: 'fresh', definitelyNotCommitted: noCommit, async apply() {} }));
  assert.equal(fs.readFileSync(a.file, 'utf8'), 'fresh');
});
