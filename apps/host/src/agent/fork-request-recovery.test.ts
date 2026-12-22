import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createForkOrchestration, type ForkOrchestrationPorts } from '../../../desktop/src/main/maker-orchestration/fork.js';
import { providerShareHostPeer } from '@cindy/device-link';
import { forkRequestIdentity } from '../../../desktop/src/main/maker-orchestration/forkRequestRecord.js';
import { forkRequest, openForkFixture } from '../test-support/fork-receipt-fixture.js';
import { ForkReceiptPublication } from './fork-receipt-publication.js';
import { openHostForkRequests } from './fork-request-recovery.js';

function temp(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function receiptFile(root: string) {
  const { key } = forkRequestIdentity('fixture-owner', 'fixture-caller', forkRequest);
  return path.join(root, 'fork-requests', key + '.json');
}
const status = { ...forkRequest, action: 'status' as const };

async function interrupt(root: string, point: string, fixture = 'fork-receipt-interrupt.ts', exitCode = 73) {
  const script = fileURLToPath(new URL('../test-support/' + fixture, import.meta.url));
  const child = spawn(process.execPath, [...(fixture === 'fork-receipt-handoff.ts' ? ['--experimental-test-module-mocks'] : []), '--import', 'tsx', '--import', './src/loaders/test-slow-fs.ts', '--import', './src/loaders/register-raw.mjs', script, root, point],
    { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === exitCode ? resolve() : reject(new Error(point + ': ' + code + ' ' + stderr)));
  });
}

for (const point of ['partial-publication', 'reserved', 'before-marker', 'after-marker', 'after-sdk']) {
  test('new writer recovers at crash point ' + point, async t => {
    const root = temp(t);
    await interrupt(root, point);
    const file = receiptFile(root);
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    assert.equal(saved === null, point === 'partial-publication');
    const f = await openForkFixture(root);
    try {
      const invoked = point === 'after-sdk';
      const uncertain = invoked || point === 'after-marker';
      const receiptBefore = saved && fs.readFileSync(file);
      assert.equal((await f.requests.run(status, f.ports)).state, uncertain ? 'unknown' : saved ? 'failed' : 'not-sent');
      if (saved) assert.deepEqual(fs.readFileSync(file), receiptBefore);
      else assert.equal(fs.existsSync(file), false);
      const [a, b] = await Promise.all([f.requests.run(forkRequest, f.ports), f.requests.run(forkRequest, f.ports)]);
      if (uncertain) {
        assert.equal(a.state, 'unknown');
        assert.equal((await f.requests.run(status, f.ports)).state, 'unknown');
        assert.equal(fs.existsSync(f.calls), invoked);
      } else {
        assert.equal(a.state, 'complete');
        assert.equal(b.state, 'pending');
        if (saved) assert.equal(a.session!.id, saved.childId);
        assert.equal(f.raw.prepare('SELECT count(*) FROM sessions WHERE parent_session_id = ?').pluck().get('source'), 1);
        assert.equal(fs.readFileSync(f.calls, 'utf8'), 'native\n');
      }
    } finally { await f.close(); }
  });
}

for (const point of ['after-target', 'after-shared', 'after-budget']) {
  test('first external effect survives restart without redispatch: ' + point, async t => {
    const root = temp(t);
    await interrupt(root, point);
    const f = await openForkFixture(root);
    try {
      const request = point === 'after-target' ? { ...forkRequest, target: {
        agentKind: 'pi' as const, model: 'other', providerId: null, agentDeviceId: null,
      } } : forkRequest;
      const record = JSON.parse(fs.readFileSync(receiptFile(root), 'utf8'));
      assert.equal(record.reservation.state, 'effect');
      assert.equal(f.isolation.pending(f.target), record.reservation.execution);
      let dispatches = 0;
      f.ports.enqueue = () => { dispatches++; throw new Error('unexpected replay'); };
      assert.equal((await f.requests.run({ ...request, action: 'status' }, f.ports)).state, 'unknown');
      assert.equal((await f.requests.run(request, f.ports)).state, 'unknown');
      assert.equal(dispatches, 0);
      assert.equal(fs.readFileSync(path.join(root, 'external-calls'), 'utf8'), point + '\n');
    } finally { await f.close(); }
  });
}

