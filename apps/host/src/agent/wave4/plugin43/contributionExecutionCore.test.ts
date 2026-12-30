import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GhostInstallReceiptStore } from '../../../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { bootContributionHostFixture, type ContributionFixtureState } from '../../../test-support/contribution-execution-peer.js';
import { httpDouble, OPERATION, T0 } from './contributionBackend.fixture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const peerScript = path.resolve(here, '../../../test-support/contribution-execution-peer.ts');

function cleanPeerEnv(root: string): NodeJS.ProcessEnv {
  const allow = [
    'PATH', 'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'TSX_DISABLE_CACHE',
    'CINDY_TEST_HEADLESS_ONLY', 'CINDY_TEST_SLOW_FS', 'CINDY_TEST_SLOW_FS_SEED',
    'CINDY_TEST_SLOW_FS_MIN_MS', 'CINDY_TEST_SLOW_FS_MAX_MS',
  ] as const;
  const env: NodeJS.ProcessEnv = { CINDY_HOST_APP_DATA_DIR: root };
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function runPeer(root: string, payload: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, peerScript, JSON.stringify(payload)], {
      cwd: path.resolve(here, '../../../..'),
      env: cleanPeerEnv(root),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (code !== 0) return reject(new Error(`Peer exited with ${code}: ${stderr || stdout}`));
      const line = stdout.split('\n').filter(Boolean).at(-1) ?? '';
      try { resolve(JSON.parse(line)); }
      catch { reject(new Error(`Invalid peer output: ${stdout}\nstderr: ${stderr}`)); }
    });
  });
}

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      const stat = fs.lstatSync(full, { bigint: true });
      if (stat.isDirectory()) {
        out[rel] = `dir:${stat.ino}`;
        walk(full);
      } else {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out[rel] = `file:${stat.ino}:${stat.size}:${hash}`;
      }
    }
  };
  walk(dir);
  return out;
}

async function createHarness(context: TestContext, options: { withExecution?: boolean } = {}) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  trace?.first.splice(0);
  const backend = await httpDouble(context);
  const ownerId = 'fixture';
  backend.switchUser(ownerId);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'contrib-exec-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const tempDir = path.join(root, 'temp');
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource, { recursive: true });
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
      assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay in parent process');
      context.diagnostic(`parent fs seed=${sample.seed} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`);
    }
  });

  const state: ContributionFixtureState = {
    held: false, generation: 0, current: true, drained: true,
    afterFetch: async () => {}, beforeReply: async () => {},
  };
  let beforeFetch: (pathname: string) => Promise<void> | void = () => {};
  let instanceId = '', physicalRelId = '', installedDir = '';
  const boot = await bootContributionHostFixture({
    root, profile, importSource, tempDir, backendOrigin: backend.origin, ownerId,
    instancePrefix: 'host-exec-', execChannel: 'test:contribution-exec',
    withExecution: options.withExecution, wrapDeviceContext: true,
    customFetch: async (url, init) => {
      const parsed = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
      assert.equal(parsed.origin, backend.origin);
      await beforeFetch(parsed.pathname);
      const response = await fetch(url, init);
      await state.afterFetch(parsed.pathname);
      return response;
    },
    onManager: async manager => {
      const pkgPath = await writeTestCindyPackage(path.join(root, 'sample.cindy'), {
        schemaVersion: 3, minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip',
        version: '1.0.0', entry: 'main.js',
        tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
      }, { 'main.js': 'export default 1;\n' });
      const installed = await manager.install(pkgPath, { namespace: 'local', uiCapabilityApproved: true });
      assert.ok(!('rejection' in installed), JSON.stringify(installed));
      instanceId = installedGhostStoragePart(installed.ghost);
      physicalRelId = installedGhostPhysicalRelId(installed.ghost);
      installedDir = installed.ghost.dir;
    },
    registerCleanup: t.after, state,
  });

  function journalFile(): string | null {
    const dir = path.join(boot.ownerRoot, 'plugin-contributions');
    if (!fs.existsSync(dir)) return null;
    const found = fs.readdirSync(dir).find(name => name.startsWith('pending-') && name.endsWith('.v1.json'));
    return found ? path.join(dir, found) : null;
  }

  async function waitTempEmpty() {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (fs.readdirSync(tempDir).length === 0) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.deepEqual(fs.readdirSync(tempDir), [], 'Expected tempDir empty');
  }

  return {
    root, tempDir, profile, importSource, ownerRoot: boot.ownerRoot, ownerId, instanceId, physicalRelId, installedDir,
    backend, state, owners: boot.owners, lease: boot.lease, releaseLease: boot.releaseLease, closeDb: boot.closeDb,
    pluginAuthor: boot.pluginAuthor, transferEvents: boot.transferEvents, auth: boot.auth,
    openWindow: boot.openWindow, journalFile, waitComplete: boot.waitComplete, waitTempEmpty,
    commits: () => backend.hits.filter(hit => hit.path.endsWith('/commit')).length,
    prepares: () => backend.hits.filter(hit => hit.path.endsWith('/prepare')).length,
    hold: () => { state.held = true; state.generation++; },
    setBeforeFetch: (fn: (pathname: string) => Promise<void> | void) => { beforeFetch = fn; },
  };
}

test('batchThree fails closed for prepare, submit and discard without drained-desktop execution proof', async t => {
  const f = await createHarness(t, { withExecution: false });
  const a = await f.openWindow();
  assert.equal(f.pluginAuthor.transfers, undefined);
  for (const [channel, arg] of [
    ['plugin-contributions:prepare', { instanceId: f.instanceId }],
    ['plugin-contributions:submit', randomUUID()],
    ['plugin-contributions:discard', randomUUID()],
  ] as const) {
    const res = await a.exec(channel, arg);
    assert.notEqual(res.status, 200, `Expected ${channel} to fail closed`);
  }
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.equal(f.journalFile(), null);
  assert.deepEqual(f.backend.hits, []);
});

