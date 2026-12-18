import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createRegionalOwnership, type RegionalEvidence } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createImRegionalHandover } from './imRegionalHandover.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';

function temporary(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-handover-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true }); fs.mkdirSync(path.join(root, 'retired'));
  return { t, root, profile };
}
const valid = () => {};
const closed: RegionalEvidence = { assertActive: valid, preflight: valid, assertDrained: valid, assertRecovery: valid };
function source(profile: string, ownerGeneration: number) {
  const regional = createRegionalOwnership('desktop', { profile, realm: 'global', dataOwnerId: 'fixture',
    ownerGeneration, instance: 'desktop' }, { assertCurrent: valid }, closed);
  const control = { peerInstance: 'host', connectionId: 'link', assertConnectionCurrent: valid, assertCurrent: valid };
  regional.recover(control, 'boot', 0);
  regional.active(control, 'boot', 1);
  regional.prepare(control, 'transfer', 1);
  return () => regional.drained(control, 'transfer', 2);
}
type Command = { action: 'take' | 'query' | 'recover' | 'admit' | 'interrupt'; deadPid?: number };
type Response = { ok: boolean; started?: boolean; epoch?: number; phase?: string; error?: string };

function confirmExit(pid?: number) {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) throw Error('missing retirement proof');
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error; }
  throw Error('original process is still running');
}
async function processCommands(root: string, profile: string) {
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  configureAppDataDir(root); configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const owner = getActiveDataOwnerPushStamp();
  let interrupt = false, armed = false;
  const control = { peerInstance: 'desktop', connectionId: 'link', assertConnectionCurrent: valid,
    assertCurrent() { if (armed) process.kill(process.pid, 'SIGKILL'); } };
  let previousPid: number | undefined;
  const evidence = { ...closed, assertActive() { armed = interrupt; }, assertRecovery() { confirmExit(previousPid); } };
  const raw = createRegionalOwnership('host', { profile, realm: 'global', dataOwnerId: 'fixture',
    ownerGeneration: owner.ownerGeneration, instance: 'host' }, { assertCurrent: valid }, evidence);
  let production: ReturnType<ReturnType<typeof createImRegionalHandover>['forRequest']> | undefined;
  let release: (() => void) | undefined;
  const db = new Database(path.join(root, 'identity-' + process.pid + '.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'fixture');
  const cutover = { target: profile, importSource: path.join(root, 'retired'), assertCurrent: valid,
    async verifyRetirement(profile: string) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' } as const; } };
  process.once('disconnect', () => { release?.(); clearCurrentDbClient(client); db.close(); });
  process.on('message', async (message: Command) => {
    try {
      if (message.action === 'admit') {
        const occupancy = await admitHostProfile(profile, root, cutover);
        assert.ok(occupancy.admission); release = occupancy.release;
        const signal = new AbortController().signal;
        const bridge = createImRegionalHandover({ admission: () => occupancy.admission, realm: () => 'global',
          instance: () => 'host', holdGeneration: () => 0, evidence, captureConnection: () => ({ ...control, signal }) });
        production = bridge.forRequest({ caller: 'local', owner, nativeHostInstance: 'host', signal,
          assertCallerAuthorized: valid, registerReplyCheck: valid });
        process.send!({ ok: true }); return;
      }
      if (message.action === 'interrupt') {
        interrupt = true; raw.active(control, 'transfer', 2);
        throw Error('expected interruption before commit');
      }
      previousPid = message.deadPid;
      if (message.action === 'query') {
        const r = production ? production.query('transfer') : raw.query(control, 'transfer');
        process.send!({ ok: true, phase: r?.phase, epoch: r?.epoch }); return;
      }
      const r = await (message.action === 'recover' ? (production ? production.recover('next', 2) : raw.recover(control, 'next', 2))
        : (production ? production.take('transfer', 2) : raw.take(control, 'transfer', 2)));
      if (r.lease) r.lease.claimStartup()();
      process.send!({ ok: true, started: !!r.lease, epoch: r.receipt.epoch });
    } catch (err) { process.send!({ ok: false, error: String(err) }); }
  });
  process.send!({ ready: owner.ownerGeneration });
}
async function contender(root: string, profile: string, t: ReturnType<typeof lifoCleanup>) {
  const child = fork(fileURLToPath(import.meta.url), ['--regional-holder', root, profile], {
    execArgv: process.execArgv.filter(arg => arg !== '--test'), stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; };
  t.after(stop);
  const [ready] = await Promise.race([once(child, 'message'), exited.then(() => { throw Error('holder exited before ready'); })]);
  const send = async (action: Command['action'], deadPid?: number): Promise<Response> => {
    const result = once(child, 'message');
    child.send({ action, deadPid });
    return (await Promise.race([result, exited.then(() => { throw Error('holder exited before reply'); })]))[0];
  };
  return { generation: ready.ready as number, pid: child.pid!, stop, send };
}
if (process.argv[2] === '--regional-holder') {
  await processCommands(process.argv[3]!, process.argv[4]!);
} else {
  test('two processes contend for one drained epoch and reconcile a killed holder before recovery', { timeout: 30000 }, async context => {
    const { root, profile, t } = temporary(context);
    const [a, b] = await Promise.all([contender(root, profile, t), contender(root, profile, t)]);
    assert.equal(a.generation, b.generation);
    const drain = source(profile, a.generation);
    assert.equal((await a.send('take')).ok, false);
    drain();
    const results = await Promise.all([a.send('take'), b.send('take')]);
    assert.equal(results.filter(r => r.started).length, 1, JSON.stringify(results));
    const [winner, other] = results[0].started ? [a, b] : [b, a];
    assert.equal((await other.send('take')).started, false);
    assert.equal((await winner.send('admit')).ok, true);
    assert.equal((await other.send('admit')).ok, false);
    await assert.rejects(winner.send('interrupt'), /exited before reply/);
    assert.equal((await other.send('admit')).ok, true);
    assert.deepEqual(await other.send('query'), { ok: true, phase: 'take', epoch: 2 });
    assert.equal((await other.send('take')).started, false);
    assert.equal((await other.send('recover')).ok, false);
    assert.deepEqual(await other.send('recover', winner.pid), { ok: true, started: true, epoch: 3 });
    assert.equal((await other.send('recover', winner.pid)).started, false);
  });

  test('production profile admission checks each send and delivers committed receipts only to the original caller', async context => {
    const { root, profile, t } = temporary(context);
    const previous = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = root;
    t.after(() => { if (previous) process.env.CINDY_HOST_APP_DATA_DIR = previous; else delete process.env.CINDY_HOST_APP_DATA_DIR; });
    let held = false, generation = 0, authorized = true, instance = 'host';
    const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'),
      assertCurrent: valid, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
        telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => held);
    assert.ok(gate.admission); t.after(gate.release);
    configureAppDataDir(root); configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
    const db = new Database(path.join(root, 'account.sqlite'));
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    setCurrentDbClient(client, 'fixture'); t.after(() => { clearCurrentDbClient(); db.close(); });
    source(profile, getActiveDataOwnerPushStamp().ownerGeneration)();
    const signal = new AbortController(), link = new AbortController();
    const bridgeFor = (signal: AbortSignal) => createImRegionalHandover({ admission: () => gate.admission, realm: () => 'global',
      instance: () => instance, holdGeneration: () => generation, evidence: closed,
      captureConnection: () => ({ peerInstance: 'desktop', connectionId: 'link', signal, assertCurrent: valid }) });
    const bridge = bridgeFor(link.signal);
    let reply = () => false;
    const contextFor = (signal: AbortSignal) => ({ caller: 'local' as const, nativeHostInstance: 'host', signal, owner: getActiveDataOwnerPushStamp(),
      assertCallerAuthorized() { assert.ok(authorized); }, registerReplyCheck(check: () => boolean) { reply = check; } });
    const request = bridge.forRequest(contextFor(signal.signal));
    assert.throws(() => bridge.forRequest({ ...contextFor(signal.signal), nativeHostInstance: 'forged' }));
    held = true;
    await assert.rejects(request.take('transfer', 2));
    assert.equal(request.query('transfer')?.phase, 'drained');
    held = false;
    const term = (await request.take('transfer', 2)).lease!;
    term.claimStartup()();
    request.active('transfer', 2);
    held = true; generation++;
    assert.equal(reply(), true);
    assert.equal(request.query('transfer')?.phase, 'active');
    assert.throws(term.assertCurrent); term.assertDeliveryCurrent();
    held = false; assert.throws(term.assertCurrent);
    instance = 'successor'; assert.equal(reply(), false); instance = 'host';
    authorized = false; assert.equal(reply(), false); authorized = true;
    signal.abort(); assert.equal(reply(), false);
    bridge.forRequest(contextFor(new AbortController().signal));
    assert.equal(reply(), true);
    link.abort(); assert.equal(reply(), false);
    bridge.releaseRetired();
    const fresh = () => bridgeFor(new AbortController().signal);
    const ctx = () => contextFor(new AbortController().signal);
    const newBridge = fresh(), bind = () => newBridge.forRequest(ctx());
    bind(); setCurrentDbClient(client, 'fixture'); assert.equal(reply(), false); assert.throws(bind);
    const captureReceipt = () => { fresh().forRequest(ctx()); assert.equal(reply(), true); };
    captureReceipt(); configureHostOwner({ userDataDir: profile, ownerId: 'other' }); assert.equal(reply(), false);
    configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
    captureReceipt(); gate.release(); assert.equal(reply(), false);
  });
}
