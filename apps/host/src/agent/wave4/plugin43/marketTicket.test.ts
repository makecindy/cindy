import { createServer } from 'node:http';
import { createHostPluginLifecycle } from '../../../assembly/plugin-lifecycle-stage5.js';
import { PluginMarketLedger } from '../../../../../desktop/src/main/plugin-market/ledger.js';
import type { MarketInstallAccess } from '../../../plugins/market-install.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { WindowConfirmationBridge } from '../../../../../desktop/src/main/windowConfirmationBridge.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import type { GhostInstallConsentRequest } from '../../../../../desktop/src/shared/ghostInstallConsent.js';
import { isIpcError } from '../../../../../desktop/src/shared/ipc-errors.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createMarketTicketRuntime } from './marketTicket.js';

const ownerId = 'market-owner';
const manifestId = 'market-test';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const base = nodeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'p10-')));
  cleanup.after(() => fs.rm(base, { recursive: true, force: true }));
  const original = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  cleanup.after(() => {
    if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = original;
  });
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  const importSource = path.join(base, 'retired');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(importSource);
  const layout = hostRuntimeLayout();
  const state = { held: false, holdGeneration: 0, authorized: true, cutover: true };
  const occupancy = await admitHostProfile(profileDir, layout.drizzleDir, {
    target: profileDir, importSource,
    assertCurrent() { if (!state.cutover) throw new Error('cutover changed'); },
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  configureAppDataDir(path.join(base, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager: ReturnType<typeof createHostGhostManager> = createHostGhostManager({
    userDataDir: profileDir, ownerId, trustedSeedRoots: [path.join(base, 'seeds')],
    onUninstallSourceState: (source, context) => runtime.cleanupUninstalledSource(source, context),
  });
  cleanup.after(() => manager.disposeNotificationIndex());
  const db = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = db.db;
  const client = createDbClientForHandle({ db: raw, drizzle: db.drizzle });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); raw.close(); });
  const runtime = await createHostPluginRuntime({
    profileDir, ownerId, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write: () => assert.fail('credential write'), remove: () => assert.fail('credential removal') },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined, invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  const documents = createHostDocumentRegistry();
  const registry = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  function window(id: number) {
    const stream = new AbortController();
    const scope = { instance: 'test-host', document: randomUUID(), owner, stream: { id: randomUUID(), signal: stream.signal } };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    cleanup.after(() => stream.abort());
    function request() {
      const controller = new AbortController();
      const checks: Array<() => boolean> = [];
      const finish: Array<() => void> = [];
      const caller: HostIpcHandlerContext = {
        owner, caller: 'local', callerDocument: scope.document, signal: controller.signal,
        assertCallerAuthorized() { getHostDocumentLifetime(caller); },
        registerReplyCheck: check => checks.push(check), onReplyFinished: done => finish.push(done),
      };
      documents.bind(caller, scope, ticket, () => state.authorized, false, []);
      registry.bindAuthenticatedRequest(caller, { connection, document: scope.document, owner, signal: getHostDocumentLifetime(caller) });
      return { caller, abort: () => controller.abort(), finish: () => finish.forEach(done => done()),
        deliver: () => checks.length > 0 && checks.every(check => check()) };
    }
    const connection = Symbol();
    return { request, id, connection, disconnect: () => stream.abort(), retire: () => documents.control(scope, 'retire', 0, ticket, 0) };
  }
  const first = window(1), second = window(2);
  const request = first.request();
  const service = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => lease });
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const record = () => ledger.installationForPlugin({ ghostId: manifestId, namespace: null });
  const id = 'c' + 'a'.repeat(24), releaseId = 'c' + 'b'.repeat(24);
  const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: manifestId, name: 'Market tool',
    kind: 'chip', version: '1.0.0', entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] };
  const bytes = await fs.readFile(await writeTestCindyPackage(path.join(base, 'plugin.cindy'), manifest, { 'main.js': '' }));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const detail = { id, ghostId: manifestId, scope: 'public', namespace: null, organizationId: null, defaultInstall: false,
    currentRelease: { id: releaseId, version: manifest.version, manifest, sizeBytes: bytes.length, sha256 } };
  const selected = structuredClone(detail);
  const ticket = { pluginId: id, ghostId: manifestId, releaseId, namespace: null, sizeBytes: bytes.length,
    sha256, expiresAt: new Date(Date.now() + 120_000).toISOString() };
  const hooks: { approve?(file: string): Promise<boolean | void>; committed?(): void } = {};
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === '/dev-local/object') {
      res.end(bytes);
    } else if (req.url === '/resolve') res.end(JSON.stringify({ results: [{ key: 'selected', status: 'available', plugin: selected }] }));
    else if (req.url === '/detail') res.end(JSON.stringify(detail));
    else if (req.url === '/ticket') res.end(JSON.stringify({ ...ticket, url: endpoint + '/dev-local/object' }));
    else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const read = async (route: string) => (await fetch(endpoint + route)).json();
  const api = {
    resolve: () => read('/resolve'), detail: () => read('/detail'), download: () => read('/ticket'),
  } as MarketInstallAccess['api'];
  const bridge = new WindowConfirmationBridge<Omit<GhostInstallConsentRequest, 'requestId'>>();
  cleanup.after(() => bridge.cancelAll());
  const progress = new Map([[first.connection, [] as string[]], [second.connection, [] as string[]]]);
  const marks: string[] = [];
  let staged = '', prompts = 0, commits = 0;
  const inspect = manager.inspect.bind(manager);
  t.mock.method(manager, 'inspect', async (...args: Parameters<typeof inspect>) => {
    const name = path.basename(args[0]);
    const tempRoot = nodeFs.realpathSync.native(os.tmpdir());
    const dir = nodeFs.readdirSync(tempRoot).find(d => d.startsWith('cindy-market-install-') && nodeFs.existsSync(path.join(tempRoot, d, name)));
    assert.ok(dir);
    staged = path.join(tempRoot, dir, name);
    return inspect(...args);
  });
  const install = manager.install.bind(manager);
  t.mock.method(manager, 'install', async (...args: Parameters<typeof install>) => {
    const result = await install(...args);
    if ('ghost' in result) {
      commits++;
      hooks.committed?.();
    }
    return result;
  });
  const run = createMarketTicketRuntime({
    admission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.holdGeneration, assertWritable: () => lease.assertCurrent() },
    lease: () => lease, plugins: () => runtime,
    lifecycle(plugins) { assert.equal(plugins, runtime); return service; },
    captureDocument: (caller, guard) => registry.capture(caller, getActiveDataOwnerPushStamp, guard),
    access: () => ({ api, endpoint: () => endpoint, urlOptions: { developmentObjectOrigin: endpoint }, fetch }),
    prompt: scope => async payload => {
      assert.equal(scope.registration.connection, first.connection);
      let requestId = '';
      const pending = bridge.request({ id: first.id, send(value) { prompts++; requestId = value.requestId; return true; },
        dismiss() {} }, payload, { signal: scope.signal });
      assert.equal(bridge.resolve(second.id, requestId, true), false);
      let decision: boolean | void;
      try {
        decision = await hooks.approve?.(staged);
      } catch (error) {
        bridge.resolve(first.id, requestId, false);
        await pending.catch(() => {});
        throw error;
      }
      bridge.resolve(first.id, requestId, decision !== false);
      return pending;
    },
    progress(scope, event) { progress.get(scope.registration.connection)!.push(event.download.phase); },
    markInstalled(stamp, instance) { assert.deepEqual(owner, stamp); marks.push(instance); },
  });
  return { run: (caller = request.caller) => run(caller, id, { expectedReleaseId: releaseId, allowSourceReplacement: false }), request, first, second,
    hooks, state, lease, client, record, marks, requests, progress, ticket, selected, manager, bytes,
    ledgerPath: runtime.root('plugin-market', 'ledger.v1.json'),
    counts: () => ({ prompts, commits }), staged: () => staged };
}

