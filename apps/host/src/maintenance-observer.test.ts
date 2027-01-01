import { createServer, type AddressInfo, type Socket } from 'node:net';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { syncPublishedMaintenanceLedger } from './maintenanceLedgerSyncCore.js';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceGeneration,
  type MaintenanceMachine,
} from './maintenance-exit-proof.ts';
import { createFixedMaintenanceControl } from './maintenance-control.ts';
import { createMaintenanceSpawn, createMaintenanceWriterCheck, type BoundReceipt } from './maintenance-launch.ts';
import { hasLaunchClaimExited } from './maintenance-launch-claim.ts';
import { confirmMaintenanceGate } from './maintenance-release.ts';
import { createObservedRegistration, prepareTreeObservation, proveColdStartExit, publishObservedExit, reconcileMaintenanceExit, registerObservedReceipt } from './maintenance-observer.ts';
import { createRebootRecoveryEvidence, readOsBootIdentity, readOsMachineIdentity } from './agent/wave4/maintenanceBootIdentityCore.ts';
import type { MaintenanceTarget } from './maintenance-restart.ts';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureBackgroundHost } from './background.mjs';
import { readDesktopProcessIdentity } from '../../desktop/src/main/desktopProcessIdentity.js';
import { withWorkspaceMaintenanceReceipt } from '../../desktop/src/main/workspace-migration/service.js';
import { createHostServer } from './server.mjs';

const machine = { machineId: 'test-machine', bootId: 'same-boot' };
const token = 'maintenance-v1:private-registrar-token';
const NEVER_ALLOCATED_PID = 2 ** 22 + 1;
const root = { pid: NEVER_ALLOCATED_PID, startedAtMs: 100, executablePath: '/verified/host', instanceId: 'root-instance' };
const next = { ...root, startedAtMs: 102, instanceId: 'new-instance' };
const first: MaintenanceTarget = {
  receipt: { receiptId: 'ef7040e1-cc1a-4a02-83da-a5bc4dc484ef', ownerId: 'owner', profileIdentity: 'volume:file', botId: 'companion', registrar: root },
  host: root, ownerGeneration: 3,
};
const second = { ...first, host: next, ownerGeneration: 1 };

function parkedChild(pid: number, observerId: string, resume: () => void) {
  const events = new EventEmitter();
  return Object.assign(events, {
    pid, connected: true, exitCode: null, signalCode: null, unref() {}, disconnect() {},
    send(permit: string, done: () => void) {
      if (permit === 'prepare') events.emit('message', observerId);
      else { assert.equal(permit, observerId); resume(); }
      done();
    },
  }) as unknown as ChildProcess;
}

function observe() {
  const observation = prepareTreeObservation();
  observation.bindSuspended({
    observerId: observation.observerId, rootMember: 0, host: root, resume() {}, abandonSuspended() {},
  });
  assert.ok(observation.receive({ sequence: 1, type: 'created', parent: 0, member: 1 }));
  return observation;
}

