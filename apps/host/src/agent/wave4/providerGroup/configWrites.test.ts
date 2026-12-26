import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { MAKER_PUSH } from '../../../../../desktop/src/main/maker-ipc/channels.js';
import { createProviderGroupBindings } from '../../../../../desktop/src/main/provider-group/bindings.js';
import { createProviderGroupStore } from '../../../../../desktop/src/main/provider-group/storeCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { PROVIDER_GROUP_IPC, type ProviderGroupCandidate, type ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { holdError } from '../../profile-hold.js';
import { createProviderGroupConfigWrites, isProviderGroupConfigWriteAction, PROVIDER_GROUP_CONFIG_WRITE_ACTIONS } from './configWrites.js';

const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const MINI = { key: 'device:mini:anthropic-1a2b3c4d', kind: 'device' as const, agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false };
const KEY_LOCAL = { ...LOCAL, providerId: 'work-key' };
const CANDIDATES: ProviderGroupCandidate[] = [{ key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' }];
const apiView = (id: string) => ({
  id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex'], connected: true,
  models: { codex: [{ id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
  routing: { codex: { upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } },
}) as unknown as ProviderView;

function fileIdentity(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.mtimeNs, stat.size].map(String).join(':') + ':' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = file + '.seed-' + randomUUID();
  fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value));
  fs.renameSync(tmp, file);
}
const gate = () => { let open!: () => void; return { open: () => open(), promise: new Promise<void>(resolve => { open = resolve; }) }; };

async function openProfile(ownerId = 'owner-a') {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'pg-config-writes-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout(), vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  let held = () => false;
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const setDb = (nextOwner = ownerId) => setCurrentDbClient(db, nextOwner);
  setDb();
  return {
    dir, profile, lease, ownerId, setDb, release: occupancy.release, watch(check: () => boolean) { held = check; },
    async close() {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      commitVolatileAppSession('signed-out', null, true);
      clearCurrentDbClient();
      await db.dispose();
      opened.db.close();
      occupancy.release();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

function fixture(t: TestContext, options: {
  env?: Awaited<ReturnType<typeof openProfile>>;
  initialGroups?: Record<string, unknown>;
  initialBindings?: Record<string, { providerId: string; memberKey: string; at: number }>;
  syncFastPolicy?: (providerId: string, assertWritable: () => void) => Promise<void>;
} = {}) {
  const env = options.env ?? host, ownerId = 'owner-' + randomUUID().slice(0, 8);
  let endBoundary: (() => void) | null = null;
  configureHostOwner({ userDataDir: env.profile, ownerId, mode: 'cloud' });
  env.setDb(ownerId);
  const state = { held: false, generation: 0, authorized: true, writable: true, detachedRouter: false, leaseOverride: undefined as typeof env.lease | null | undefined };
  const hold = () => { state.held = true; state.generation++; };
  env.watch(() => state.held);
  t.after(() => { endBoundary?.(); env.watch(() => false); configureHostOwner({ userDataDir: host.profile, ownerId: host.ownerId, mode: 'cloud' }); host.setDb(host.ownerId); });

  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const files = { groups: ownerScopedUserDataPath('provider-group-prefs.json'), bindings: ownerScopedUserDataPath('provider-group-bindings.json') };
  if (options.initialGroups) writeJsonAtomic(files.groups, { groups: options.initialGroups });
  if (options.initialBindings) writeJsonAtomic(files.bindings, { sessions: options.initialBindings });

  const groups = createProviderGroupStore({ withAvailabilityPolicyMutation: (_id, work) => work() });
  const bindings = createProviderGroupBindings(groups);
  let pruneCalls = 0;
  const hooks = { listCandidates: async () => CANDIDATES, beforePrune: async () => {}, onTempWrite: () => {}, onBeforeRename: (_to: string) => {}, onAfterRename: (_to: string) => {} };
  const origWriteFile = fs.writeFileSync, origRename = fs.renameSync;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof origWriteFile>) => { if (typeof args[0] === 'number') hooks.onTempWrite(); return origWriteFile(...args); });
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const dst = String(to);
    if (dst === files.groups || dst === files.bindings) hooks.onBeforeRename(dst);
    origRename(from, to);
    if (dst === files.groups || dst === files.bindings) hooks.onAfterRename(dst);
  });

  const broadcasts: Array<{ channel: string; payload: unknown; ownerStamp: HostIpcOwnerStamp }> = [];
  const taps: Array<{ channel: string; payload: unknown; ownerStamp: HostIpcOwnerStamp }> = [];
  const sideEffects: string[] = [];
  const router = { view: async (providerId: string) => ({ providerId, config: groups.readProviderGroup(providerId), members: [] }) };
  const directory = { listCandidates: async () => hooks.listCandidates() };
  const writes = createProviderGroupConfigWrites({
    profileDir: env.profile, admission: () => state.leaseOverride !== undefined ? state.leaseOverride : env.lease,
    profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held,
    assertWritable: () => { if (state.held) throw holdError('Fixture profile is held'); },
    groups, bindings: { pruneProviderGroupBindings: async (...args) => { pruneCalls += 1; await hooks.beforePrune(); return bindings.pruneProviderGroupBindings(...args); } },
    withAvailabilityPolicyMutation: async (_id, work) => work(), router: () => state.detachedRouter ? null : router, directory: () => directory,
    listLocalAccounts: async () => [apiView('work-key'), apiView('lab-key')],
    broadcast: (channel, payload, ownerStamp) => { broadcasts.push({ channel, payload, ownerStamp }); },
    tapBroadcast: (channel, payload, ownerStamp) => { taps.push({ channel, payload, ownerStamp }); },
    ...(options.syncFastPolicy ? { syncFastPolicy: options.syncFastPolicy } : {}),
    supportsFastPolicy: id => id === 'anthropic',
    notifyShareCatalogChanged: id => sideEffects.push('share:' + id), onGroupChanged: id => sideEffects.push('changed:' + id),
    reshare: { summary: () => null, refreshIfStale: () => sideEffects.push('reshare-refresh'), kick: r => sideEffects.push('kick:' + r) },
  });

  const registry = createRequestDocumentRegistry();
  function window() {
    const life = new AbortController(), owner = getActiveDataOwnerPushStamp();
    const registration = { connection: Symbol(), document: randomUUID(), owner, signal: life.signal };
    const checks: Array<() => boolean> = [], done: Array<() => void> = [];
    const request: HostIpcHandlerContext = {
      caller: 'local', callerDocument: registration.document, owner, signal: new AbortController().signal,
      assertCallerAuthorized() { if (!state.authorized) throw new Error('Retired'); },
      registerReplyCheck: check => checks.push(check), onReplyFinished: fn => done.push(fn),
    };
    registry.bindAuthenticatedRequest(request, registration);
    const grant = registry.capture(request, getActiveDataOwnerPushStamp, { assertCurrent: env.lease.assertDeliveryCurrent })!;
    const bind = () => writes.capture(request, { ...grant, assertBeforeCommit() { if (!state.writable) throw new Error('Write permission lost'); } });
    return { bind, retire: () => life.abort(), valid: () => checks.every(c => c()), finish: () => done.forEach(fn => fn()) };
  }
  function linked(options: { controller?: string } = {}) {
    const controller = options.controller ?? 'peer-1', life = new AbortController(), owner = getActiveDataOwnerPushStamp();
    const link = { alive: true, writable: true, ctx: { controllerDeviceId: controller, channel: 'maker:provider-group:remote' } };
    const source = {
      owner, signal: life.signal,
      assertCurrent() { if (!link.alive) throw new Error('Peer disconnected'); },
      assertBeforeCommit() { if (!link.alive || !link.writable) throw new Error('Write permission lost'); },
    };
    const run = async (cmd: unknown) => runDeviceLinkInvokeContext(link.ctx, () => writes.captureLinked(source)(cmd));
    return { link, run, abort: () => life.abort(), bind: () => {
      const runner = runDeviceLinkInvokeContext(link.ctx, () => writes.captureLinked(source));
      return async (cmd: unknown) => runDeviceLinkInvokeContext(link.ctx, () => runner(cmd));
    }, outside: () => writes.captureLinked(source) };
  }
  return {
    ownerId, ownerDir, files, state, groups, bindings, hooks, broadcasts, taps, sideEffects, window, linked,
    run: (cmd: unknown) => window().bind()(cmd), hold, beginBoundary: () => { endBoundary = beginAppSessionBoundary(); },
    pruneCalls: () => pruneCalls, snapshot: () => ({ groups: fileIdentity(files.groups), bindings: fileIdentity(files.bindings) }),
  };
}

test('covers all 6 config write actions, pruning, fast-policy error, and single original-account broadcast', async t => {
  assert.deepEqual([...PROVIDER_GROUP_CONFIG_WRITE_ACTIONS], ['save', 'save-if-current', 'delete', 'delete-if-current', 'account-allocation', 'account-remove']);
  assert.equal(isProviderGroupConfigWriteAction('save-if-current'), true);
  assert.equal(isProviderGroupConfigWriteAction('get'), false);
  let failFast = false;
  const f = fixture(t, {
    initialGroups: { 'work-key': { members: [KEY_LOCAL], localAccountIds: ['lab-key'] } },
    initialBindings: {
      's-local': { providerId: 'anthropic', memberKey: 'local', at: 1 }, 's-mini': { providerId: 'anthropic', memberKey: MINI.key, at: 1 },
      's-lab': { providerId: 'work-key', memberKey: 'local:lab-key', at: 1 }, 's-keep': { providerId: 'work-key', memberKey: 'local', at: 1 },
    },
    syncFastPolicy: async () => { if (failFast) throw new Error('native busy'); },
  });
  const stamp = getActiveDataOwnerPushStamp();
  const saved = await f.run({ action: 'save', providerId: 'anthropic', config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] } }) as { config: ProviderGroupConfig };
  assert.equal(saved.config.members[1].label, 'Mac mini');
  assert.deepEqual(f.broadcasts.map(b => [b.channel, b.ownerStamp]), [[PROVIDER_GROUP_IPC.CHANGED, stamp], [MAKER_PUSH.PROVIDER_CHANGED, stamp]]);
  assert.equal(f.taps.length, 1);
  assert.ok(f.sideEffects.includes('kick:group') && f.sideEffects.includes('share:anthropic'));
  f.broadcasts.length = 0;
  const narrowed = await f.run({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: saved.config, config: { ...saved.config, members: [LOCAL] } }) as { config: ProviderGroupConfig };
  assert.deepEqual(narrowed.config.members.map(m => m.key), ['local']);
  assert.equal(f.bindings.readProviderGroupBinding('s-mini'), null);
  assert.equal(f.bindings.isProviderGroupReleased('s-mini', { providerId: 'anthropic' }), true);
  assert.notEqual(f.bindings.readProviderGroupBinding('s-local'), null);
  assert.equal((await f.run({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: narrowed.config }) as { config: null }).config, null);
  assert.equal(f.bindings.readProviderGroupBinding('s-local'), null);
  await f.run({ action: 'save', providerId: 'anthropic', config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } });
  failFast = true;
  f.broadcasts.length = 0;
  await assert.rejects(f.run({ action: 'delete', providerId: 'anthropic' }), /native busy/);
  assert.equal(f.groups.readProviderGroup('anthropic'), null);
  assert.equal(f.broadcasts.filter(b => b.channel === PROVIDER_GROUP_IPC.CHANGED).length, 1);
  f.broadcasts.length = 0;
  const workBefore = f.groups.readProviderGroup('work-key')!;
  const allocated = await f.run({ action: 'account-allocation', providerId: 'work-key', expectedConfig: workBefore, edit: { accountId: 'lab-key', weight: 3 } }) as ProviderGroupConfig;
  assert.deepEqual(allocated.localAccountSettings?.weights, { 'lab-key': 3 });
  assert.deepEqual(f.broadcasts, [{ channel: PROVIDER_GROUP_IPC.CHANGED, payload: { providerId: 'work-key' }, ownerStamp: stamp }]);
  f.broadcasts.length = 0;
  assert.deepEqual(await f.run({ action: 'account-remove', providerId: 'work-key', accountId: 'lab-key' }), { ok: true });
  assert.equal(f.groups.readProviderGroup('work-key')?.localAccountIds, undefined);
  assert.equal(f.bindings.readProviderGroupBinding('s-lab'), null);
  assert.notEqual(f.bindings.readProviderGroupBinding('s-keep'), null);
  assert.equal(f.broadcasts.length, 1);
});