test('one original window receives the verified release and progress through settlement', async t => {
  const f = await fixture(t);
  const { ghost } = await f.run();
  assert.equal(ghost.manifest.id, manifestId);
  assert.equal(f.record()?.sha256, f.ticket.sha256);
  assert.equal(f.record()?.releaseId, f.ticket.releaseId);
  assert.equal(f.manager.readApprovedInstallReceipt(manifestId)?.packageSha256, f.ticket.sha256);
  assert.deepEqual(f.requests, ['/resolve', '/detail', '/ticket', '/dev-local/object']);
  assert.deepEqual(f.counts(), { prompts: 1, commits: 1 });
  assert.equal(f.marks.length, 1);
  assert.equal(f.request.deliver(), true);
  assert.ok(f.progress.get(f.first.connection)?.includes('installing'));
  assert.equal(f.progress.get(f.first.connection)?.at(-1), 'completed');
  assert.deepEqual(f.progress.get(f.second.connection), []);
  assert.equal(nodeFs.existsSync(f.staged()), false);
  f.first.retire();
  assert.equal(f.request.deliver(), false);
});

test('unregistered document and device cannot begin discovery', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({ ...f.request.caller }));
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'plugin-market:install' }, () => f.run()));
  assert.deepEqual(f.requests, []);
});