async function fixture(t: TestContext, endpoint = async () => false) {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-proof-')));
  const reopen = () => createMaintenanceEvidenceStore(directory, async () => {});
  const store = reopen();
  const observation = observe();
  let retirement: Promise<boolean> | undefined;
  t.after(async () => {
    observation.lost();
    await retirement;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const register = createObservedRegistration({ store, observation, machine, owner: first.receipt,
    currentHost: () => first, waitForEndpointRevocation: endpoint, trackRetirement(_stamp, result) { retirement = result; }, assertCompatibleWriters() {} });
  await register({ id: first.receipt.receiptId, botId: first.receipt.botId, pid: root.pid, processIdentity: root, processToken: token });
  const { stamp } = await store.load(first, machine);
  return { store, directory, reopen, observation, stamp, retirement };
}

async function writeJournal(directory: string, target: MaintenanceTarget, phase: string, registrarToken = token) {
  await fs.mkdir(join(directory, 'workspace-migrations'), { recursive: true });
  const { receipt } = target;
  await fs.writeFile(join(directory, 'workspace-migrations', createHash('sha256').update(receipt.botId).digest('hex') + '.json'),
    JSON.stringify({ version: 1, id: receipt.receiptId, botId: receipt.botId, target: directory,
      sourceIdentity: 'original', parentIdentity: 'parent', phase, pid: receipt.registrar.pid, processIdentity: receipt.registrar,
      processToken: registrarToken }));
}

async function writeOriginalReceipt(directory: string, registrarToken: string) {
  await fs.mkdir(join(directory, 'workspace-migrations'), { recursive: true });
  const { receipt } = first;
  await fs.writeFile(join(directory, 'workspace-migrations', createHash('sha256').update(receipt.botId).digest('hex') + '.json'),
    JSON.stringify({ version: 1, id: receipt.receiptId, botId: receipt.botId, target: directory,
      sourceIdentity: 'original', parentIdentity: 'parent', phase: 'pending', pid: root.pid, processIdentity: root, processToken: registrarToken }));
}

const revoked = { verifyEndpointRevoked: async () => true };

test('ordinary exit after registration preserves early descendants and permits one same-boot successor', async t => {
  const gate = Promise.withResolvers<boolean>();
  const { directory, reopen, observation, stamp, retirement } = await fixture(t, () => gate.promise);
  const store = reopen();
  const bound = new Map<string, BoundReceipt>();
  let resumed = 0;
  let spawns = 0;
  const maintenanceSpawn = createMaintenanceSpawn({
    store, ownerRoot: directory, hasExited: async () => true, machine, prior: [{ target: first, stamp }], ownerGeneration: () => second.ownerGeneration,
    async armAtCreatorGate(_command, _args, _opts, obs) {
      spawns++;
      const child = parkedChild(next.pid, obs.observerId, () => { resumed++; });
      return { child, tree: { observerId: obs.observerId, rootMember: 0, host: next } };
    },
    waitForEndpointRevocation: async () => false,
    onObservedHost() {},
    onBound(binding) { bound.set(first.receipt.receiptId, binding); },
  });
  const open = () => ensureBackgroundHost({ profile: directory, cwd: directory, command: '/fixture', args: [] }, {
    maintenanceSpawn, existingHost: async () => resumed ? { pid: next.pid, instanceId: next.instanceId } : null,
  });

  assert.ok(observation.receive({ sequence: 2, type: 'exited', member: 0 }));
  await assert.rejects(open, /tree still unverified/);
  await assert.rejects(publishObservedExit(store, first, machine, stamp, observation, revoked), /Incomplete/);
  assert.equal(spawns, 0);
  const writer = createMaintenanceWriterCheck(store, machine, id => bound.get(id));
  const receipt = { id: first.receipt.receiptId, pid: root.pid, botId: first.receipt.botId, processIdentity: root, processToken: token };
  await assert.rejects(writer(receipt), /Missing writer/);
  assert.ok(observation.receive({ sequence: 3, type: 'exited', member: 1 }));
  assert.ok(observation.receive({ sequence: 4, type: 'sealed' }));
  await assert.rejects(publishObservedExit(store, first, machine, stamp, observation, { verifyEndpointRevoked: async () => false }));
  gate.resolve(true);
  assert.equal(await retirement, true);
  await writeOriginalReceipt(directory, 'maintenance-v1:wrong-registrar');
  await assert.rejects(open, /registrar changed/);
  assert.equal(spawns, 0);
  await writeOriginalReceipt(directory, token);
  assert.equal((await open()).started, true);
  await writer(receipt);
  await assert.rejects(writer({ ...receipt, processToken: 'old' }));
  await assert.rejects(writer({ ...receipt, botId: 'replacement' }));
  assert.equal((await open()).started, false);
  assert.equal(resumed, 1);
  await assert.rejects(store.requireExit(stamp));
  await assert.rejects(publishObservedExit(store, first, machine, stamp, observation, revoked));
  const bytes = await fs.readFile(join(directory, 'maintenance-generations.json'), 'utf8');
  assert.ok(!bytes.includes(token) && !bytes.includes(root.executablePath));
});

test('ordinary launcher arms coverage before the first Host runs and never binds pending work it cannot prove, leaving ledger and journal untouched', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-proof-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createMaintenanceEvidenceStore(directory, async () => {});
  let observation: ReturnType<typeof prepareTreeObservation> | undefined;
  const events: string[] = [];
  const launch = createMaintenanceSpawn({
    store, ownerRoot: directory, hasExited: async () => true, machine, prior: [], ownerGeneration: () => 3,
    async armAtCreatorGate(_command, _args, _opts, obs) {
      events.push('armed');
      return {
        child: parkedChild(root.pid, obs.observerId, () => {
          assert.equal(observation, obs);
          events.push('running');
          obs.receive({ type: 'created', sequence: 1, parent: 0, member: 1 });
        }),
        tree: { observerId: obs.observerId, rootMember: 0, host: root },
      };
    },
    onObservedHost(_host, obs) { observation = obs; events.push('bound'); },
    waitForEndpointRevocation: async () => true, onBound() { assert.fail('no prior receipt'); },
  });
  await launch('/fixture', [], {}, { profile: directory, inspect: async () => null, timeoutMs: 3000 });
  assert.deepEqual(events, ['armed', 'bound', 'running']);
  assert.ok(observation);
  await registerObservedReceipt(store, observation, first, machine, token);
  await writeOriginalReceipt(directory, token);
  const ledgerFile = join(directory, 'maintenance-generations.json');
  const ledger = await fs.readFile(ledgerFile);
  const journal = await fs.readdir(join(directory, 'workspace-migrations'));
  await launch('/fixture', [], {}, { profile: directory, inspect: async () => null, timeoutMs: 3000 });
  assert.deepEqual(await fs.readFile(ledgerFile), ledger);
  await fs.unlink(ledgerFile);
  await launch('/fixture', [], {}, { profile: directory, inspect: async () => null, timeoutMs: 3000 });
  assert.deepEqual(await fs.readdir(join(directory, 'workspace-migrations')), journal);
  await assert.rejects(fs.readFile(ledgerFile), { code: 'ENOENT' });
  assert.deepEqual(events, ['armed', 'bound', 'running', 'armed', 'bound', 'running', 'armed', 'bound', 'running']);
});

test('a cold start rebinds proven live leftovers to the new Host, retires only settled proven ones, and keeps every unproven or unmatched record byte for byte', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-proof-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createMaintenanceEvidenceStore(directory, async () => {});
  const observation = observe();
  t.after(() => observation.lost());
  const variant = (receiptId: string, botId: string): MaintenanceTarget => ({ ...first, receipt: { ...first.receipt, receiptId, botId } });
  const proven = variant('0c0a7a8e-52f4-4a4e-9a55-0f3f1f1d2b10', 'companion-proven');
  const settled = variant('1d1b8b9f-63a5-4b5f-8b66-1a4a2a2e3c21', 'companion-settled');
  const orphaned = variant('2e2c9cab-74b6-4c6a-9c77-2b5b3b3f4d32', 'companion-orphaned');
  await registerObservedReceipt(store, observation, first, machine, token);
  for (const target of [proven, settled, orphaned]) {
    await store.seal(await registerObservedReceipt(store, observation, target, machine, token), 'observed');
  }
  await writeJournal(directory, first, 'pending');
  await writeJournal(directory, proven, 'copying');
  await writeJournal(directory, settled, 'completed');
  const ledgerFile = join(directory, 'maintenance-generations.json');
  const ledgerOf = async () => JSON.parse(await fs.readFile(ledgerFile, 'utf8')) as Record<string, { receiptId: string; exit: string; predecessor: string | null; stamp: { hostInstance: string; generation: string } }>;
  const byId = async (id: string) => Object.values(await ledgerOf()).find(record => record.receiptId === id)!;
  const before = await fs.readFile(ledgerFile);
  const events: { kind: string; exit: string; receipt: string }[] = [];
  const bound: BoundReceipt[] = [];
  let failLaunch = true;
  const spawn = (current: typeof machine & { bootStartedAtMs?: number }, host = next, coldStart = true) => createMaintenanceSpawn({
    store, ownerRoot: directory, hasExited: async () => true, machine: current, prior: [], ownerGeneration: () => 5,
    ...(coldStart ? { coldStart: {
      prove: proveColdStartExit(current, createRebootRecoveryEvidence(current)),
      owner: () => first.receipt,
      hostExecutables: [],
      retired(receipts) { events.push(...receipts.map(entry => ({ kind: 'retired', ...entry }))); },
      recovered(receipts) { events.push(...receipts.map(entry => ({ kind: 'recovered', ...entry }))); },
      held(receipts) { events.push(...receipts.map(entry => ({ kind: 'held', ...entry }))); },
    } } : {}),
    async armAtCreatorGate(_command, _args, _opts, obs) {
      if (failLaunch) throw new Error('profile is busy');
      return { child: parkedChild(host.pid, obs.observerId, () => {}), tree: { observerId: obs.observerId, rootMember: 0, host } };
    },
    onObservedHost() {}, waitForEndpointRevocation: async () => true, onBound(item) { bound.push(item); },
  });
  const context = { profile: directory, inspect: async () => null, timeoutMs: 3000 };
  const kinds = () => events.map(event => event.kind + ':' + event.exit).sort();
  await assert.rejects(spawn(machine)('/fixture', [], {}, context), /profile is busy/);
  assert.deepEqual(await fs.readFile(ledgerFile), before);
  assert.deepEqual([events, bound], [[], []]);
  failLaunch = false;
  await spawn(machine, next, false)('/fixture', [], {}, context);
  assert.deepEqual(await fs.readFile(ledgerFile), before);
  assert.deepEqual([events, bound], [[], []]);
  const firstBefore = await byId(first.receipt.receiptId);
  const orphanedBefore = await byId(orphaned.receipt.receiptId);
  await spawn(machine)('/fixture', [], {}, context);
  assert.deepEqual(kinds(), ['held:observed', 'held:pending', 'recovered:observed', 'retired:observed']);
  assert.deepEqual(bound.map(item => [item.target.receipt.receiptId, item.target.host.instanceId, item.target.ownerGeneration]),
    [[proven.receipt.receiptId, next.instanceId, 5]]);
  const rebound = await byId(proven.receipt.receiptId);
  assert.equal(rebound.exit, 'pending');
  assert.equal(rebound.stamp.hostInstance, next.instanceId);
  assert.equal(rebound.stamp.generation, bound[0]!.stamp.generation);
  assert.ok(rebound.predecessor);
  assert.equal(await byId(settled.receipt.receiptId), undefined);
  assert.deepEqual(await byId(first.receipt.receiptId), firstBefore);
  assert.deepEqual(await byId(orphaned.receipt.receiptId), orphanedBefore);
  await assert.rejects(store.requireExit(bound[0]!.stamp), /still unverified/);

  const heldBytes = await fs.readFile(ledgerFile);
  const rebooted = { ...machine, bootId: 'next-boot', bootStartedAtMs: next.startedAtMs + 60_000 };
  const later = { ...next, pid: 43, startedAtMs: next.startedAtMs + 120_000, instanceId: 'later-instance' };
  for (const current of [
    { ...rebooted, machineId: 'other-machine' },
    { ...rebooted, bootStartedAtMs: undefined },
    { ...rebooted, bootStartedAtMs: root.startedAtMs - 1 },
    { ...rebooted, bootStartedAtMs: next.startedAtMs + 500 },
  ]) {
    events.length = 0;
    await spawn(current, later)('/fixture', [], {}, context);
    assert.deepEqual(await fs.readFile(ledgerFile), heldBytes);
    assert.deepEqual(kinds(), ['held:observed', 'held:pending', 'held:pending']);
  }
  events.length = 0;
  bound.length = 0;
  await spawn(rebooted, later)('/fixture', [], {}, context);
  assert.deepEqual(kinds(), ['held:observed', 'recovered:full-boot', 'recovered:full-boot']);
  assert.deepEqual(bound.map(item => item.target.receipt.receiptId).sort(), [first.receipt.receiptId, proven.receipt.receiptId].sort());
  assert.ok(bound.every(item => item.target.host.instanceId === later.instanceId));
  assert.deepEqual(await byId(orphaned.receipt.receiptId), orphanedBefore);
  for (const event of events) assert.match(event.receipt, /^[a-f0-9]{64}$/);
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes(root.executablePath) && !serialized.includes(token) && !serialized.includes(first.receipt.receiptId));
});