test('slow-fs race: second window steals write and loser gets PROVIDER_GROUP_CHANGED with zero overwrite', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const initial = f.groups.readProviderGroup('anthropic')!;
  const entered = gate(), release = gate();
  let paused = false;
  f.hooks.listCandidates = async () => { if (!paused) { paused = true; entered.open(); await release.promise; } return CANDIDATES; };
  const raceA = f.window().bind()({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, members: [LOCAL, MINI] } });
  await entered.promise;
  const winner = await f.window().bind()({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, strategy: 'rotate', autoSwitch: false } }) as { config: ProviderGroupConfig };
  release.open();
  await assert.rejects(raceA, { code: 'PROVIDER_GROUP_CHANGED' });
  assert.deepEqual(f.groups.readProviderGroup('anthropic'), winner.config);
  assert.equal(f.broadcasts.filter(b => b.channel === PROVIDER_GROUP_IPC.CHANGED).length, 1);

  const settled = await Promise.allSettled([
    f.run({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: winner.config, config: { ...winner.config, autoSwitch: true } }),
    f.run({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: winner.config }),
  ]);
  assert.equal(settled.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason as { code?: string })?.code, 'PROVIDER_GROUP_CHANGED');
});

for (const mode of ['save-after-rename', 'delete-after-rename', 'account-remove-after-rename', 'save-mid-prune'] as const) {
  test('post-commit hold delivers written config and defers prune without replay: ' + mode, async t => {
    const f = fixture(t, {
      initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] }, 'work-key': { members: [KEY_LOCAL], localAccountIds: ['lab-key'] } },
      initialBindings: { 's-mini': { providerId: 'anthropic', memberKey: MINI.key, at: 1 }, 's-local': { providerId: 'anthropic', memberKey: 'local', at: 1 }, 's-lab': { providerId: 'work-key', memberKey: 'local:lab-key', at: 1 } },
      syncFastPolicy: async (_id, assertW) => { assertW(); },
    });
    const beforeBindings = fileIdentity(f.files.bindings), anthropic = f.groups.readProviderGroup('anthropic')!, stamp = getActiveDataOwnerPushStamp();
    if (mode === 'save-mid-prune') f.hooks.beforePrune = async () => f.hold();
    else f.hooks.onAfterRename = dst => { if (dst === f.files.groups) f.hold(); };
    const caller = f.window();
    const cmd = mode === 'delete-after-rename' ? { action: 'delete-if-current', providerId: 'anthropic', expectedConfig: anthropic }
      : mode === 'account-remove-after-rename' ? { action: 'account-remove', providerId: 'work-key', accountId: 'lab-key' }
        : { action: 'save-if-current', providerId: 'anthropic', expectedConfig: anthropic, config: { ...anthropic, members: [LOCAL] } };
    const result = await caller.bind()(cmd);
    const providerId = mode === 'account-remove-after-rename' ? 'work-key' : 'anthropic';
    const removed = mode === 'account-remove-after-rename' ? 's-lab' : mode === 'delete-after-rename' ? 's-local' : 's-mini';
    assert.equal(f.state.held, true);
    assert.equal(caller.valid(), true);
    assert.equal(fileIdentity(f.files.bindings), beforeBindings);
    assert.equal(f.pruneCalls(), mode === 'save-mid-prune' ? 1 : 0);
    assert.ok(f.groups.listProviderGroupBindingCleanups()[providerId]);
    assert.equal(f.bindings.readProviderGroupBinding(removed), null);
    assert.equal(f.bindings.isProviderGroupReleased(removed, { providerId }), true);
    assert.equal(f.broadcasts.filter(b => b.channel === PROVIDER_GROUP_IPC.CHANGED).length, 1);
    assert.deepEqual(f.broadcasts[0].ownerStamp, stamp);
    assert.deepEqual(f.sideEffects, []);
    if (mode === 'account-remove-after-rename') assert.deepEqual(result, { ok: true });
    else assert.deepEqual((result as { config: ProviderGroupConfig | null }).config, f.groups.readProviderGroup(providerId));
    f.state.held = false;
    f.hooks.beforePrune = async () => {};
    await f.bindings.pruneProviderGroupBindings(providerId, null);
    assert.equal(f.groups.listProviderGroupBindingCleanups()[providerId], undefined);
    assert.notEqual(fileIdentity(f.files.bindings), beforeBindings);
  });
}

