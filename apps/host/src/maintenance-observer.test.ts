import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { createMaintenanceEvidenceStore } from './maintenance-exit-proof.ts';
import { createFixedMaintenanceControl } from './maintenance-control.ts';
import { createMaintenanceSpawn, createMaintenanceWriterCheck, type BoundReceipt } from './maintenance-launch.ts';
import { createObservedRegistration, prepareTreeObservation, publishObservedExit, reconcileMaintenanceExit, registerObservedReceipt } from './maintenance-observer.ts';
import type { MaintenanceTarget } from './maintenance-restart.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureBackgroundHost } from './background.mjs';

const machine = { machineId: 'test-machine', bootId: 'same-boot' };
const token = 'maintenance-v1:private-registrar-token';
const root = { pid: 41, startedAtMs: 100, executablePath: '/verified/host', instanceId: 'root-instance' };
const next = { ...root, startedAtMs: 102, instanceId: 'new-instance' };
const first: MaintenanceTarget = {
  receipt: { receiptId: 'ef7040e1-cc1a-4a02-83da-a5bc4dc484ef', ownerId: 'owner', profileIdentity: 'volume:file', botId: 'companion', registrar: root },
  host: root, ownerGeneration: 3,
};
const second = { ...first, host: next, ownerGeneration: 1 };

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
  const reopen = () => createMaintenanceEvidenceStore(directory, async () => {}, process.platform === 'win32' ? async () => {} : undefined);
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
    store, ownerRoot: directory, machine, prior: [{ target: first, stamp }], ownerGeneration: () => second.ownerGeneration,
    async arm(_command, _args, _opts, obs) {
      spawns++;
      const child = Object.assign(new EventEmitter(), { pid: next.pid, unref() {} }) as ChildProcess;
      return { child, tree: { observerId: obs.observerId, rootMember: 0, host: next,
        resume() { resumed++; }, abandonSuspended() {} } };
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

test('ordinary launcher arms coverage before the first Host runs and cannot reuse the fresh-profile path for pending work', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'maintenance-proof-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createMaintenanceEvidenceStore(directory, async () => {}, process.platform === 'win32' ? async () => {} : undefined);
  let observation: ReturnType<typeof prepareTreeObservation> | undefined;
  const events: string[] = [];
  const launch = createMaintenanceSpawn({
    store, ownerRoot: directory, machine, prior: [], ownerGeneration: () => 3,
    async arm(_command, _args, _opts, obs) {
      events.push('armed');
      return {
        child: Object.assign(new EventEmitter(), { pid: root.pid, unref() {} }) as ChildProcess,
        tree: { observerId: obs.observerId, rootMember: 0, host: root, abandonSuspended() {},
          resume() {
            assert.equal(observation, obs);
            events.push('running');
            obs.receive({ type: 'created', sequence: 1, parent: 0, member: 1 });
          } },
      };
    },
    onObservedHost(_host, obs) { observation = obs; events.push('bound'); },
    waitForEndpointRevocation: async () => true, onBound() { assert.fail('no prior receipt'); },
  });
  await launch('/fixture', [], {});
  assert.deepEqual(events, ['armed', 'bound', 'running']);
  assert.ok(observation);
  await registerObservedReceipt(store, observation, first, machine, token);
  await assert.rejects(launch('/fixture', [], {}), /Outstanding/);
  await writeOriginalReceipt(directory, token);
  await fs.unlink(join(directory, 'maintenance-generations.json'));
  await assert.rejects(launch('/fixture', [], {}), /Missing maintenance handover/);
  assert.deepEqual(events, ['armed', 'bound', 'running']);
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
    root.instanceId, response, () => allowed);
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