for (const mismatch of ['version', 'sha', 'release', 'expired']) {
  test('reject mismatched ' + mismatch + ' before the object request', async t => {
    const f = await fixture(t);
    if (mismatch === 'version') f.selected.currentRelease.version = '2.0.0';
    if (mismatch === 'sha') f.ticket.sha256 = 'f'.repeat(64);
    if (mismatch === 'release') f.ticket.releaseId = 'c' + 'd'.repeat(24);
    if (mismatch === 'expired') f.ticket.expiresAt = new Date(0).toISOString();
    await assert.rejects(f.run());
    assert.deepEqual(f.requests, mismatch === 'version' ? ['/resolve', '/detail'] : ['/resolve', '/detail', '/ticket']);
    assert.deepEqual(f.counts(), { prompts: 0, commits: 0 });
    assert.ok(!f.record());
  });
}

type InjectionStage = 'beforeStat' | 'beforeRead' | 'rename' | 'symlink' | 'writeFile' | 'verify';
type InjectionFailure = { stage: InjectionStage; error: unknown };

function isWindowsRenameBusy(error: unknown): error is NodeJS.ErrnoException {
  if (process.platform !== 'win32') return false;
  const errno = error as NodeJS.ErrnoException | null | undefined;
  return errno?.code === 'EBUSY' && errno?.syscall === 'rename';
}

function formatInjectionFailure(replacement: string, failure: InjectionFailure) {
  const err = failure.error instanceof Error ? failure.error : undefined;
  const errno = failure.error as NodeJS.ErrnoException | null | undefined;
  const type = err ? err.name : typeof failure.error;
  const code = typeof errno?.code === 'string' ? errno.code : 'NONE';
  const syscall = typeof errno?.syscall === 'string' ? ` syscall=${errno.syscall}` : '';
  const detail = err ? err.message : String(failure.error);
  return new Error(
    `approve hook injection failed (${replacement}) at ${failure.stage} [type=${type} code=${code}${syscall}]: ${detail}`,
    { cause: failure.error },
  );
}