test('pre-write hold, hold cycle, and beforePublish hold during temp write produce zero side effects', async t => {
  const f = fixture(t, {
    initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] }, 'work-key': { members: [KEY_LOCAL], localAccountIds: ['lab-key'] } },
    initialBindings: { 's-local': { providerId: 'anthropic', memberKey: 'local', at: 1 } },
  });
  const before = f.snapshot(), anthropic = f.groups.readProviderGroup('anthropic')!, work = f.groups.readProviderGroup('work-key')!;
  f.hold();
  assert.throws(() => f.window().bind(), { code: 'PRECONDITION_FAILED' });
  f.state.held = false;
  const heldCall = f.window().bind(), cycled = f.window().bind();
  f.hold();
  await assert.rejects(heldCall({ action: 'save', providerId: 'anthropic', config: { ...anthropic, autoSwitch: false } }), { code: 'PRECONDITION_FAILED' });
  f.state.held = false;
  await assert.rejects(cycled({ action: 'delete', providerId: 'anthropic' }), { code: 'PRECONDITION_FAILED' });
  const denied = f.window().bind();
  f.state.writable = false;
  await assert.rejects(denied({ action: 'delete', providerId: 'anthropic' }), /Write permission lost/);
  f.state.writable = true;

  let renameHit = false;
  f.hooks.onTempWrite = () => f.hold();
  f.hooks.onBeforeRename = () => { renameHit = true; };
  await assert.rejects(f.run({ action: 'account-allocation', providerId: 'work-key', expectedConfig: work, edit: { strategy: 'weighted' } }), { code: 'PRECONDITION_FAILED' });
  f.hooks.onTempWrite = () => {};
  f.hooks.onBeforeRename = () => {};
  f.state.held = false;
  assert.equal(renameHit, false);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.pruneCalls(), 0);
  assert.deepEqual(f.broadcasts, []);
  assert.deepEqual(fs.readdirSync(f.ownerDir).filter(name => name.includes('.tmp')), []);
});