test('original-window prepare writes 0600 temp package, isolates windows, shares transfers and blocks discard once pinned', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  assert.deepEqual(f.transferEvents, [true]);

  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId }, { asDevice: true })).status, 200);
  assert.deepEqual(fs.readdirSync(f.tempDir), []);

  const prepA = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prepA.status, 200, JSON.stringify(prepA.body));
  const idA = prepA.body.result.preparedId as string;
  const dirsA = fs.readdirSync(f.tempDir).filter(name => name.startsWith('cindy-contribution-'));
  assert.equal(dirsA.length, 1);
  const artifactA = path.join(f.tempDir, dirsA[0], 'plugin.cindy');
  const statA = fs.statSync(artifactA);
  if (process.platform !== 'win32') assert.equal(statA.mode & 0o777, 0o600);
  const bytesA = fs.readFileSync(artifactA);
  assert.equal(bytesA.byteLength, prepA.body.result.sizeBytes);
  assert.equal(crypto.createHash('sha256').update(bytesA).digest('hex'), prepA.body.result.sha256);

  assert.notEqual((await b.exec('plugin-contributions:submit', idA)).status, 200);
  assert.notEqual((await b.exec('plugin-contributions:discard', idA)).status, 200);
  assert.notEqual((await b.exec('plugin-contributions:submit', idA, { documentTicket: a.ticket })).status, 200);

  const prepB = await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prepB.status, 200);
  const idB = prepB.body.result.preparedId as string;
  assert.equal(fs.readdirSync(f.tempDir).length, 2);
  assert.equal((await b.exec('plugin-contributions:discard', idB)).status, 200);
  assert.equal(fs.readdirSync(f.tempDir).length, 1);
  assert.ok(fs.existsSync(artifactA));

  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  f.state.afterFetch = async pathname => {
    if (pathname.endsWith('/prepare')) { entered.resolve(); await gate.promise; }
  };
  const subA = await a.exec('plugin-contributions:submit', idA);
  assert.equal(subA.status, 200, JSON.stringify(subA.body));
  await entered.promise;

  assert.notEqual((await a.exec('plugin-contributions:discard', idA)).status, 200);
  assert.ok(fs.existsSync(artifactA));
  assert.notEqual((await b.status(idA)).status, 200);
  assert.notEqual((await b.status(idA, a.ticket)).status, 200);
  assert.notEqual((await b.exec('plugin-contributions:cancel', idA)).status, 200);
  const liveStatus = await a.status(idA);
  assert.equal(liveStatus.status, 200, JSON.stringify(liveStatus.body));
  assert.equal(liveStatus.body.result.localId, idA);

  gate.resolve();
  const done = await f.waitComplete(a, idA);
  await f.waitTempEmpty();
  assert.equal(done.operation?.status, 'succeeded');
  assert.equal(done.operation?.receipt?.submissionId, 'submission-1');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(crypto.createHash('sha256').update(f.backend.uploads[0]).digest('hex'), prepA.body.result.sha256);
  assert.equal(f.commits(), 1);
  assert.equal(fs.readFileSync(f.journalFile()!, 'utf8'), '[]');
});

test('window retirement and post-prepare delivery loss immediately clean up temp artifacts', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const prep = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prep.status, 200);
  assert.equal(fs.readdirSync(f.tempDir).length, 1);
  assert.equal((await a.retire()).status, 200);
  await f.waitTempEmpty();

  const b = await f.openWindow();
  f.state.afterFetch = async pathname => {
    if (pathname.endsWith('/preflight')) f.state.drained = false;
  };
  const failed = await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.notEqual(failed.status, 200);
  await f.waitTempEmpty();
  assert.equal(f.prepares(), 0);
});

test('real GhostManager pending mutation journal blocks prepare and submit with zero recovery writes', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const stateDir = path.join(f.ownerRoot, 'ghost-install-state');
  const brainDir = path.join(f.ownerRoot, 'cindy-brain');
  const marketDir = path.join(f.ownerRoot, 'plugin-market');
  const marker = new GhostInstallReceiptStore(() => stateDir).pendingMutationPath(f.physicalRelId);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ kind: 'update', startedAt: Date.now() }));
  const beforeState = snapshotTree(stateDir);
  const beforeBrain = snapshotTree(brainDir);

  const blockedPrepare = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.notEqual(blockedPrepare.status, 200);
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.deepEqual(f.backend.hits, []);
  assert.deepEqual(snapshotTree(stateDir), beforeState);
  assert.deepEqual(snapshotTree(brainDir), beforeBrain);

  fs.rmSync(marker);
  fs.mkdirSync(marketDir, { recursive: true });
  const ledgerFile = path.join(marketDir, 'ledger.v1.json');
  fs.writeFileSync(ledgerFile, '{corrupt-json');
  const beforeMarket = snapshotTree(marketDir);
  const blockedCorrupt = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.notEqual(blockedCorrupt.status, 200);
  assert.deepEqual(snapshotTree(marketDir), beforeMarket);
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  fs.rmSync(ledgerFile);

  const prep = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const preparedId = prep.body.result.preparedId as string;

  fs.writeFileSync(marker, JSON.stringify({ kind: 'update', startedAt: Date.now() }));
  const midState = snapshotTree(stateDir);
  const midBrain = snapshotTree(brainDir);
  const blockedSubmit = await a.exec('plugin-contributions:submit', preparedId);
  assert.notEqual(blockedSubmit.status, 200);
  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
  assert.deepEqual(snapshotTree(stateDir), midState);
  assert.deepEqual(snapshotTree(brainDir), midBrain);
});

test('cancel aborts in-flight prepare promptly, unknown receipt blocks resend and post-commit hold delivers without re-upload', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  const holdServer = Promise.withResolvers<unknown>();
  const serverHit = Promise.withResolvers<void>();
  f.backend.replies.set('POST /api/plugin-contributions/prepare', holdServer.promise);
  f.backend.hooks.set('POST /api/plugin-contributions/prepare', () => serverHit.resolve());

  const prep1 = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prep1.status, 200);
  const id1 = prep1.body.result.preparedId as string;
  assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);
  await serverHit.promise;
  assert.equal((await a.exec('plugin-contributions:cancel', id1)).status, 200);
  assert.notEqual((await a.exec('plugin-contributions:cancel', id1)).status, 200);
  const cancelledView = await f.waitComplete(a, id1);
  await f.waitTempEmpty();
  assert.equal(cancelledView.errorCode, 'MUTATION_CANCELLED');
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
  holdServer.resolve({});
  const retryAfterCancel = await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(retryAfterCancel.status, 200);
  assert.notEqual((await b.exec('plugin-contributions:submit', retryAfterCancel.body.result.preparedId)).status, 200);

  const fUnknown = await createHarness(t);
  const aUnknown = await fUnknown.openWindow();
  const bUnknown = await fUnknown.openWindow();
  fUnknown.backend.replies.set('POST /api/plugin-contributions/prepare', {});
  const prep2 = await aUnknown.exec('plugin-contributions:prepare', { instanceId: fUnknown.instanceId });
  const id2 = prep2.body.result.preparedId as string;
  assert.equal((await aUnknown.exec('plugin-contributions:submit', id2)).status, 200);
  const unknownView = await fUnknown.waitComplete(aUnknown, id2);
  await fUnknown.waitTempEmpty();
  assert.equal(unknownView.operation, null);
  const prep3 = await bUnknown.exec('plugin-contributions:prepare', { instanceId: fUnknown.instanceId });
  const id3 = prep3.body.result.preparedId as string;
  assert.notEqual((await bUnknown.exec('plugin-contributions:submit', id3)).status, 200);
  assert.equal(fUnknown.prepares(), 1);
  assert.equal(fUnknown.backend.uploads.length, 0);
  assert.equal(fUnknown.commits(), 0);

  const f2 = await createHarness(t);
  const w = await f2.openWindow();
  const prepOk = await w.exec('plugin-contributions:prepare', { instanceId: f2.instanceId });
  const idOk = prepOk.body.result.preparedId as string;
  assert.equal((await w.exec('plugin-contributions:submit', idOk)).status, 200);
  assert.equal((await f2.waitComplete(w, idOk)).operation?.status, 'succeeded');
  await f2.waitTempEmpty();
  f2.state.beforeReply = async () => f2.hold();
  const delivered = await w.exec('plugin-contributions:submit', idOk);
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.result.operation?.status, 'succeeded');
  f2.state.beforeReply = async () => {};
  assert.notEqual((await w.exec('plugin-contributions:submit', idOk)).status, 200);
  assert.equal(f2.backend.uploads.length, 1);
  assert.equal(f2.commits(), 1);
});