for (const replacement of ['file', 'symlink', 'identical']) {
  test('preserve successor ' + replacement + ' at the download path', async t => {
    const f = await fixture(t);
    let injected = false;
    let injectionFailure: InjectionFailure | undefined;
    let renameBusy: NodeJS.ErrnoException | undefined;
    let busyVerified = false;
    let busyCheckFailure: unknown;
    async function runInjectionStep<T>(stage: InjectionStage, step: () => Promise<T>): Promise<T> {
      try {
        return await step();
      } catch (error) {
        injectionFailure = { stage, error };
        throw error;
      }
    }
    f.hooks.approve = async file => {
      t.after(() => fs.rm(path.dirname(file), { recursive: true, force: true }));
      const beforeStat = await runInjectionStep('beforeStat', () => fs.lstat(file, { bigint: true }));
      const beforeBytes = await runInjectionStep('beforeRead', () => fs.readFile(file));
      try {
        await fs.rename(file, file + '.saved');
      } catch (error) {
        if (isWindowsRenameBusy(error)) {
          renameBusy = error;
        } else {
          injectionFailure = { stage: 'rename', error };
          throw error;
        }
      }
      if (renameBusy) {
        try {
          assert.equal(beforeStat.isFile(), true);
          assert.equal(beforeStat.isSymbolicLink(), false);
          assert.notEqual(beforeStat.ino, 0n);
          const afterStat = await fs.lstat(file, { bigint: true });
          assert.equal(afterStat.isFile(), true);
          assert.equal(afterStat.isSymbolicLink(), false);
          assert.equal(afterStat.dev, beforeStat.dev);
          assert.equal(afterStat.ino, beforeStat.ino);
          assert.equal(afterStat.birthtimeNs, beforeStat.birthtimeNs);
          assert.equal(afterStat.size, beforeStat.size);
          assert.equal(afterStat.nlink, beforeStat.nlink);
          assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs);
          const afterBytes = await fs.readFile(file);
          assert.deepEqual(afterBytes, beforeBytes);
          assert.deepEqual(afterBytes, f.bytes);
          assert.equal(nodeFs.existsSync(file + '.saved'), false);
          busyVerified = true;
        } catch (error) {
          busyCheckFailure = error;
          throw error;
        }
        return false;
      }
      if (replacement === 'symlink') await runInjectionStep('symlink', () => fs.symlink(file + '.saved', file));
      else await runInjectionStep('writeFile', () => fs.writeFile(file, replacement === 'file' ? 'successor' : f.bytes));
      const stat = await runInjectionStep('verify', () => fs.lstat(file));
      if (stat.isSymbolicLink() !== (replacement === 'symlink')) {
        const error = new assert.AssertionError({
          message: `expected ${replacement} replacement at ${file}`,
          actual: stat.isSymbolicLink(),
          expected: replacement === 'symlink',
        });
        injectionFailure = { stage: 'verify', error };
        throw error;
      }
      injected = true;
    };
    let runError: unknown;
    let rejected = false;
    try {
      await f.run();
    } catch (error) {
      rejected = true;
      runError = error;
    }
    if (busyCheckFailure) throw busyCheckFailure;
    if (injectionFailure) throw formatInjectionFailure(replacement, injectionFailure);
    if (renameBusy) {
      assert.equal(busyVerified, true, `expected ${replacement} rename-EBUSY pre-cleanup check to complete`);
      assert.equal(injected, false);
      assert.equal(rejected, true, `expected run to end with MUTATION_CANCELLED after ${replacement} rename EBUSY veto`);
      assert.ok(isIpcError(runError), `expected IPC error after ${replacement} rename EBUSY veto`);
      assert.equal(runError.code, 'MUTATION_CANCELLED');
      assert.deepEqual(f.counts(), { prompts: 1, commits: 0 });
      assert.ok(!f.record());
      assert.ok(!f.manager.readApprovedInstallReceipt(manifestId));
      assert.deepEqual(f.marks, []);
      t.diagnostic(
        `[marketTicket:${replacement}] branch=windows-rename-ebusy-veto (rename failed with code=${renameBusy.code} syscall=${renameBusy.syscall}; original staged file verified unchanged before cleanup; consent vetoed -> MUTATION_CANCELLED; successor not verified)`,
      );
      return;
    }
    if (!injected) throw new Error(`expected ${replacement} replacement injection to complete before run settled`, { cause: runError });
    assert.equal(rejected, true, `expected run to reject after ${replacement} replacement`);
    assert.ok(runError instanceof Error);
    assert.equal(isIpcError(runError) && runError.code === 'MUTATION_CANCELLED', false);
    assert.equal((await fs.lstat(f.staged())).isSymbolicLink(), replacement === 'symlink');
    assert.deepEqual(await fs.readFile(f.staged()), replacement === 'file' ? Buffer.from('successor') : f.bytes);
    assert.ok(!f.record());
    assert.ok(!f.manager.readApprovedInstallReceipt(manifestId));
    assert.deepEqual(f.marks, []);
    assert.deepEqual(f.counts(), { prompts: 1, commits: 0 });
    t.diagnostic(
      `[marketTicket:${replacement}] branch=real-successor-rejected (replacement completed and preserved; product rejected install with 0 commits)`,
    );
  });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const changes: Record<string, (f: Fixture) => void> = {
  hold: f => { f.state.held = true; f.state.holdGeneration++; },
  database: f => setCurrentDbClient(f.client, ownerId),
  account: () => { commitVolatileAppSession('cloud', 'other', true); },
  epoch: () => { commitVolatileAppSession('cloud', ownerId, true); },
  lease: f => f.lease.release(),
  retire: f => f.first.retire(),
  revoked: f => { f.state.authorized = false; },
  abort: f => f.request.abort(),
};
for (const [name, change] of Object.entries(changes)) {
  test('before placement refuses ' + name + ' without publishing', async t => {
    const f = await fixture(t);
    f.hooks.approve = async () => change(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.counts(), { prompts: 1, commits: 0 });
    assert.ok(!f.record());
    assert.ok(!f.manager.readApprovedInstallReceipt(manifestId));
    assert.deepEqual(f.marks, []);
  });
  test('after commit checks ' + name + ' and publishes once', async t => {
    const f = await fixture(t);
    f.hooks.committed = () => change(f);
    if (name === 'hold') {
      assert.equal((await f.run()).ghost.manifest.id, manifestId);
      assert.equal(f.progress.get(f.first.connection)?.at(-1), 'completed');
    } else await assert.rejects(f.run());
    assert.equal(f.request.deliver(), name === 'hold');
    assert.deepEqual(f.counts(), { prompts: 1, commits: 1 });
    assert.equal(f.record()?.sha256, f.ticket.sha256);
    assert.deepEqual(f.marks, []);
  });
}