test('atomic rename crash preserves disk consistency and corrupt file refuses overwrite', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const initial = f.groups.readProviderGroup('anthropic')!, before = f.snapshot();
  f.hooks.onBeforeRename = dst => { if (dst === f.files.groups) throw Object.assign(new Error('simulated rename crash'), { code: 'EIO' }); };
  await assert.rejects(f.run({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, autoSwitch: false } }), /simulated rename crash/);
  f.hooks.onBeforeRename = () => {};
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.broadcasts, []);
  assert.equal(f.pruneCalls(), 0);
  assert.deepEqual(fs.readdirSync(f.ownerDir).filter(name => name.includes('.tmp')), []);
  const reopened = createProviderGroupStore({ withAvailabilityPolicyMutation: (_id, work) => work() });
  assert.deepEqual(reopened.readProviderGroup('anthropic'), initial);
  const retried = await f.run({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, autoSwitch: false } }) as { config: ProviderGroupConfig };
  assert.equal(retried.config.autoSwitch, false);
  assert.deepEqual(reopened.readProviderGroup('anthropic'), retried.config);
  writeJsonAtomic(f.files.groups, '{broken-json');
  await assert.rejects(f.run({ action: 'delete', providerId: 'anthropic' }), /unreadable/);
  assert.equal(fs.readFileSync(f.files.groups, 'utf8'), '{broken-json');
});