test('owners.retire drains active submission and temp-file cleanup before resolving and clears unstarted drafts', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  const prepUnstarted = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prepUnstarted.status, 200);
  const prepActive = await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prepActive.status, 200);
  const activeId = prepActive.body.result.preparedId as string;
  assert.equal(fs.readdirSync(f.tempDir).length, 2);

  const fetchEntered = Promise.withResolvers<void>();
  const rmEntered = Promise.withResolvers<void>();
  const rmGate = Promise.withResolvers<void>();
  const origRm = fs.promises.rm;
  let gatedOnce = false;
  t.mock.method(fs.promises, 'rm', async (...args: Parameters<typeof origRm>) => {
    if (!gatedOnce && String(args[0]).startsWith(f.tempDir)) {
      gatedOnce = true;
      rmEntered.resolve();
      await rmGate.promise;
    }
    return origRm(...args);
  });
  const serverHold = Promise.withResolvers<unknown>();
  f.backend.replies.set('POST /api/plugin-contributions/prepare', serverHold.promise);
  f.backend.hooks.set('POST /api/plugin-contributions/prepare', () => fetchEntered.resolve());

  assert.equal((await b.exec('plugin-contributions:submit', activeId)).status, 200);
  await fetchEntered.promise;

  let retired = false;
  const retiring = f.owners.retire().then(() => { retired = true; });
  await rmEntered.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(retired, false, 'Expected owners.retire() to block until temp-file cleanup settles');
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);

  rmGate.resolve();
  await retiring;
  serverHold.resolve({});
  assert.equal(retired, true);
  assert.equal(f.pluginAuthor.transfers, undefined);
  assert.deepEqual(f.transferEvents, [true, false]);
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('local dual-process closed loop enforces single profile writer and reconciles pending commit without second upload', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();

  const busyPeer = await runPeer(f.root, {
    mode: 'contend-busy',
    root: f.root, profile: f.profile, importSource: f.importSource,
    tempDir: f.tempDir, backendOrigin: f.backend.origin, ownerId: f.ownerId, instanceId: f.instanceId,
  });
  assert.equal(busyPeer.admitted, false);
  assert.equal(busyPeer.refusalCode, 'WRITER_STILL_RUNNING');
  assert.notEqual(busyPeer.pid, process.pid);
  assert.equal(busyPeer.tempCount, 0);
  assert.deepEqual(f.backend.hits, []);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sf = busyPeer.slowFs as { seed: number; positiveCount: number; maxMs: number };
    assert.ok(sf.positiveCount > 0, `Expected positive slow-fs delay in busy peer: ${JSON.stringify(sf)}`);
    t.diagnostic(`peer-busy pid=${busyPeer.pid} seed=${sf.seed} positive=${sf.positiveCount} maxMs=${sf.maxMs}`);
  }

  const pollStalled = Promise.withResolvers<unknown>();
  const pollHit = Promise.withResolvers<void>();
  f.backend.replies.set(`GET /api/plugin-contributions/operations/${OPERATION}`, pollStalled.promise);
  f.backend.hooks.set(`GET /api/plugin-contributions/operations/${OPERATION}`, () => pollHit.resolve());

  const prepA = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(prepA.status, 200, JSON.stringify(prepA.body));
  const idA = prepA.body.result.preparedId as string;
  assert.equal((await a.exec('plugin-contributions:submit', idA)).status, 200);
  await pollHit.promise;

  const pendingPath = f.journalFile();
  assert.ok(pendingPath, 'Expected pending commit journal written before Process A retirement');
  const pendingBefore = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as Array<{ operationId: string; contentSha256: string }>;
  assert.equal(pendingBefore.length, 1);
  assert.equal(pendingBefore[0].operationId, OPERATION);

  await f.owners.retire();
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  f.closeDb();
  await f.releaseLease();
  pollStalled.resolve({});
  f.backend.replies.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);
  f.backend.hooks.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);

  const originalPending = fs.readFileSync(pendingPath, 'utf8');
  const tampered = JSON.parse(originalPending) as Array<Record<string, unknown>>;
  tampered[0].contentSha256 = 'f'.repeat(64);
  fs.writeFileSync(pendingPath, JSON.stringify(tampered));
  f.backend.replies.set(`GET /api/plugin-contributions/operations/${OPERATION}`, {
    subject: { authority: f.backend.origin, membershipId: f.ownerId },
    operationId: OPERATION,
    status: 'validating',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    receipt: null,
    submission: null,
    failure: null,
  });

  const peerTempB1 = path.join(f.root, 'temp-b1');
  fs.mkdirSync(peerTempB1, { recursive: true });
  const rejectedPeer = await runPeer(f.root, {
    mode: 'reconcile-reject',
    root: f.root, profile: f.profile, importSource: f.importSource,
    tempDir: peerTempB1, backendOrigin: f.backend.origin, ownerId: f.ownerId, instanceId: f.instanceId,
  });
  assert.equal(rejectedPeer.admitted, true);
  assert.equal(rejectedPeer.errorCode, 'CONTRIBUTION_PENDING_OTHER_PACKAGE');
  assert.equal(rejectedPeer.operationStatus, null);
  assert.equal(rejectedPeer.tempCountAfterRetire, 0);
  assert.equal(fs.readFileSync(pendingPath, 'utf8'), JSON.stringify(tampered));
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sf = rejectedPeer.slowFs as { seed: number; positiveCount: number; maxMs: number };
    assert.ok(sf.positiveCount > 0, `Expected positive slow-fs delay in reject peer: ${JSON.stringify(sf)}`);
    t.diagnostic(`peer-reject pid=${rejectedPeer.pid} seed=${sf.seed} positive=${sf.positiveCount} maxMs=${sf.maxMs}`);
  }

  f.backend.replies.delete(`GET /api/plugin-contributions/operations/${OPERATION}`);
  fs.writeFileSync(pendingPath, originalPending);
  const peerTempB2 = path.join(f.root, 'temp-b2');
  fs.mkdirSync(peerTempB2, { recursive: true });
  const reconciledPeer = await runPeer(f.root, {
    mode: 'reconcile-succeed',
    root: f.root, profile: f.profile, importSource: f.importSource,
    tempDir: peerTempB2, backendOrigin: f.backend.origin, ownerId: f.ownerId, instanceId: f.instanceId,
  });
  assert.equal(reconciledPeer.admitted, true);
  assert.notEqual(reconciledPeer.pid, process.pid);
  assert.equal(reconciledPeer.errorCode, null);
  assert.equal(reconciledPeer.operationStatus, 'succeeded');
  assert.equal(reconciledPeer.submissionId, 'submission-1');
  assert.equal(reconciledPeer.tempCountAfterRetire, 0);
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  assert.equal(fs.readFileSync(pendingPath, 'utf8'), '[]');
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.deepEqual(fs.readdirSync(peerTempB1), []);
  assert.deepEqual(fs.readdirSync(peerTempB2), []);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sf = reconciledPeer.slowFs as { seed: number; positiveCount: number; maxMs: number };
    assert.ok(sf.positiveCount > 0, `Expected positive slow-fs delay in reconcile peer: ${JSON.stringify(sf)}`);
    t.diagnostic(`peer-reconcile pid=${reconciledPeer.pid} seed=${sf.seed} positive=${sf.positiveCount} maxMs=${sf.maxMs}`);
  }
});