test('the cold-start boot proof only trusts well-formed kernel boot and machine identities that stay stable on this machine', () => {
  const uuid = '3f8b2a1c-55d4-4b7e-9c1e-0a6b7d2e4f11';
  assert.equal(readOsBootIdentity('linux', { readLinux: () => `${uuid.toUpperCase()}\n` }), uuid);
  assert.equal(readOsBootIdentity('darwin', { readDarwin: () => `${uuid}\n` }), uuid);
  for (const raw of ['', 'boot', '../../etc', `${uuid} extra`]) {
    assert.equal(readOsBootIdentity('linux', { readLinux: () => raw }), null);
  }
  assert.equal(readOsBootIdentity('darwin', { readDarwin: () => { throw new Error('sysctl missing'); } }), null);
  assert.equal(readOsBootIdentity('win32'), null);
  assert.equal(readOsMachineIdentity('linux', { readLinux: () => 'ABCDEF0123456789ABCDEF0123456789\n' }), 'abcdef0123456789abcdef0123456789');
  assert.equal(readOsMachineIdentity('darwin', { readDarwin: () => `  "IOPlatformUUID" = "${uuid.toUpperCase()}"\n` }), uuid);
  assert.equal(readOsMachineIdentity('darwin', { readDarwin: () => '"IOPlatformSerialNumber" = "X"' }), null);
  assert.equal(readOsMachineIdentity('linux', { readLinux: () => '' }), null);
  assert.equal(readOsMachineIdentity('win32'), null);
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const current = readOsBootIdentity();
    assert.ok(current);
    assert.equal(readOsBootIdentity(), current);
    const host = readOsMachineIdentity();
    assert.ok(host);
    assert.equal(readOsMachineIdentity(), host);
  }
});