for (const breach of ['account', 'boundary', 'database', 'lease', 'document', 'finished'] as const) {
  test('refuses delivery and suppresses broadcast after commit on ' + breach + ' change', async t => {
    const f = fixture(t, {
      initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] } },
      initialBindings: { 's-mini': { providerId: 'anthropic', memberKey: MINI.key, at: 1 } },
    });
    const initial = f.groups.readProviderGroup('anthropic')!, caller = f.window(), beforeBindings = fileIdentity(f.files.bindings);
    f.hooks.onAfterRename = dst => {
      if (dst !== f.files.groups) return;
      if (breach === 'account') configureHostOwner({ userDataDir: host.profile, ownerId: 'other-' + randomUUID().slice(0, 6), mode: 'cloud' });
      else if (breach === 'boundary') f.beginBoundary();
      else if (breach === 'database') host.setDb(f.ownerId);
      else if (breach === 'lease') f.state.leaseOverride = null;
      else if (breach === 'document') caller.retire();
      else caller.finish();
    };
    await assert.rejects(caller.bind()({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, members: [LOCAL] } }), { code: 'PRECONDITION_FAILED' });
    assert.equal(caller.valid(), false);
    assert.equal(f.pruneCalls(), 0);
    assert.equal(fileIdentity(f.files.bindings), beforeBindings);
    assert.deepEqual(f.broadcasts, []);
  });
}