test('local package-change rejection (CE-1) releases temp artifact without poisoning claims and allows same-window and cross-window retry after fresh prepare', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  const p1 = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  const id1 = p1.body.result.preparedId as string;

  fs.writeFileSync(path.join(f.installedDir, 'main.js'), 'export default 2;\n');
  const s1 = await a.exec('plugin-contributions:submit', id1);
  assert.notEqual(s1.status, 200);
  assert.equal(s1.body.error?.code, 'CONTRIBUTION_PACKAGE_CHANGED', JSON.stringify(s1.body));
  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
  await f.waitTempEmpty();
  assert.notEqual((await a.status(id1)).status, 200);
  assert.notEqual((await a.exec('plugin-contributions:submit', id1)).status, 200);

  const p2 = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  const id2 = p2.body.result.preparedId as string;
  fs.writeFileSync(path.join(f.installedDir, 'main.js'), 'export default 3;\n');
  const s2 = await a.exec('plugin-contributions:submit', id2);
  assert.equal(s2.body.error?.code, 'CONTRIBUTION_PACKAGE_CHANGED', JSON.stringify(s2.body));
  await f.waitTempEmpty();

  const pB = await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(pB.status, 200, JSON.stringify(pB.body));
  const idB = pB.body.result.preparedId as string;
  const sB = await b.exec('plugin-contributions:submit', idB);
  assert.equal(sB.status, 200, JSON.stringify(sB.body));
  const doneB = await f.waitComplete(b, idB);
  assert.equal(doneB.operation?.status, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.waitTempEmpty();

  const f2 = await createHarness(t);
  const a2 = await f2.openWindow();
  const pA1 = await a2.exec('plugin-contributions:prepare', { instanceId: f2.instanceId });
  assert.equal(pA1.status, 200, JSON.stringify(pA1.body));
  fs.writeFileSync(path.join(f2.installedDir, 'main.js'), 'export default 4;\n');
  const sA1 = await a2.exec('plugin-contributions:submit', pA1.body.result.preparedId as string);
  assert.equal(sA1.body.error?.code, 'CONTRIBUTION_PACKAGE_CHANGED', JSON.stringify(sA1.body));
  assert.equal(f2.prepares(), 0);
  await f2.waitTempEmpty();

  const pA2 = await a2.exec('plugin-contributions:prepare', { instanceId: f2.instanceId });
  assert.equal(pA2.status, 200, JSON.stringify(pA2.body));
  const idA2 = pA2.body.result.preparedId as string;
  const sA2 = await a2.exec('plugin-contributions:submit', idA2);
  assert.equal(sA2.status, 200, JSON.stringify(sA2.body));
  const doneA2 = await f2.waitComplete(a2, idA2);
  assert.equal(doneA2.operation?.status, 'succeeded');
  assert.equal(f2.prepares(), 1);
  assert.equal(f2.backend.uploads.length, 1);
  assert.equal(f2.commits(), 1);
  await f2.waitTempEmpty();
});