test('SDK success and real SQLite insert rejection only reconcile after restart', async t => {
  const root = temp(t);
  let f = await openForkFixture(root);
  try {
    const budget = await import('../../../desktop/src/main/maker-host/session-context-budget-store.js');
    budget.writeSessionContextWindowBudget('source', 64_000);
    let refused = 0;
    f.raw.function('count_refusal', () => ++refused);
    f.raw.exec("CREATE TRIGGER reject_child BEFORE INSERT ON sessions BEGIN SELECT count_refusal(); SELECT RAISE(ABORT, 'child refused'); END");
    assert.equal((await f.requests.run(forkRequest, f.ports)).state, 'unknown');
    assert.equal(fs.readFileSync(f.calls, 'utf8'), 'native\n');
    assert.equal(f.raw.prepare('SELECT count(*) AS n FROM sessions').pluck().get(), 1);
    assert.equal(refused, 1);
    assert.equal(budget.readSessionContextWindowBudget(JSON.parse(fs.readFileSync(receiptFile(root), 'utf8')).childId), null);
    f.raw.exec('DROP TRIGGER reject_child');
    await f.close();
    f = await openForkFixture(root);
    assert.equal((await f.requests.run(status, f.ports)).state, 'unknown');
    assert.equal((await f.requests.run(forkRequest, f.ports)).state, 'unknown');
    assert.equal(fs.readFileSync(f.calls, 'utf8'), 'native\n');
    assert.ok(f.isolation.pending(f.target));
  } finally { await f.close(); }
});

test('owner lease and duplicate create serialize acceptance before enqueue', async t => {
  const root = temp(t);
  const f = await openForkFixture(root);
  try {
    const unclaimed = path.join(root, 'unclaimed');
    const oldWriterActive = () => { throw new Error('embedded writer still active'); };
    await assert.rejects(openHostForkRequests({
      ...f.scope, ownerDirectory: unclaimed, assertEmbeddedWriterQuiesced: oldWriterActive,
    }), /embedded writer still active/);
    assert.equal(fs.existsSync(unclaimed), false);
    const quiesced = f.scope.assertEmbeddedWriterQuiesced;
    f.scope.assertEmbeddedWriterQuiesced = oldWriterActive;
    try {
      await assert.rejects(f.requests.run(forkRequest, f.ports), /embedded writer still active/);
      assert.equal(fs.existsSync(receiptFile(root)), false);
    } finally { f.scope.assertEmbeddedWriterQuiesced = quiesced; }
    await assert.rejects(openHostForkRequests(f.scope), /Another process/);
    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.ports.enqueue = async work => { queued.resolve(); await resume.promise; return work(); };
    const first = f.requests.run(forkRequest, f.ports);
    await queued.promise;
    assert.ok(fs.existsSync(receiptFile(root)));
    try {
      assert.equal((await f.requests.run(status, f.ports)).state, 'pending');
      assert.equal((await f.requests.run(forkRequest, f.ports)).state, 'pending');
      await assert.rejects(f.requests.run({ ...status, messageClientId: 'other' }, f.ports), /does not match/);
      assert.equal(fs.existsSync(f.calls), false);
    } finally { resume.resolve(); }
    assert.equal((await first).state, 'complete');
    assert.equal(fs.readFileSync(f.calls, 'utf8'), 'native\n');
  } finally { await f.close(); }
});

test('fork receipt recovery refuses a linked owner namespace before opening a writer', async t => {
  const root = temp(t);
  const outside = temp(t);
  const ownerDirectory = path.join(root, 'owners', 'fixture-owner');
  const outsideOwner = path.join(outside, 'fixture-owner');
  fs.mkdirSync(outsideOwner);
  fs.symlinkSync(outside, path.join(root, 'owners'), 'junction');
  const f = await openForkFixture(root);
  try {
    await assert.rejects(openHostForkRequests({ ...f.scope, ownerDirectory }), /Invalid history directory/);
    assert.deepEqual(fs.readdirSync(outsideOwner), []);
  } finally { await f.close(); }
});

test('revocation while queued prevents every business write and retains the reserved child for retry', async t => {
  const root = temp(t);
  const f = await openForkFixture(root);
  try {
    let generation = 0;
    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const old = {
      ...f.ports,
      assertWrite: () => assert.equal(generation, 0, 'retired write admission'),
      enqueue: async <T>(work: () => Promise<T>) => { queued.resolve(); await resume.promise; return work(); },
    };
    const attempt = f.requests.run(forkRequest, old);
    await queued.promise;
    const child = JSON.parse(fs.readFileSync(receiptFile(root), 'utf8')).childId;
    generation++;
    resume.resolve();
    await assert.rejects(attempt, /retired write admission/);
    assert.equal(fs.existsSync(f.calls), false);
    assert.equal(f.isolation.pending(f.target), undefined);
    assert.equal((await f.requests.run(status, f.ports)).state, 'failed');
    assert.equal((await f.requests.run(forkRequest, f.ports)).session?.id, child);
  } finally { await f.close(); }
});