test('rejects device-link callers, non-config actions, malformed commands, reuse, and real lease release', async t => {
  const f = fixture(t);
  const w = f.window();
  assert.throws(() => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: PROVIDER_GROUP_IPC.COMMAND }, () => w.bind()), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.run({ action: 'get', providerId: 'anthropic' }), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(f.run({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'lab-key' }), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(f.run({ action: 'save-if-current', providerId: 'anthropic', config: { members: [LOCAL] }, expectedConfig: {} }), { code: 'INVALID_PARAMS' });
  const single = f.window().bind();
  await single({ action: 'save', providerId: 'anthropic', config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } });
  await assert.rejects(single({ action: 'delete', providerId: 'anthropic' }), { code: 'PRECONDITION_FAILED' });

  const isolated = await openProfile('lease-release-owner');
  t.after(() => isolated.close());
  const f2 = fixture(t, { env: isolated });
  const caller = f2.window();
  await caller.bind()({ action: 'save', providerId: 'anthropic', config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } });
  assert.equal(caller.valid(), true);
  isolated.release();
  assert.equal(caller.valid(), false);
});

test('linked computer writes through the same single writer, with original owner stamp and one broadcast', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const stamp = getActiveDataOwnerPushStamp(), initial = f.groups.readProviderGroup('anthropic')!;
  const peer = f.linked();
  const saved = await peer.run({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, members: [LOCAL, MINI] } }) as { config: ProviderGroupConfig };
  assert.deepEqual(saved.config.members.map(m => m.key), ['local', MINI.key]);
  assert.deepEqual(f.groups.readProviderGroup('anthropic'), saved.config);
  assert.deepEqual(f.broadcasts.map(b => [b.channel, b.ownerStamp]), [[PROVIDER_GROUP_IPC.CHANGED, stamp], [MAKER_PUSH.PROVIDER_CHANGED, stamp]]);
  assert.ok(f.sideEffects.includes('kick:group'));
  const stale = await f.linked().run({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: initial }).catch(e => e);
  assert.equal((stale as { code?: string }).code, 'PROVIDER_GROUP_CHANGED');
  assert.deepEqual(f.groups.readProviderGroup('anthropic'), saved.config);
  assert.equal((await f.linked().run({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: saved.config }) as { config: null }).config, null);
});