test('a hold after exclusive open prevents the first byte of the package', async t => {
  const f = await fixture(t);
  const open = fs.open;
  let opened = false, writes = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (String(args[0]).endsWith('.cindy.part')) {
      opened = true;
      f.state.held = true;
      const write = file.writeFile.bind(file);
      t.mock.method(file, 'writeFile', (...params: Parameters<typeof write>) => { writes++; return write(...params); });
    }
    return file;
  });
  await assert.rejects(f.run());
  assert.ok(opened);
  assert.equal(writes, 0);
  assert.deepEqual(f.counts(), { prompts: 0, commits: 0 });
  assert.ok(!f.record());
});

test('in-place edits after inspection cannot change the approved package', async t => {
  const f = await fixture(t);
  const modified = Buffer.alloc(f.bytes.length);
  let injected = false;
  let injectionFailure: InjectionFailure | undefined;
  f.hooks.approve = async file => {
    t.after(() => fs.rm(path.dirname(file), { recursive: true, force: true }));
    try {
      await fs.writeFile(file, modified);
    } catch (error) {
      injectionFailure = { stage: 'writeFile', error };
      throw error;
    }
    injected = true;
  };
  let runError: unknown;
  let rejected = false;
  try {
    await f.run();
  } catch (error) {
    rejected = true;
    runError = error;
  }
  if (injectionFailure) throw formatInjectionFailure('in-place', injectionFailure);
  if (!injected) throw new Error('expected in-place edit injection to complete before run settled', { cause: runError });
  assert.equal(rejected, true);
  assert.ok(runError instanceof Error);
  assert.deepEqual(await fs.readFile(f.staged()), modified);
  assert.deepEqual(f.counts(), { prompts: 1, commits: 0 });
  assert.ok(!f.record());
});

test('reply cannot follow a substituted ledger route', async t => {
  const f = await fixture(t);
  await f.run();
  assert.equal(f.request.deliver(), true);
  const data = await fs.readFile(f.ledgerPath, 'utf8');
  await fs.writeFile(f.ledgerPath, data.replaceAll(f.ticket.sha256, 'f'.repeat(64)));
  assert.equal(f.record()?.sha256, 'f'.repeat(64));
  assert.equal(f.request.deliver(), false);
  assert.deepEqual(f.counts(), { prompts: 1, commits: 1 });
});