test('hold after commit preserves the receipt while unavailable reconciliation retains the claim', async t => {
  const root = temp(t);
  const f = await openForkFixture(root);
  try {
    let hold = false;
    const ports = {
      ...f.ports,
      enqueue: async <T>(work: () => Promise<T>) => { const result = await work(); hold = true; return result; },
      assertWrite: () => assert.equal(hold, false),
      verify: { terminated: async () => { throw new Error('executor unavailable'); }, consistent: async () => false },
    };
    const result = await f.requests.run(forkRequest, ports);
    assert.equal(result.state, 'complete');
    assert.equal((await f.requests.run(status, ports)).session?.id, result.session?.id);
    assert.ok(f.isolation.pending(f.target));
    await assert.rejects(f.requests.run(status, { ...ports, assertReply() { throw new Error('access revoked'); } }), /access revoked/);
    assert.equal(fs.readFileSync(f.calls, 'utf8'), 'native\n');
  } finally { await f.close(); }
});

test('legacy preparing, failed and malformed published files cannot be taken over', async t => {
  const { fingerprint } = forkRequestIdentity('fixture-owner', 'fixture-caller', forkRequest);
  for (const body of ['preparing', 'failed', 'native-write', 'partial']) {
    const root = temp(t);
    const file = receiptFile(root);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, body === 'partial' ? '{' : JSON.stringify({ version: 1, childId: 'legacy', fingerprint, phase: body }));
    const f = await openForkFixture(root);
    try {
      if (body === 'partial') await assert.rejects(f.requests.run(forkRequest, f.ports));
      else assert.equal((await f.requests.run(forkRequest, f.ports)).state, 'unknown');
      assert.equal(fs.existsSync(f.calls), false);
    } finally { await f.close(); }
  }
});

test('a conflicting history claim never dispatches and the same child can retry after restart', async t => {
  const root = temp(t);
  const file = receiptFile(root);
  const first = await openForkFixture(root);
  let childId: string;
  try {
    first.isolation.claim('other-fork', { resources: [first.target], executor: 'other', baseline: 'before' });
    await assert.rejects(first.requests.run(forkRequest, first.ports), /pending reconciliation/);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    childId = record.childId;
    assert.equal(record.reservation.state, 'reserved');
    assert.equal(first.isolation.hasExecution(record.reservation.execution), false);
    assert.equal((await first.requests.run(status, first.ports)).state, 'failed');
    assert.equal(fs.existsSync(first.calls), false);
  } finally { await first.close(); }

  const recovered = await openForkFixture(root);
  try {
    assert.equal((await recovered.requests.run(status, recovered.ports)).state, 'failed');
    assert.equal(await recovered.isolation.reconcile('other-fork', { terminated: async () => true, consistent: async () => true }), true);
    const result = await recovered.requests.run(forkRequest, recovered.ports);
    assert.equal(result.state, 'complete');
    assert.equal(result.session?.id, childId);
    assert.equal(fs.readFileSync(recovered.calls, 'utf8'), 'native\n');
  } finally { await recovered.close(); }
});

test('target admission and shared history authorization see a durable effect marker before their first write', async t => {
  for (const route of ['target', 'shared']) {
    const root = temp(t);
    const seen: Array<[string, string | undefined]> = [];
    function observe() {
      const record = JSON.parse(fs.readFileSync(receiptFile(root), 'utf8'));
      seen.push([record.reservation.state, f.isolation.pending(f.target)]);
    }
    const f = await openForkFixture(root, observe);
    try {
      const target = { agentKind: 'pi' as const, model: 'other', providerId: null, agentDeviceId: null };
      if (route === 'shared') f.raw.exec("UPDATE sessions SET agent_device_id = 'device-b'");
      const bind = f.ports.bindExecution;
      const ports = { ...f.ports, bindExecution: (child: string, execution: string) => ({
        ...bind(child, execution), admitTarget: async () => { observe(); throw new Error('target rejected'); },
      }) };
      const result = await f.requests.run(route === 'target' ? { ...forkRequest, target } : forkRequest, ports);
      assert.equal(result.state, 'unknown');
      assert.equal(seen.length, 1);
      assert.equal(seen[0][0], 'effect');
      assert.ok(seen[0][1]);
      assert.equal(fs.existsSync(f.calls), false);
    } finally { await f.close(); }
  }
});

test('history handoff claims the target before copying the budget without invoking the SDK', async t => {
  const root = temp(t);
  const f = await openForkFixture(root);
  try {
    const { writeSessionContextWindowBudget } = await import('../../../desktop/src/main/maker-host/session-context-budget-store.js');
    f.raw.exec("UPDATE sessions SET agent_kind = 'cc', sdk_session_id = 'missing-transcript'");
    writeSessionContextWindowBudget('source', 64_000);
    const observed: string[] = [];
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
      if (typeof args[1] === 'string' && args[1].includes('"budgets"') && args[1].includes('64000')) {
        const record = JSON.parse(fs.readFileSync(receiptFile(root), 'utf8'));
        observed.push(record.reservation.state);
        assert.equal(f.isolation.pending(f.target), record.reservation.execution);
      }
      return write(...args);
    });
    assert.equal((await f.requests.run(forkRequest, f.ports)).outcome, 'history-handoff');
    assert.deepEqual(observed, ['effect']);
    assert.equal(fs.existsSync(f.calls), false);
  } finally { await f.close(); }
});