test('linked writes are refused outside a Device Link context and a window never accepts one', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const before = f.snapshot();
  const peer = f.linked();
  assert.throws(() => peer.outside(), { code: 'PRECONDITION_FAILED' });
  assert.throws(() => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer-1', channel: 'maker:provider-group:remote' }, () => f.window().bind()), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(f.snapshot(), before);
});

test('linked write refuses a lost peer, lost write permission, hold, retired lease and an account switch with zero bytes written', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const initial = f.groups.readProviderGroup('anthropic')!, before = f.snapshot();
  const edit = { action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, members: [LOCAL, MINI] } };
  const gone = f.linked(); gone.link.alive = false;
  await assert.rejects(gone.run(edit), /disconnected/);
  const readOnly = f.linked(); readOnly.link.writable = false;
  await assert.rejects(readOnly.run(edit), /permission lost/);
  const aborted = f.linked(); aborted.abort();
  await assert.rejects(aborted.run(edit), { code: 'PRECONDITION_FAILED' });
  f.state.detachedRouter = true;
  await assert.rejects(f.linked().run(edit), { code: 'PRECONDITION_FAILED' });
  f.state.detachedRouter = false;
  f.state.leaseOverride = null;
  await assert.rejects(f.linked().run(edit), { code: 'PRECONDITION_FAILED' });
  f.state.leaseOverride = undefined;
  const midway = f.linked(); midway.link.alive = true;
  f.hooks.listCandidates = async () => { midway.link.alive = false; return CANDIDATES; };
  await assert.rejects(midway.run(edit), /disconnected/);
  f.hooks.listCandidates = async () => CANDIDATES;
  f.hold();
  await assert.rejects(f.linked().run(edit), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.broadcasts, []);
});

test('linked write with account change after capture and a reused request write nothing', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const initial = f.groups.readProviderGroup('anthropic')!;
  const edit = { action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, strategy: 'rotate' } };
  const first = f.linked().bind(), late = f.linked().bind();
  assert.ok((await first(edit) as { config: ProviderGroupConfig }).config);
  await assert.rejects(first(edit), { code: 'PRECONDITION_FAILED' });
  const after = f.snapshot();
  f.beginBoundary();
  await assert.rejects(late({ ...edit, expectedConfig: f.groups.readProviderGroup('anthropic') }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.snapshot(), after);
});

test('window and linked writers race for one expected config and exactly one commits', async t => {
  const f = fixture(t, { initialGroups: { anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] } } });
  const initial = f.groups.readProviderGroup('anthropic')!;
  const entered = gate(), release = gate();
  let paused = false;
  f.hooks.listCandidates = async () => { if (!paused) { paused = true; entered.open(); await release.promise; } return CANDIDATES; };
  const peer = f.linked().run({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, members: [LOCAL, MINI] } });
  await entered.promise;
  const winner = await f.window().bind()({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial, config: { ...initial, strategy: 'rotate' } }) as { config: ProviderGroupConfig };
  release.open();
  await assert.rejects(peer, { code: 'PROVIDER_GROUP_CHANGED' });
  assert.deepEqual(f.groups.readProviderGroup('anthropic'), winner.config);
});