test('gaps, a reused birth identity and premature sealing make an observer unusable', async t => {
  const { store, stamp } = await fixture(t);
  for (const event of [
    { sequence: 4, type: 'exited', member: 0 },
    { sequence: 2, type: 'exited', member: 99 },
    { sequence: 2, type: 'created', parent: 0, member: 1 },
    { sequence: 2, type: 'created', parent: 99, member: 2 },
    { sequence: 2, type: 'sealed' },
  ] as const) {
    const obs = observe();
    assert.equal(obs.receive(event), false);
    assert.equal(obs.live, false);
    assert.equal(obs.receive({ sequence: 2, type: 'exited', member: 1 }), false);
    await assert.rejects(publishObservedExit(store, first, machine, stamp, obs, revoked));
  }
  await assert.rejects(store.requireExit(stamp));
});

test('independent proof is scoped to the original group, generation, machine and boot', async t => {
  const { store, stamp } = await fixture(t);
  const empty = { generation: stamp.generation, constrainedFromBirth: true, sealedToNewMembers: true, members: 0 };
  let bootCalls = 0;
  const boot = async () => { bootCalls++; return null; };
  for (const change of [{ members: 1 }, { constrainedFromBirth: false }, { sealedToNewMembers: false }, { generation: 'wrong' }]) {
    await assert.rejects(reconcileMaintenanceExit(store, first, machine, { group: async () => ({ ...empty, ...change }), boot }));
  }
  await assert.rejects(reconcileMaintenanceExit(store, first, { ...machine, machineId: 'other' }, { group: async () => empty, boot }));
  assert.equal(bootCalls, 0);
  await store.requirePending(stamp, first);
  await reconcileMaintenanceExit(store, first, machine, { group: async () => empty, boot });
  assert.equal((await store.load(first, machine)).exit, 'sealed-group');
  await assert.rejects(reconcileMaintenanceExit(store, first, { ...machine, machineId: 'other' }, { group: async () => empty, boot }));
  assert.equal(bootCalls, 0);
});

test('double force quit with no independent proof permits only a verified full reboot of the original machine', async t => {
  const { store, stamp, reopen } = await fixture(t);
  const boot = { generation: stamp.generation, bothForceQuit: true, observationIrrecoverable: true, confirmedFullBoot: true };
  const group = async () => null;
  const restarted = { ...machine, bootId: 'second-boot' };
  await assert.rejects(reconcileMaintenanceExit(reopen(), first, machine, { group, boot: async () => boot }));
  await assert.rejects(reconcileMaintenanceExit(reopen(), first, { ...machine, bootId: '' }, { group, boot: async () => boot }));
  for (const change of [{ bothForceQuit: false }, { observationIrrecoverable: false }, { confirmedFullBoot: false }, { generation: 'wrong' }]) {
    await assert.rejects(reconcileMaintenanceExit(reopen(), first, restarted, { group, boot: async () => ({ ...boot, ...change }) }));
  }
  await assert.rejects(store.requireExit(stamp));
  await reconcileMaintenanceExit(reopen(), first, restarted, { group, boot: async () => boot });
  await store.requireExit(stamp);
});

test('two launchers cannot both publish the next generation, or reuse a stale observer', async t => {
  const { observation, store, stamp, reopen } = await fixture(t);
  observation.receive({ sequence: 2, type: 'exited', member: 1 });
  observation.receive({ sequence: 3, type: 'exited', member: 0 });
  observation.receive({ sequence: 4, type: 'sealed' });
  await publishObservedExit(store, first, machine, stamp, observation, revoked);
  const gate = Promise.withResolvers<void>();
  const contenders = [store, reopen()].map(actor => gate.promise.then(() =>
    actor.launchSuccessors([{ stamp, target: first }], machine, bind => bind(second.host, second.ownerGeneration, randomUUID()))));
  gate.resolve();
  const results = await Promise.allSettled(contenders);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  await assert.rejects(store.requireExit(stamp));
  await assert.rejects(store.seal(stamp, 'observed'));
});

test('a fresh launcher in another process cannot start until proof is on disk', { timeout: 15000 }, async t => {
  const { store, directory, stamp, observation } = await fixture(t);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../scripts/maintenance-proof-probe.ts', import.meta.url))], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => { child.disconnect?.(); });
  const query = () => new Promise<string>((resolve, reject) => {
    const onExit = () => { child.off('message', onMessage); reject(new Error('Probe exited')); };
    const onMessage = (result: unknown) => { child.off('exit', onExit); resolve(String(result)); };
    child.once('message', onMessage);
    child.once('exit', onExit);
    child.send({ directory, stamp });
  });
  observation.receive({ sequence: 2, type: 'exited', member: 0 });
  assert.equal(await query(), 'deferred');
  observation.receive({ sequence: 3, type: 'exited', member: 1 });
  observation.receive({ sequence: 4, type: 'sealed' });
  await publishObservedExit(store, first, machine, stamp, observation, revoked);
  assert.equal(await query(), 'verified');
});