test('durable publication redoes an interrupted rename on a volume without directory sync', async t => {
  const root = temp(t);
  const file = receiptFile(root);
  const directory = path.dirname(file);
  fs.mkdirSync(directory);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === root && args[1] === 'r') throw Object.assign(new Error('directory sync unavailable'), { code: 'EISDIR' });
    return open(...args);
  });
  const record = { version: 1 as const, phase: 'preparing' as const, childId: 'child', fingerprint: 'fingerprint' };
  let publication = new ForkReceiptPublication(directory);
  try {
    publication.save(file, record, () => {});
    const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('interrupted rename'); });
    assert.throws(() => publication.save(file, { ...record, phase: 'native-write' }, () => {}), /interrupted rename/);
    rename.mock.restore();
    assert.throws(() => publication.assertReadable(file), /reconciliation/);
    publication.close();
    publication = new ForkReceiptPublication(directory);
    await publication.recover(() => {});
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).phase, 'native-write');
    fs.writeFileSync(file, '{');
    await publication.recover(() => {});
    assert.throws(() => publication.assertReadable(file), /reconciliation/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  } finally { publication.close(); }
});

test('legacy Desktop handoff never redispatches the SDK or target grant in the succeeding Host', async t => {
  const root = temp(t);
  for (const stage of ['reserve', 'desktop', 'reopen']) {
    await interrupt(root, stage, 'fork-receipt-handoff.ts', 0);
  }
});

test('status racing first publication observes either side of the rename', async t => {
  const root = temp(t);
  const f = await openForkFixture(root);
  const file = receiptFile(root);
  const absent = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const execute = Promise.withResolvers<void>();
  const open = fs.promises.open;
  let intercept = true;
  const read = t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] !== file || !intercept) return open(...args);
    intercept = false;
    try { return await open(...args); }
    catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
      absent.resolve();
      await deliver.promise;
      throw error;
    }
  });
  f.ports.enqueue = async work => { queued.resolve(); await execute.promise; return work(); };
  const reading = f.requests.run(status, f.ports);
  await absent.promise;
  const creating = f.requests.run(forkRequest, f.ports);
  try {
    await queued.promise;
    deliver.resolve();
    assert.ok(['not-sent', 'pending'].includes((await reading).state));
  } finally {
    read.mock.restore();
    deliver.resolve();
    execute.resolve();
    await creating;
    await f.close();
  }
});

test('shared fork releases its child grant only while the original writer is current', async t => {
  for (const revoke of [true, false]) {
    const f = await openForkFixture(temp(t));
    try {
      f.raw.exec("UPDATE sessions SET agent_device_id = 'device-b'");
      let current = true;
      let queries = 0;
      const released: unknown[][] = [];
      const peer = providerShareHostPeer('share', 'device-b');
      const unexpected = async (): Promise<never> => { throw new Error('unexpected local SDK'); };
      const sharedTask: ForkOrchestrationPorts['sharedTask'] = {
        authorizeHistory: async () => ({ target: peer, direct: true }),
        authorizeExecutor: async (_owner, _child, _kind, _model, _device, checkRelease) => {
          assert.equal(typeof checkRelease, 'function');
          return { target: peer, direct: true, generation: 'child-grant' };
        },
        invoke: async () => { queries++; current = !revoke; throw new Error('capabilities unavailable'); },
        release: async (...args) => { released.push(args); },
      };
      const fork = createForkOrchestration({
        getMaker: () => ({ forkSdkSession: unexpected }), resolveHandoffWindow: async () => null, sharedTask,
      });
      let childId = '';
      const bind = f.ports.bindExecution;
      const receipt = await f.requests.run(forkRequest, {
        ...f.ports,
        assertWrite: () => assert.ok(current, 'retired admission'),
        bindExecution(child, execution) {
          childId = child;
          return { ...bind(child, execution), fork: fork.forkSessionAtMessage };
        },
      });
      assert.equal(receipt.state, 'unknown');
      assert.equal(queries, 1);
      assert.deepEqual(released.map(args => args.slice(0, 3)), revoke ? [] : [['device-b', childId, 'child-grant']]);
      if (!revoke) {
        const preSend = released[0]![3];
        current = false;
        assert.throws(() => (preSend as () => void)(), /retired admission/);
      }
    } finally { await f.close(); }
  }
});