test('local preflight canSubmit=false rejection (CE-2) preserves discard and allows same-window and cross-window retry after blocker clears', async t => {
  const blockedPreflight = (origin: string, ownerId: string) => ({
    subject: { authority: origin, membershipId: ownerId },
    queriedAt: T0,
    policyVersion: 2,
    target: { pluginId: null, ghostId: 'sample', version: '1.0.0', expectedRelease: null },
    pendingRelease: null,
    blockers: [{ code: 'PRECONDITION_FAILED', message: 'Release notes required' }],
    actions: { canSubmit: false },
  });

  const f = await createHarness(t);
  const a = await f.openWindow();
  f.backend.replies.set('GET /api/plugin-contributions/preflight', blockedPreflight(f.backend.origin, f.ownerId));
  const p1 = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  assert.equal(p1.body.result.preflight?.actions?.canSubmit, false);
  const id1 = p1.body.result.preparedId as string;

  const s1 = await a.exec('plugin-contributions:submit', id1);
  assert.notEqual(s1.status, 200);
  assert.equal(s1.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(s1.body));
  assert.match(String(s1.body.error?.message), /Release notes required/);
  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
  assert.notEqual((await a.status(id1)).status, 200);
  assert.equal((await a.exec('plugin-contributions:discard', id1)).status, 200);
  await f.waitTempEmpty();

  f.backend.replies.delete('GET /api/plugin-contributions/preflight');
  const p2 = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  const id2 = p2.body.result.preparedId as string;
  const s2 = await a.exec('plugin-contributions:submit', id2);
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  assert.equal((await f.waitComplete(a, id2)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.waitTempEmpty();

  const f2 = await createHarness(t);
  const a2 = await f2.openWindow();
  const b2 = await f2.openWindow();
  f2.backend.replies.set('GET /api/plugin-contributions/preflight', blockedPreflight(f2.backend.origin, f2.ownerId));
  const pA = await a2.exec('plugin-contributions:prepare', { instanceId: f2.instanceId });
  assert.equal(pA.status, 200, JSON.stringify(pA.body));
  const sA = await a2.exec('plugin-contributions:submit', pA.body.result.preparedId as string);
  assert.equal(sA.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(sA.body));
  assert.equal(f2.prepares(), 0);

  f2.backend.replies.delete('GET /api/plugin-contributions/preflight');
  const pB = await b2.exec('plugin-contributions:prepare', { instanceId: f2.instanceId });
  assert.equal(pB.status, 200, JSON.stringify(pB.body));
  const idB = pB.body.result.preparedId as string;
  const sB = await b2.exec('plugin-contributions:submit', idB);
  assert.equal(sB.status, 200, JSON.stringify(sB.body));
  assert.equal((await f2.waitComplete(b2, idB)).operation?.status, 'succeeded');
  assert.equal(f2.prepares(), 1);
  assert.equal(f2.backend.uploads.length, 1);
  assert.equal(f2.commits(), 1);
});

test('precheck concurrency, pre-dispatch cancel, late window retirement, and hold revocation never double-dispatch or poison claims', async t => {
  const f1 = await createHarness(t);
  const a1 = await f1.openWindow();
  const b1 = await f1.openWindow();
  const idA1 = (await a1.exec('plugin-contributions:prepare', { instanceId: f1.instanceId })).body.result.preparedId as string;
  const idB1 = (await b1.exec('plugin-contributions:prepare', { instanceId: f1.instanceId })).body.result.preparedId as string;

  const origOpendir = fs.promises.opendir.bind(fs.promises);
  let activeGate: { dir: string; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; armed: boolean } | null = null;
  t.after(() => activeGate?.release.resolve());
  t.mock.method(fs.promises, 'opendir', async (...args: Parameters<typeof origOpendir>) => {
    const target = String(args[0]);
    if (activeGate && activeGate.armed && (target === activeGate.dir || /^\/(?:\.vol|dev\/fd|proc\/self\/fd)\//.test(target))) {
      activeGate.armed = false;
      activeGate.entered.resolve();
      await activeGate.release.promise;
    }
    return origOpendir(...args);
  });

  activeGate = { dir: f1.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const firstSubmit = a1.exec('plugin-contributions:submit', idA1);
  await activeGate.entered.promise;

  try {
    const dupSameId = await a1.exec('plugin-contributions:submit', idA1);
    assert.notEqual(dupSameId.status, 200);
    assert.equal(dupSameId.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(dupSameId.body));
    const discardDuringPrecheck = await a1.exec('plugin-contributions:discard', idA1);
    assert.notEqual(discardDuringPrecheck.status, 200);
    const concurrentOtherWindow = await b1.exec('plugin-contributions:submit', idB1);
    assert.notEqual(concurrentOtherWindow.status, 200);
    assert.equal(concurrentOtherWindow.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(concurrentOtherWindow.body));
    const crossWindowCancel = await b1.exec('plugin-contributions:cancel', idA1);
    assert.notEqual(crossWindowCancel.status, 200);
    assert.equal(f1.prepares(), 0);
  } finally {
    activeGate.release.resolve();
  }
  const firstRes = await firstSubmit;
  assert.equal(firstRes.status, 200, JSON.stringify(firstRes.body));
  assert.equal((await f1.waitComplete(a1, idA1)).operation?.status, 'succeeded');
  assert.equal(f1.prepares(), 1);
  assert.equal(f1.backend.uploads.length, 1);
  assert.equal(f1.commits(), 1);
  assert.equal((await b1.exec('plugin-contributions:discard', idB1)).status, 200);
  await f1.waitTempEmpty();

  const f2 = await createHarness(t);
  const a2 = await f2.openWindow();
  const b2 = await f2.openWindow();
  const idC1 = (await a2.exec('plugin-contributions:prepare', { instanceId: f2.instanceId })).body.result.preparedId as string;
  activeGate = { dir: f2.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const cancelledSubmit = a2.exec('plugin-contributions:submit', idC1);
  await activeGate.entered.promise;
  try {
    assert.equal((await a2.exec('plugin-contributions:cancel', idC1)).status, 200);
    assert.notEqual((await a2.exec('plugin-contributions:cancel', idC1)).status, 200);
  } finally {
    activeGate.release.resolve();
  }
  const cancelRes = await cancelledSubmit;
  assert.notEqual(cancelRes.status, 200);
  assert.equal(cancelRes.body.error?.code, 'MUTATION_CANCELLED', JSON.stringify(cancelRes.body));
  assert.equal(f2.prepares(), 0);
  assert.equal(f2.backend.uploads.length, 0);
  assert.equal(f2.commits(), 0);
  await f2.waitTempEmpty();

  const idC2 = (await b2.exec('plugin-contributions:prepare', { instanceId: f2.instanceId })).body.result.preparedId as string;
  assert.equal((await b2.exec('plugin-contributions:submit', idC2)).status, 200);
  assert.equal((await f2.waitComplete(b2, idC2)).operation?.status, 'succeeded');
  assert.equal(f2.prepares(), 1);
  assert.equal(f2.backend.uploads.length, 1);
  assert.equal(f2.commits(), 1);
  await f2.waitTempEmpty();

  const f3 = await createHarness(t);
  const a3 = await f3.openWindow();
  const b3 = await f3.openWindow();
  const idR1 = (await a3.exec('plugin-contributions:prepare', { instanceId: f3.instanceId })).body.result.preparedId as string;
  activeGate = { dir: f3.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const retiredSubmit = a3.exec('plugin-contributions:submit', idR1);
  await activeGate.entered.promise;
  try {
    assert.equal((await a3.retire()).status, 200);
  } finally {
    activeGate.release.resolve();
  }
  assert.notEqual((await retiredSubmit).status, 200);
  assert.equal(f3.prepares(), 0);
  await f3.waitTempEmpty();

  const idR2 = (await b3.exec('plugin-contributions:prepare', { instanceId: f3.instanceId })).body.result.preparedId as string;
  assert.equal((await b3.exec('plugin-contributions:submit', idR2)).status, 200);
  assert.equal((await f3.waitComplete(b3, idR2)).operation?.status, 'succeeded');
  assert.equal(f3.prepares(), 1);
  assert.equal(f3.backend.uploads.length, 1);
  assert.equal(f3.commits(), 1);
  await f3.waitTempEmpty();

  const f4 = await createHarness(t);
  const a4 = await f4.openWindow();
  const idH1 = (await a4.exec('plugin-contributions:prepare', { instanceId: f4.instanceId })).body.result.preparedId as string;
  activeGate = { dir: f4.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const heldSubmit = a4.exec('plugin-contributions:submit', idH1);
  await activeGate.entered.promise;
  try {
    f4.hold();
  } finally {
    activeGate.release.resolve();
  }
  assert.notEqual((await heldSubmit).status, 200);
  assert.equal(f4.prepares(), 0);
  await f4.waitTempEmpty();

  f4.state.held = false;
  const idH2 = (await a4.exec('plugin-contributions:prepare', { instanceId: f4.instanceId })).body.result.preparedId as string;
  assert.equal((await a4.exec('plugin-contributions:submit', idH2)).status, 200);
  assert.equal((await f4.waitComplete(a4, idH2)).operation?.status, 'succeeded');
  assert.equal(f4.prepares(), 1);
  assert.equal(f4.backend.uploads.length, 1);
  assert.equal(f4.commits(), 1);
  await f4.waitTempEmpty();
});

test('post-dispatch network failure and unconfirmed partial commit keep anti-duplicate claims intact across windows', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  const id1 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const id2 = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;

  const commitHit = Promise.withResolvers<void>();
  const commitHold = Promise.withResolvers<unknown>();
  f.backend.hooks.set(`POST /api/plugin-contributions/operations/${OPERATION}/commit`, () => commitHit.resolve());
  f.backend.replies.set(`POST /api/plugin-contributions/operations/${OPERATION}/commit`, commitHold.promise);

  assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);
  await commitHit.promise;
  assert.equal((await a.exec('plugin-contributions:cancel', id1)).status, 200);
  commitHold.resolve({ subject: { authority: f.backend.origin, membershipId: f.ownerId }, operationId: OPERATION, status: 'validating' });
  const view1 = await f.waitComplete(a, id1);
  assert.equal(view1.errorCode, 'MUTATION_CANCELLED');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);

  const crossWindowBlocked = await b.exec('plugin-contributions:submit', id2);
  assert.notEqual(crossWindowBlocked.status, 200);
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);

  f.backend.replies.delete(`POST /api/plugin-contributions/operations/${OPERATION}/commit`);
  const id3 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const reconciled = await a.exec('plugin-contributions:submit', id3);
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.equal((await f.waitComplete(a, id3)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
});

function isSubmissionAdmission(): boolean {
  const previous = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = Math.max(previous, 32);
    return (new Error().stack ?? '').includes('admitContributionSubmit');
  } finally {
    Error.stackTraceLimit = previous;
  }
}

test('same-account auth refresh during submission admission succeeds while foreign switch, ABA switch, and sign-out abort before dispatch', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const seedId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  assert.equal((await a.exec('plugin-contributions:submit', seedId)).status, 200);
  assert.equal((await f.waitComplete(a, seedId)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 1);
  await f.waitTempEmpty();

  const origOpendir = fs.promises.opendir.bind(fs.promises);
  let gate: { dir: string; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; armed: boolean } | null = null;
  t.after(() => gate?.release.resolve());
  t.mock.method(fs.promises, 'opendir', async (...args: Parameters<typeof origOpendir>) => {
    const target = String(args[0]);
    if (gate && gate.armed && (target === gate.dir || /^\/(?:\.vol|dev\/fd|proc\/self\/fd)\//.test(target))
      && isSubmissionAdmission()) {
      gate.armed = false;
      gate.entered.resolve();
      await gate.release.promise;
    }
    return origOpendir(...args);
  });

  const awaitAdmissionGate = async (pending: Promise<unknown>, active: NonNullable<typeof gate>) => {
    const winner = await Promise.race([
      active.entered.promise.then(() => 'entered' as const),
      pending.then(() => 'settled' as const, () => 'settled' as const),
    ]);
    assert.equal(winner, 'entered', 'Expected submit to reach admitContributionSubmit assertPreparedContent');
  };

  const sameId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const sameSubmit = a.exec('plugin-contributions:submit', sameId);
  await awaitAdmissionGate(sameSubmit, gate);
  try {
    f.auth.refreshSameAccount();
  } finally {
    gate.release.resolve();
  }
  const sameRes = await sameSubmit;
  assert.equal(sameRes.status, 200, JSON.stringify(sameRes.body));
  assert.equal((await f.waitComplete(a, sameId)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 2);
  assert.equal(f.backend.uploads.length, 2);
  assert.equal(f.commits(), 2);
  await f.waitTempEmpty();

  const abaId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const abaSubmit = a.exec('plugin-contributions:submit', abaId);
  await awaitAdmissionGate(abaSubmit, gate);
  try {
    f.auth.switchAccount('other-user');
    f.auth.switchAccount(f.ownerId);
  } finally {
    gate.release.resolve();
  }
  const abaRes = await abaSubmit;
  assert.notEqual(abaRes.status, 200, JSON.stringify(abaRes.body));
  assert.equal(abaRes.body.error?.code, 'MUTATION_CANCELLED', JSON.stringify(abaRes.body));
  assert.equal(f.prepares(), 2);
  await f.waitTempEmpty();

  const foreignId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const foreignSubmit = a.exec('plugin-contributions:submit', foreignId);
  await awaitAdmissionGate(foreignSubmit, gate);
  try {
    f.auth.switchAccount('foreign-user');
  } finally {
    gate.release.resolve();
  }
  const foreignRes = await foreignSubmit;
  assert.notEqual(foreignRes.status, 200, JSON.stringify(foreignRes.body));
  assert.equal(f.prepares(), 2);
  f.auth.switchAccount(f.ownerId);
  await f.waitTempEmpty();

  const signoutId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const signoutSubmit = a.exec('plugin-contributions:submit', signoutId);
  await awaitAdmissionGate(signoutSubmit, gate);
  try {
    f.auth.signOut();
  } finally {
    gate.release.resolve();
  }
  const signoutRes = await signoutSubmit;
  assert.notEqual(signoutRes.status, 200, JSON.stringify(signoutRes.body));
  assert.equal(f.prepares(), 2);
  f.auth.switchAccount(f.ownerId);
  await f.waitTempEmpty();

  const retryId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  assert.equal((await a.exec('plugin-contributions:submit', retryId)).status, 200);
  assert.equal((await f.waitComplete(a, retryId)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 3);
  await f.waitTempEmpty();
});

test('cancel and pre-dispatch tamper during submission admission stop before prepare without poisoning claims', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  const origOpendir = fs.promises.opendir.bind(fs.promises);
  let gate: { dir: string; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; armed: boolean } | null = null;
  t.after(() => gate?.release.resolve());
  t.mock.method(fs.promises, 'opendir', async (...args: Parameters<typeof origOpendir>) => {
    const target = String(args[0]);
    if (gate && gate.armed && (target === gate.dir || /^\/(?:\.vol|dev\/fd|proc\/self\/fd)\//.test(target))
      && isSubmissionAdmission()) {
      gate.armed = false;
      gate.entered.resolve();
      await gate.release.promise;
    }
    return origOpendir(...args);
  });

  const awaitAdmissionGate = async (pending: Promise<unknown>, active: NonNullable<typeof gate>) => {
    const winner = await Promise.race([
      active.entered.promise.then(() => 'entered' as const),
      pending.then(() => 'settled' as const, () => 'settled' as const),
    ]);
    assert.equal(winner, 'entered', 'Expected submit to reach admitContributionSubmit assertPreparedContent');
  };

  const cancelId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const cancelSubmit = a.exec('plugin-contributions:submit', cancelId);
  await awaitAdmissionGate(cancelSubmit, gate);
  try {
    const cancelled = await a.exec('plugin-contributions:cancel', cancelId);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  } finally {
    gate.release.resolve();
  }
  const cancelRes = await cancelSubmit;
  assert.notEqual(cancelRes.status, 200, JSON.stringify(cancelRes.body));
  assert.equal(cancelRes.body.error?.code, 'MUTATION_CANCELLED', JSON.stringify(cancelRes.body));
  assert.equal(f.prepares(), 0);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
  await f.waitTempEmpty();

  const tamperId = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const mainFile = path.join(f.installedDir, 'main.js');
  const origSource = fs.readFileSync(mainFile, 'utf8');
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const tamperSubmit = a.exec('plugin-contributions:submit', tamperId);
  await awaitAdmissionGate(tamperSubmit, gate);
  try {
    fs.writeFileSync(mainFile, 'export default 2;\n', 'utf8');
  } finally {
    gate.release.resolve();
  }
  const tamperRes = await tamperSubmit;
  assert.notEqual(tamperRes.status, 200, JSON.stringify(tamperRes.body));
  assert.equal(f.prepares(), 0);
  await f.waitTempEmpty();

  fs.writeFileSync(mainFile, origSource, 'utf8');
  const retryId = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  assert.equal((await b.exec('plugin-contributions:submit', retryId)).status, 200);
  assert.equal((await f.waitComplete(b, retryId)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.waitTempEmpty();
});

test('dead-window unconfirmed commit reconciles from same-account replacement window without re-upload while living window and transient hold stay safe', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  const id1 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const id2 = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;

  const commitHit = Promise.withResolvers<void>();
  const commitHold = Promise.withResolvers<unknown>();
  f.backend.hooks.set(`POST /api/plugin-contributions/operations/${OPERATION}/commit`, () => commitHit.resolve());
  f.backend.replies.set(`POST /api/plugin-contributions/operations/${OPERATION}/commit`, commitHold.promise);

  assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);
  await commitHit.promise;
  assert.equal((await a.exec('plugin-contributions:cancel', id1)).status, 200);
  commitHold.resolve({ subject: { authority: f.backend.origin, membershipId: f.ownerId }, operationId: OPERATION, status: 'validating' });
  const view1 = await f.waitComplete(a, id1);
  assert.equal(view1.errorCode, 'MUTATION_CANCELLED');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);

  assert.notEqual((await b.exec('plugin-contributions:submit', id2)).status, 200);
  assert.equal((await b.exec('plugin-contributions:discard', id2)).status, 200);
  assert.equal((await a.retire()).status, 200);

  const origOpendir = fs.promises.opendir.bind(fs.promises);
  let gate: { dir: string; entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; armed: boolean } | null = null;
  t.after(() => gate?.release.resolve());
  t.mock.method(fs.promises, 'opendir', async (...args: Parameters<typeof origOpendir>) => {
    const target = String(args[0]);
    if (gate && gate.armed && (target === gate.dir || /^\/(?:\.vol|dev\/fd|proc\/self\/fd)\//.test(target))
      && isSubmissionAdmission()) {
      gate.armed = false;
      gate.entered.resolve();
      await gate.release.promise;
    }
    return origOpendir(...args);
  });

  f.backend.replies.delete(`POST /api/plugin-contributions/operations/${OPERATION}/commit`);
  const idHeld = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  gate = { dir: f.installedDir, entered: Promise.withResolvers(), release: Promise.withResolvers(), armed: true };
  const heldRecover = b.exec('plugin-contributions:submit', idHeld);
  const winner = await Promise.race([
    gate.entered.promise.then(() => 'entered' as const),
    heldRecover.then(() => 'settled' as const, () => 'settled' as const),
  ]);
  assert.equal(winner, 'entered', 'Expected dead-window recovery to pass recoveryCheck and reach admitContributionSubmit');
  try {
    f.hold();
  } finally {
    gate.release.resolve();
  }
  assert.notEqual((await heldRecover).status, 200);
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.waitTempEmpty();

  f.state.held = false;
  const idRecover = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const recovered = await b.exec('plugin-contributions:submit', idRecover);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal((await f.waitComplete(b, idRecover)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 1);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  await f.waitTempEmpty();
});

test('a submission stopped during upload, before commit, frees the plugin for the next window while a lost commit receipt still blocks a resend', async t => {
  for (const stop of ['hold', 'drain', 'retire'] as const) {
    const f = await createHarness(t);
    const a = await f.openWindow();
    const first = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
    const uploading = Promise.withResolvers<void>(), uploaded = Promise.withResolvers<unknown>();
    f.backend.hooks.set('PUT /dev-local/member-upload', () => uploading.resolve());
    f.backend.replies.set('PUT /dev-local/member-upload', uploaded.promise);
    assert.equal((await a.exec('plugin-contributions:submit', first)).status, 200);
    await uploading.promise;
    if (stop === 'hold') f.hold();
    if (stop === 'drain') f.state.drained = false;
    if (stop === 'retire') assert.equal((await a.retire()).status, 200);
    uploaded.resolve({});
    await f.waitTempEmpty();
    f.backend.hooks.delete('PUT /dev-local/member-upload');
    f.backend.replies.delete('PUT /dev-local/member-upload');
    f.state.held = false;
    f.state.drained = true;
    assert.equal(f.commits(), 0, `${stop}: the stopped run never commits`);

    const b = await f.openWindow();
    const next = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
    const submitted = await b.exec('plugin-contributions:submit', next);
    assert.equal(submitted.status, 200, `${stop}: ${JSON.stringify(submitted.body)}`);
    assert.equal((await f.waitComplete(b, next)).operation?.status, 'succeeded');
    assert.equal(f.prepares(), 2);
    assert.equal(f.commits(), 1, `${stop}: only the next window commits`);
  }

  const f = await createHarness(t);
  const a = await f.openWindow();
  const first = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  f.state.afterFetch = async route => { if (route.endsWith('/commit')) throw new Error('receipt lost'); };
  assert.equal((await a.exec('plugin-contributions:submit', first)).status, 200);
  await f.waitTempEmpty();
  f.state.afterFetch = async () => {};
  assert.equal((await a.retire()).status, 200);
  const b = await f.openWindow();
  const next = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  await b.exec('plugin-contributions:submit', next);
  await f.waitTempEmpty();
  assert.equal(f.prepares(), 1, 'a commit whose receipt was lost is reconciled, never prepared again');
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
});

function interceptEviction(t: TestContext) {
  const evictionCallbacks: Array<() => void> = [];
  const evictionScheduled = Promise.withResolvers<void>();
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 30 * 60_000 && typeof fn === 'function') {
      evictionCallbacks.push(() => fn(...args));
      evictionScheduled.resolve();
      return { unref() { return this; }, ref() { return this; }, [Symbol.toPrimitive]() { return 0; } } as unknown as NodeJS.Timeout;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof globalThis.setTimeout);

  return async () => {
    await evictionScheduled.promise;
    assert.ok(evictionCallbacks.length >= 1, 'Expected completed submission to schedule 30-minute retention eviction');
    for (const run of evictionCallbacks.splice(0)) run();
  };
}

test('completed submission whose status was never polled past the 30-minute retention window does not lock out later submits', async t => {
  const evict = interceptEviction(t);
  const f = await createHarness(t);
  const a = await f.openWindow();
  const id1 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);

  await f.waitTempEmpty();
  await evict();

  const b = await f.openWindow();
  const id2 = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const retry = await b.exec('plugin-contributions:submit', id2);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal((await f.waitComplete(b, id2)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 2);
  assert.equal(f.commits(), 2);
});

for (const scenario of ['cancel upload', 'lost commit', 'lost prepare'] as const) {
  test(`submission recovery after retention eviction: ${scenario}`, async t => {
    const evict = interceptEviction(t);
    const f = await createHarness(t);
    const a = await f.openWindow();
    const first = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId;
    const upload = 'PUT /dev-local/member-upload';
    const uploading = Promise.withResolvers<void>(), response = Promise.withResolvers<unknown>();
    if (scenario === 'cancel upload') {
      f.backend.hooks.set(upload, () => uploading.resolve());
      f.backend.replies.set(upload, response.promise);
    } else {
      f.state.afterFetch = async route => {
        if (route.endsWith(scenario === 'lost commit' ? '/commit' : '/prepare')) throw new Error('receipt lost');
      };
    }
    assert.equal((await a.exec('plugin-contributions:submit', first)).status, 200);
    if (scenario === 'cancel upload') {
      await uploading.promise;
      assert.equal((await a.exec('plugin-contributions:cancel', first)).status, 200);
      response.resolve({});
      f.backend.hooks.delete(upload);
      f.backend.replies.delete(upload);
    }
    await f.waitTempEmpty();
    f.state.afterFetch = async () => {};
    assert.equal((await a.retire()).status, 200);
    await evict();

    const b = await f.openWindow();
    const next = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId;
    const retry = await b.exec('plugin-contributions:submit', next);
    if (scenario === 'lost prepare') {
      assert.equal(retry.body.error.code, 'PRECONDITION_FAILED');
      assert.equal(f.prepares(), 1);
      assert.equal(f.commits(), 0);
      return;
    }
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal((await f.waitComplete(b, next)).operation?.status, 'succeeded');
    assert.equal(f.prepares(), scenario === 'cancel upload' ? 2 : 1);
    if (scenario === 'lost commit') assert.equal(f.backend.uploads.length, 1);
    assert.equal(f.commits(), 1);
  });
}

test('prepare rejected with HTTP 429 clears the claim without polling and allows immediate retry', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const id1 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;

  const prepareRoute = 'POST /api/plugin-contributions/prepare';
  f.backend.statuses.set(prepareRoute, 429);
  f.backend.replies.set(prepareRoute, { error: { code: 'RATE_LIMITED', message: 'rate limited' } });

  assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);
  await f.waitTempEmpty();
  assert.equal(f.prepares(), 1);
  assert.equal(f.commits(), 0);

  f.backend.statuses.delete(prepareRoute);
  f.backend.replies.delete(prepareRoute);

  const b = await f.openWindow();
  const id2 = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const retry = await b.exec('plugin-contributions:submit', id2);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal((await f.waitComplete(b, id2)).operation?.status, 'succeeded');
  assert.equal(f.prepares(), 2);
  assert.equal(f.commits(), 1);
});

for (const failure of [
  { name: 'ECONNREFUSED', makeError: () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }) }) },
  { name: 'ENOTFOUND', makeError: () => new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }) },
  { name: 'ENETUNREACH', makeError: () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH', syscall: 'connect' }) }) },
  {
    name: 'AggregateError pre-connect',
    makeError: () => new TypeError('fetch failed', {
      cause: new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED ::1:443'), { code: 'ECONNREFUSED', syscall: 'connect' }),
        Object.assign(new Error('connect ENETUNREACH 127.0.0.1:443'), { code: 'ENETUNREACH', syscall: 'connect' }),
      ], 'connect failed'),
    }),
  },
] as const) {
  test(`prepare pre-connect network failure (${failure.name}) clears the claim and allows retry`, async t => {
    const f = await createHarness(t);
    const a = await f.openWindow();
    const id1 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;

    f.setBeforeFetch(pathname => {
      if (pathname.endsWith('/prepare')) throw failure.makeError();
    });

    assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);
    await f.waitTempEmpty();
    assert.equal(f.prepares(), 0);
    assert.equal(f.commits(), 0);

    f.setBeforeFetch(() => {});

    const b = await f.openWindow();
    const id2 = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
    const retry = await b.exec('plugin-contributions:submit', id2);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal((await f.waitComplete(b, id2)).operation?.status, 'succeeded');
    assert.equal(f.prepares(), 1);
    assert.equal(f.commits(), 1);
  });
}

test('prepare post-dispatch ECONNRESET keeps the anti-duplicate claim intact', async t => {
  const f = await createHarness(t);
  const a = await f.openWindow();
  const id1 = (await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;

  f.state.afterFetch = async pathname => {
    if (pathname.endsWith('/prepare')) {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    }
  };

  assert.equal((await a.exec('plugin-contributions:submit', id1)).status, 200);
  await f.waitTempEmpty();
  assert.equal(f.prepares(), 1);
  assert.equal(f.commits(), 0);

  f.state.afterFetch = async () => {};

  const b = await f.openWindow();
  const id2 = (await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).body.result.preparedId as string;
  const retry = await b.exec('plugin-contributions:submit', id2);
  assert.notEqual(retry.status, 200);
  assert.equal(retry.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(retry.body));
  assert.equal(f.prepares(), 1);
  assert.equal(f.commits(), 0);
});