test('handover checks every paired receipt before spawn and publishes their successor identities together', async t => {
  const { store, observation, stamp } = await fixture(t);
  const other = { ...first, receipt: { ...first.receipt, receiptId: randomUUID(), botId: 'second-companion' } };
  const paired = await registerObservedReceipt(store, observation, other, machine, token);
  observation.receive({ sequence: 2, type: 'exited', member: 1 });
  observation.receive({ sequence: 3, type: 'exited', member: 0 });
  observation.receive({ sequence: 4, type: 'sealed' });
  await publishObservedExit(store, first, machine, stamp, observation, revoked);
  let dispatches = 0;
  const launch: Parameters<typeof store.launchSuccessors>[2] = bind => {
    dispatches++;
    return bind(next, 1, randomUUID());
  };
  const requests = [{ target: first, stamp }, { target: other, stamp: paired }];
  const orphan = { ...first, receipt: { ...first.receipt, receiptId: randomUUID() } };
  const unpaired = await store.register(orphan, machine, observation.observerId, token);
  const candidates = await store.listObserverReceipts(observation.observerId);
  assert.equal(candidates.length, 3);
  assert.equal(await store.discardUnpublished(stamp, () => false), false);
  assert.equal(await store.discardUnpublished(unpaired, (id, botId) => id === orphan.receipt.receiptId && botId === orphan.receipt.botId), true);
  await assert.rejects(store.launchSuccessors(requests.slice(0, 1), machine, launch), /Incomplete/);
  await assert.rejects(store.launchSuccessors(requests, machine, launch), /unverified/);
  assert.equal(dispatches, 0);
  await publishObservedExit(store, other, machine, paired, observation, revoked);
  await store.launchSuccessors(requests, machine, launch);
  assert.equal(dispatches, 1);
  for (const { target, stamp: previous } of requests) {
    const successor = { ...target, host: next, ownerGeneration: 1 };
    const record = await store.load(successor, machine);
    assert.equal(record.predecessor, previous.generation);
    await store.requireWriter(record.stamp, successor, machine, token);
  }
});

test('missing, corrupted or linked records do not authorize a cold launch', async t => {
  const { directory, stamp, store } = await fixture(t);
  const filename = join(directory, 'maintenance-generations.json');
  const bytes = await fs.readFile(filename);
  await store.seal(stamp, 'observed');
  const unsynced = createMaintenanceEvidenceStore(directory, async () => {}, async () => { throw new Error('Directory flush unavailable'); });
  await assert.rejects(unsynced.requireExit(stamp), /Directory flush/);
  await store.requireExit(stamp);
  await fs.writeFile(filename, '{');
  await assert.rejects(store.requireExit(stamp));
  await fs.unlink(filename);
  await assert.rejects(store.requireExit(stamp));
  await fs.writeFile(join(directory, 'foreign'), bytes);
  await fs.link(join(directory, 'foreign'), filename);
  await assert.rejects(store.requirePending(stamp, first));
});

test('fixed control consumes one verified receipt on finish or early close and cannot cancel a replacement', async t => {
  const { store, stamp } = await fixture(t);
  let allowed = true;
  let stops = 0;
  let now = 0;
  let target = first;
  const control = createFixedMaintenanceControl({ store,
    withVerifiedReceipt: (_receiptId, act) => act(stamp, () => ({
      target, check: { phase: 'pending', activity: 'drained', admissionClosed: true, writableControl: true },
    })),
    stopThisInstance() { stops++; },
  }, () => now);
  const response = Object.assign(new EventEmitter(), { destroyed: false });
  const invoke = (action: string, ticket?: string) => control({ action, ticket, receiptId: first.receipt.receiptId },
    root.instanceId, response, () => allowed, onCommitted => onCommitted());
  const prepared = await invoke('prepare');
  const ticket = prepared?.body.ticket;
  assert.ok(ticket);
  assert.equal((await invoke('prepare'))?.body.ticket, ticket);
  allowed = false;
  assert.equal(await invoke('commit', ticket), null);
  allowed = true;
  target = second;
  assert.equal(await invoke('cancel', ticket), null);
  target = first;
  assert.equal(await invoke('commit', 'wrong-ticket'), null);
  now = 15_001;
  assert.equal(await invoke('commit', ticket), null);
  assert.equal((await invoke('status', ticket))?.body.phase, 'deferred');
  const fresh = (await invoke('prepare'))?.body.ticket;
  assert.notEqual(fresh, ticket);
  assert.equal((await invoke('commit', fresh))?.status, 202);
  response.emit('close');
  assert.equal(stops, 1);
  response.emit('finish');
  assert.equal(await invoke('commit', ticket), null);
  assert.equal(stops, 1);
});

test('two first launchers waiting before endpoint publication arm and resume exactly one instance', { timeout: 10000 }, async t => {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-proof-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bothWaiting = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  let arms = 0, resumes = 0, waiting = 0;
  let ready = false;
  let advertised = root.instanceId;
  const open = () => ensureBackgroundHost({ profile: directory, cwd: directory, command: '/fixture', args: [] }, {
    existingHost: async () => ready ? { pid: root.pid, instanceId: advertised } : null,
    wait: async () => { if (++waiting === 2) bothWaiting.resolve(); await publish.promise; },
    maintenanceSpawn: createMaintenanceSpawn({
      store: createMaintenanceEvidenceStore(directory, async () => {}), ownerRoot: directory, hasExited: async () => false, machine, prior: [],
      ownerGeneration: () => 1, waitForEndpointRevocation: async () => false,
      onObservedHost() {}, onBound() {},
      async armAtCreatorGate(_command, _args, _opts, obs) {
        const host = { ...root, pid: root.pid + arms, instanceId: arms ? 'duplicate' : root.instanceId };
        arms++;
        return { child: parkedChild(host.pid, obs.observerId, () => { resumes++; }),
          tree: { observerId: obs.observerId, rootMember: 0, host } };
      },
    }),
  });
  const results = Promise.all([open(), open()]);
  await bothWaiting.promise;
  ready = true;
  publish.resolve();
  const endpoints = await results;
  assert.deepEqual(endpoints.map(x => x.started).sort(), [false, true]);
  assert.ok(endpoints.every(x => x.instanceId === root.instanceId && x.pid === root.pid));
  assert.deepEqual({ arms, resumes }, { arms: 1, resumes: 1 });
  advertised = 'different-instance-at-the-same-pid';
  await assert.rejects(open, /differs from claimed/);
  assert.equal(arms, 1);
});

test('loopback maintenance commit agrees with the stop count across receipt lock release', { timeout: 10000 }, async t => {
  const { store, stamp, directory } = await fixture(t);
  await writeOriginalReceipt(directory, token);
  let generation = 1, stops = 0;
  let turn: 'failure' | 'before' | 'after' | undefined;
  const releasing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let now = 0;
  const control = createFixedMaintenanceControl({ store,
    withVerifiedReceipt(id, act) {
      return withWorkspaceMaintenanceReceipt(directory, first.receipt.botId, id, async () => {
        if (turn === 'failure') throw new Error('Receipt unavailable');
        if (turn === 'before') generation++;
        const reply = await act(stamp, () => ({ target: { ...first, ownerGeneration: generation }, check: {
          phase: 'pending', activity: 'drained', admissionClosed: true, writableControl: true,
        } }));
        if (turn === 'after') { releasing.resolve(); await release.promise; }
        return reply;
      }).finally(() => { if (turn === 'after') released.resolve(); });
    },
    stopThisInstance() { stops++; },
  }, () => now);
  const server = createHostServer({ token, instanceId: root.instanceId, probe: () => ({}), maintenanceControl: control,
    readOwnerStamp: () => ({ dataOwnerId: first.receipt.ownerId, ownerGeneration: generation }) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const post = async (action: string, ticket?: string) => {
    const result = await fetch('http://127.0.0.1:' + address.port + '/control/maintenance-restart', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': root.instanceId },
      body: JSON.stringify({ action, receiptId: first.receipt.receiptId, ticket }),
    });
    return { status: result.status, body: await result.json() };
  };
  const prepared = await post('prepare');
  assert.equal(prepared.status, 200);
  turn = 'failure';
  assert.deepEqual([(await post('commit', prepared.body.ticket)).status, stops], [500, 0]);
  turn = 'before';
  assert.deepEqual([(await post('commit', prepared.body.ticket)).status, stops], [409, 0]);
  turn = undefined;
  assert.equal((await post('commit', prepared.body.ticket)).status, 409);
  now = 15001;
  const fresh = await post('prepare');
  assert.equal(fresh.status, 200);
  turn = 'after';
  const pending = post('commit', fresh.body.ticket);
  await releasing.promise;
  generation++;
  release.resolve();
  const accepted = await pending;
  await released.promise;
  assert.deepEqual([accepted.status, stops], [202, 1]);
  assert.deepEqual(accepted.body, { accepted: true });
});

test('creator killed after a durable claim loses only its parked child and two reopeners reach one successor', { timeout: 35_000 }, async t => {
  const profile = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-proof-')));
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port.toString();
  const launchers: ChildProcess[] = [];
  t.after(async () => {
    for (const child of launchers) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(profile, { recursive: true, force: true });
  });
  const start = (mode: string) => {
    const child = fork(fileURLToPath(new URL('../scripts/maintenance-launch-probe.ts', import.meta.url)), [mode, profile, port], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    launchers.push(child);
    const exit = once(child, 'exit');
    const result = Promise.race([once(child, 'message').then(([message]) => message),
      exit.then(() => { throw new Error('Launcher exited before its reply'); })]);
    return { child, result, exit };
  };
  const readDiagnostic = async (name: string) => {
    try { return await fs.readFile(join(profile, name), 'utf8'); }
    catch (error) { return `<${(error as NodeJS.ErrnoException).code ?? 'ERR'}>`; }
  };
  const readPidHolder = async (pid: number) => {
    let signal = 'alive';
    try { process.kill(pid, 0); }
    catch (error) { signal = (error as NodeJS.ErrnoException).code ?? 'ERR'; }
    const identity = await readDesktopProcessIdentity(pid);
    return { signal, startedAtMs: identity?.startedAtMs ?? null, executable: identity ? basename(identity.executablePath) : null };
  };
  let originalPid: number | undefined;
  let creatorPid: number | undefined;
  let successorPid: number | undefined;
  try {
    const parkedConnection = once(server, 'connection');
    const creator = start('crash');
    creatorPid = creator.child.pid;
    const original = await creator.result;
    originalPid = original.pid;
    const claim = JSON.parse(await fs.readFile(join(profile, 'host-maintenance-launch.json'), 'utf8'));
    assert.deepEqual(claim, { instanceId: original.instanceId, startedAtMs: original.startedAtMs, pid: original.pid });
    assert.equal(await fs.readFile(join(profile, 'probe-events'), 'utf8'), 'arm\n');
    const [parkedSocket] = await parkedConnection as [Socket];
    parkedSocket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    creator.child.kill('SIGKILL');
    await creator.exit;
    while (true) {
      try {
        process.kill(original.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') break;
        throw error;
      }
      // real-wait: The detached Host is a grandchild whose exit event the test cannot observe.
      await delay(20, undefined, { signal: t.signal });
    }
    const successor = start('open');
    successorPid = successor.child.pid;
    const ready = await successor.result;
    assert.ok(ready.started && ready.instanceId !== original.instanceId);
    await successor.exit;
    const joiner = start('open');
    const joined = await joiner.result;
    await joiner.exit;
    assert.deepEqual([joined.started, joined.instanceId, joined.pid], [false, ready.instanceId, ready.pid]);
    assert.equal(await fs.readFile(join(profile, 'probe-events'), 'utf8'), 'arm\narm\nresume\n');
  } catch (error) {
    t.diagnostic(JSON.stringify({
      creatorPid,
      originalPid,
      successorPid,
      probeEvents: await readDiagnostic('probe-events'),
      claim: await readDiagnostic('host-maintenance-launch.json'),
      ready: await readDiagnostic('probe-ready'),
      launchLock: await readDiagnostic('host-maintenance-launch.json.lock'),
      creatorPidHolder: creatorPid ? await readPidHolder(creatorPid) : null,
    }));
    throw error;
  }
});

test('a live unrelated process reusing a dead claim pid does not block the successor launcher', { timeout: 25_000 }, async t => {
  const profile = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-pid-reuse-')));
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port.toString();
  const unrelated = spawn(
    process.execPath,
    ['-e', 'process.stdin.resume(); process.stdin.once("end", () => process.exit(0)); setTimeout(() => process.exit(0), 60_000);'],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  const launchers: ChildProcess[] = [];
  t.after(async () => {
    if (unrelated.exitCode === null && !unrelated.signalCode) unrelated.kill('SIGKILL');
    for (const child of launchers) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(profile, { recursive: true, force: true });
  });
  assert.ok(unrelated.pid);
  await fs.writeFile(
    join(profile, 'host-maintenance-launch.json'),
    JSON.stringify({ instanceId: 'dead-prior-instance', pid: unrelated.pid, startedAtMs: Date.now() - 60_000 }),
    { mode: 0o600 },
  );
  const child = fork(fileURLToPath(new URL('../scripts/maintenance-launch-probe.ts', import.meta.url)), ['open', profile, port], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  launchers.push(child);
  const exit = once(child, 'exit');
  const ready = await Promise.race([
    once(child, 'message').then(([message]) => message as { started: boolean; instanceId: string; pid: number }),
    exit.then(() => { throw new Error('Launcher exited before its reply'); }),
  ]);
  await exit;
  assert.equal(ready.started, true);
  assert.notEqual(ready.instanceId, 'dead-prior-instance');
  assert.notEqual(ready.pid, unrelated.pid);
  assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
  assert.equal(await fs.readFile(join(profile, 'probe-events'), 'utf8'), 'arm\nresume\n');
});

test('hasLaunchClaimExited distinguishes pid reuse from live and unreadable processes', async () => {
  const claimed = { instanceId: 'prior-instance', pid: 4242, startedAtMs: 1_700_000_000_000 };
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: 9999,
    platform: 'win32',
    isAlive: () => true,
    readIdentity: async () => ({ startedAtMs: claimed.startedAtMs + 150, executablePath: 'C:\\Windows\\System32\\cmd.exe' }),
  }), true);
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: 9999,
    platform: 'darwin',
    isAlive: () => true,
    readIdentity: async () => ({ startedAtMs: claimed.startedAtMs + 5_000, executablePath: '/usr/bin/true' }),
  }), true);
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: 9999,
    platform: 'win32',
    isAlive: () => true,
    readIdentity: async () => ({ startedAtMs: claimed.startedAtMs, executablePath: 'C:\\Cindy\\node.exe' }),
  }), false);
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: 9999,
    platform: 'darwin',
    isAlive: () => true,
    readIdentity: async () => null,
    isAbsent: () => false,
  }), false);
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: claimed.pid,
    isAlive: () => true,
    readIdentity: async () => { throw new Error('must not probe self'); },
  }), true);
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: 9999,
    isAlive: () => false,
    readIdentity: async () => { throw new Error('must not probe absent pid'); },
  }), true);
  assert.equal(await hasLaunchClaimExited(claimed, {
    currentPid: 9999,
    platform: 'win32',
    isAlive: () => true,
    readIdentity: async () => null,
    isAbsent: () => true,
  }), true);
});

test('confirmMaintenanceGate rejects immediately when the child exits or disconnects before replying', { timeout: 10_000 }, async () => {
  const startedAt = Date.now();
  const crashing = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(42), 20)'], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  await assert.rejects(
    confirmMaintenanceGate(crashing, 'obs-early-exit', 15_000),
    /exited \(code 42\) before confirming maintenance release gate|disconnected before confirming maintenance release gate/,
  );
  assert.ok(Date.now() - startedAt < 5_000);

  const disconnectingHandle = Object.assign(new EventEmitter(), {
    pid: 12345,
    connected: true,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    send(_message: string, done: () => void) {
      done();
      queueMicrotask(() => {
        disconnectingHandle.connected = false;
        disconnectingHandle.emit('disconnect');
      });
    },
  });
  await assert.rejects(
    confirmMaintenanceGate(disconnectingHandle as unknown as ChildProcess, 'obs-disconnect', 15_000),
    /disconnected before confirming maintenance release gate/,
  );

  const alreadyExited = Object.assign(new EventEmitter(), {
    pid: 12346,
    connected: false,
    exitCode: 7,
    signalCode: null,
    send() { assert.fail('must not send to exited child'); },
  }) as unknown as ChildProcess;
  await assert.rejects(
    confirmMaintenanceGate(alreadyExited, 'obs-exited', 15_000),
    /exited \(code 7\) before confirming maintenance release gate/,
  );
});

test('the ledger sync follows the published file and rejects a same-size replacement', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'maintenance-ledger-sync-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const temporary = join(dir, 'new.tmp');
  const published = join(dir, 'ledger.json');
  await fs.writeFile(temporary, 'one', { flag: 'wx', mode: 0o600 });
  const expected = await fs.lstat(temporary, { bigint: true });
  await fs.rename(temporary, published);
  await syncPublishedMaintenanceLedger(published, expected);
  await fs.rename(published, temporary);
  await fs.writeFile(published, 'two', { flag: 'wx', mode: 0o600 });
  await assert.rejects(syncPublishedMaintenanceLedger(published, expected), /proof file changed/);
  assert.equal(await fs.readFile(published, 'utf8'), 'two');
  await fs.unlink(published);
  await assert.rejects(syncPublishedMaintenanceLedger(published, expected), { code: 'ENOENT' });
});

test('verifyWriter holds a replacement receipt while an earlier observer still has a pending exit for the same bot, and launchInitial clears it once retired', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-hold-chain-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createMaintenanceEvidenceStore(dir, async () => {});
  const machine1: MaintenanceMachine = { machineId: 'm1', bootId: 'boot-1' };
  const makeTarget = (receiptId: string, botId: string, pid: number, startedAtMs: number): MaintenanceTarget => ({
    host: { pid, startedAtMs, executablePath: process.execPath, instanceId: `host-${pid}` },
    receipt: {
      receiptId,
      botId,
      ownerId: 'owner-1',
      profileIdentity: 'prof-1',
      registrar: { pid, startedAtMs, executablePath: process.execPath },
    },
    ownerGeneration: 1,
  });

  const obs1 = randomUUID();
  const obs2 = randomUUID();
  const obs3 = randomUUID();
  const obs4 = randomUUID();
  const t1 = makeTarget('11111111-1111-4111-8111-111111111111', 'bot-a', 101, 2000);
  const stamp1 = await store.register(t1, machine1, obs1, 'maintenance-v1:tok-1');
  const t2 = makeTarget('22222222-2222-4222-8222-222222222222', 'bot-a', 202, 3000);
  const stamp2 = await store.register(t2, machine1, obs2, 'maintenance-v1:tok-2');
  const tOther = makeTarget('33333333-3333-4333-8333-333333333333', 'bot-b', 202, 3000);
  const stampOther = await store.register(tOther, machine1, obs2, 'maintenance-v1:tok-3');
  const tOtherOwner: MaintenanceTarget = {
    ...makeTarget('55555555-5555-4555-8555-555555555555', 'bot-a', 202, 3000),
    receipt: {
      ...makeTarget('55555555-5555-4555-8555-555555555555', 'bot-a', 202, 3000).receipt,
      ownerId: 'owner-2',
    },
  };
  const stampOtherOwner = await store.register(tOtherOwner, machine1, obs2, 'maintenance-v1:tok-other-owner');

  await store.seal(stamp2, 'observed');
  await store.seal(stampOther, 'observed');
  await store.seal(stampOtherOwner, 'observed');
  const bound = await store.launchSuccessors(
    [
      { stamp: stamp2, target: t2 },
      { stamp: stampOther, target: tOther },
      { stamp: stampOtherOwner, target: tOtherOwner },
    ],
    machine1,
    async (bind) => {
      const host = { pid: 303, startedAtMs: 4000, executablePath: process.execPath, instanceId: 'host-303' };
      const stamps = await bind(host, 1, obs3);
      return [
        { stamp: stamps[0]!, target: { ...t2, host } },
        { stamp: stamps[1]!, target: { ...tOther, host } },
        { stamp: stamps[2]!, target: { ...tOtherOwner, host } },
      ];
    },
  );

  assert.equal(await store.verifyWriter(bound[0]!.stamp, bound[0]!.target, machine1, 'maintenance-v1:tok-2'), 'hold');
  assert.equal(await store.hasProvenReceiptExit(t1.receipt, 'maintenance-v1:tok-1'), false);
  assert.equal(await store.hasProvenReceiptExit(t1.receipt, 'maintenance-v1:wrong-token'), false);
  assert.equal(
    await store.hasProvenReceiptExit(
      { ...t1.receipt, receiptId: '99999999-9999-4999-8999-999999999999' },
      'maintenance-v1:tok-1',
    ),
    false,
  );
  assert.equal(await store.verifyWriter(bound[1]!.stamp, bound[1]!.target, machine1, 'maintenance-v1:tok-3'), 'ok');
  assert.equal(await store.verifyWriter(bound[2]!.stamp, bound[2]!.target, machine1, 'maintenance-v1:tok-other-owner'), 'ok');

  const tUnpublished = makeTarget('44444444-4444-4444-8444-444444444444', 'bot-a', 101, 2000);
  const stampUnpublished = await store.register(tUnpublished, machine1, obs1, 'maintenance-v1:tok-u');

  const machine2: MaintenanceMachine = { machineId: 'm1', bootId: 'boot-2' };
  const retired: Array<{ receipt: string; exit: string }> = [];
  const recovered: Array<{ receipt: string; exit: string }> = [];
  const heldEvents: Array<{ receipt: string; exit: string }> = [];
  let host4Bound: { stamp: MaintenanceGeneration; target: MaintenanceTarget } | undefined;
  await store.launchInitial(
    async (bind) => {
      const host = { pid: 404, startedAtMs: 10000, executablePath: process.execPath, instanceId: 'host-404' };
      const next = await bind(host, 1, obs4);
      host4Bound = next.find((item) => item.target.receipt.receiptId === t2.receipt.receiptId);
      assert.ok(host4Bound);
      const midLedger = JSON.parse(await fs.readFile(join(dir, 'maintenance-generations.json'), 'utf8')) as Record<string, { exit: string }>;
      assert.equal(midLedger[stamp1.receipt]?.exit, 'full-boot');
      assert.equal(midLedger[stampUnpublished.receipt]?.exit, 'full-boot');
      return next;
    },
    {
      machine: machine2,
      prove: async () => 'full-boot',
      classify: (leftover) =>
        leftover.receiptId === t1.receipt.receiptId
          ? { state: 'unknown' }
          : leftover.receiptId === tUnpublished.receipt.receiptId
            ? { state: 'unknown' }
            : leftover.receiptId === t2.receipt.receiptId
              ? { state: 'live', targets: [bound[0]!.target] }
              : { state: 'absent' },
      retired: (items) => retired.push(...items),
      recovered: (items) => recovered.push(...items),
      held: (items) => heldEvents.push(...items),
    },
  );
  assert.ok(host4Bound);
  assert.equal(await store.hasProvenReceiptExit(t1.receipt, 'maintenance-v1:tok-1'), true);
  assert.equal(await store.hasProvenReceiptExit(t1.receipt, 'maintenance-v1:wrong-token'), false);
  assert.equal(await store.verifyWriter(host4Bound.stamp, host4Bound.target, machine2, 'maintenance-v1:tok-2'), 'ok');
  assert.equal(heldEvents.some((item) => item.receipt === stamp1.receipt && item.exit === 'full-boot'), true);
  assert.equal(heldEvents.some((item) => item.receipt === stampUnpublished.receipt && item.exit === 'full-boot'), true);
  assert.equal(recovered.some((item) => item.receipt === bound[0]!.stamp.receipt && item.exit === 'full-boot'), true);
});
