import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { defaultPool, migrateLegacyCodexAccounts, readLegacyCodexAccountId, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { peekCodexAccountUsageSnapshot } from '../../../desktop/src/main/usageBroadcasterCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readDefaultSubscriptionPoolUsage, readDefaultSubscriptionUsage } from '../device-link-usage-plugins.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostMcpRuntime } from './mcp-runtime.js';
import { hostCatalogContext } from './catalog.js';
import { readLocalSubscriptionQuota } from './model-groups.js';
import { createHostProviderConfig } from './provider-config.js';
import { createHostAgentGraph } from './runtime.js';
import { settleHostCodexAccountUsage } from './codexAccountUsageCore.js';
import { createHostUsageRecording } from './usage-recording.js';
import { createHostUsageService } from './usage-service.js';

interface Login { email: string; workspace: string }
const FIRST: Login = { email: 'first@example.com', workspace: 'acct-first' };
const SECOND: Login = { email: 'second@example.com', workspace: 'acct-second' };
const RESETS = 1_900_000_000;
const token = (claims: object) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');
const authFile = ({ email, workspace }: Login) => JSON.stringify({ tokens: { access_token: 'synthetic', account_id: workspace,
  id_token: token({ email, sub: email, 'https://api.openai.com/auth': { chatgpt_account_id: workspace } }) } });
const label = ({ email, workspace }: Login) => codexAccountDisplayKey(email, workspace)!;
const used = (value: unknown) => (value as { primary?: { usedPercent?: number } | null } | null)?.primary?.usedPercent ?? null;
const limits = (usedPercent: number, limitId = 'codex') =>
  ({ rateLimits: { limitId, limitName: limitId, primary: { usedPercent, windowMinutes: 300, resetsAt: RESETS }, secondary: null, planType: 'plus' },
    rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'credit', status: 'available', resetType: 'codexRateLimits', grantedAt: 1, expiresAt: RESETS }] } }) as never;
const saved = (usedPercent: number, limitId = 'codex') => ({ limitId, limitName: limitId, source: 'codex-app-server', updatedAt: Date.now(),
  primary: { usedPercent, windowMinutes: 300, resetsAt: RESETS }, secondary: null, planType: 'plus' });

async function fixture(test: TestContext, { pool = true } = {}) {
  const t = lifoCleanup(test) as TestContext;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'), home = path.join(profile, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  configureAppDataDir(root);
  const open = (ownerId: string) => {
    configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
    const handle = new Database(path.join(profile, ownerId + '.sqlite'));
    handle.exec('CREATE TABLE IF NOT EXISTS account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    const raw = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
    const client = { ...raw, async queryOne(sql: string, params?: unknown[]) {
      const found = await raw.queryOne(sql, params);
      await state.onQuery?.();
      return found;
    } } as typeof raw;
    setCurrentDbClient(client, ownerId);
    t.after(() => { clearCurrentDbClient(client); handle.close(); });
    return handle;
  };
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const state = {
    held: false, holdGeneration: 0, percent: 10, limitId: 'codex',
    onRead: async () => {}, onQuery: null as (() => Promise<void>) | null, pushes: [] as unknown[],
  };
  let db = open('owner-a');
  const isProfileHeld = () => state.held;
  const recording = createHostUsageRecording({
    pricing: {} as never, isOpenAiSubscriptionProviderId: () => false, readGatewayKey: () => null, loadDeviceProviders: async () => undefined, codexProxyAuthInjection: () => 'env-key', isProfileHeld,
    onUsagePush: (_channel, payload) => { state.pushes.push(payload); },
  });
  t.after(() => recording.close());
  const secrets = new Map<string, string>();
  const providerConfig = createHostProviderConfig({
    profileDir: profile, ownerId: 'owner-a', openExternal: async () => assert.fail('no browser'), isProfileHeld, profileHoldGeneration: () => state.holdGeneration,
    credentials: { decrypt: value => value, read: key => secrets.get(key) ?? null, write: (key, value) => { secrets.set(key, value); }, remove: key => { secrets.delete(key); } },
  });
  t.after(() => providerConfig.close());
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const harnessRoot = path.join(root, 'harnesses'), ripgrep = path.join(harnessRoot, 'ripgrep-bin', process.platform + '-' + process.arch);
  fs.mkdirSync(ripgrep, { recursive: true });
  fs.writeFileSync(path.join(ripgrep, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  const graph = createHostAgentGraph({
    userDataDir: profile, harnessRoot, gateway: null, codexBinaryPath: () => path.join(root, 'no-codex-binary'),
    mcpRuntime: mcp, mcpProviders: [], storage: {} as never, providerConfig, isProfileHeld,
  } as Parameters<typeof createHostAgentGraph>[0]);
  const scope = activeOwnerScopeKey();
  const current = () => activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending();
  const identity = async (providerId?: string) => {
    try {
      const { tokens } = JSON.parse(await fs.promises.readFile(path.join(providerId ? providerConfig.codexAccounts.codexAccountHome(providerId) : home, 'auth.json'), 'utf8'));
      return { email: JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString()).email as string, accountId: tokens.account_id as string };
    } catch { return { email: null, accountId: null }; }
  };
  const usage = createHostUsageService({
    current, assertCurrent: () => { if (!current()) throwIpcError('PRECONDITION_FAILED', 'Account scope changed'); },
    refuseWhileHeld: () => { if (state.held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); }, isProfileHeld, emitScoped: () => {},
    usage: { codexRateLimits: {
      readRateLimits: async () => { const answer = limits(state.percent, state.limitId); await state.onRead(); return answer; },
      consumeResetCredit: async () => { state.percent = 0; return { outcome: 'reset' }; }, readAccountIdentity: identity,
    } },
  });
  const signIn = (login: Login) => { fs.writeFileSync(path.join(home, 'auth.json'), authFile(login), { mode: 0o600 }); };
  signIn(FIRST);
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  if (pool) await updatePool('openai', () => ({ ...defaultPool(), legacyCodexDefault: true }));
  const view = { id: 'openai', name: 'OpenAI', source: 'builtin', auth: { method: 'oauth', native: 'codex' }, agents: ['codex'], connected: true,
    models: { codex: [{ id: 'gpt-test', name: 'Test' }] } } as unknown as Parameters<typeof readLocalSubscriptionQuota>[0];
  const row = (from = db) => {
    const found = from.prepare("SELECT snapshot FROM account_usage_snapshots WHERE agent_kind = 'codex:default'").get() as { snapshot: string } | undefined;
    return found ? JSON.parse(found.snapshot) as Record<string, any> | null : undefined;
  };
  const desktopWrites = (snapshot: object | null) => db.prepare(`INSERT INTO account_usage_snapshots (agent_kind, snapshot, updated_at) VALUES ('codex:default', ?, 1)
    ON CONFLICT(agent_kind) DO UPDATE SET snapshot = excluded.snapshot`).run(JSON.stringify(snapshot));
  const read = async (percent: number, limitId = 'codex') => {
    Object.assign(state, { percent, limitId });
    await usage.readCodexRateLimits();
  };
  return {
    state, usage, graph, recording, signIn, row, desktopWrites, read, codexAccounts: providerConfig.codexAccounts,
    hold() { state.held = true; state.holdGeneration++; }, release() { state.held = false; },
    shown: async () => used(await usage.readAccount('codex')),
    overview: async () => {
      const context = await hostCatalogContext({ query: '', scenario: 'all', days: 7, offset: 0 }, 'task', [view], null, { claude: () => null, codex: peekCodexAccountUsageSnapshot });
      const { pools } = context.quota({ device: 'local', provider: 'openai', model: 'gpt-test', label: 'Test', agent: 'codex' } as never);
      return [...pools.values()].flatMap(pool => typeof pool.remaining === 'number' ? [pool.remaining] : []);
    },
    group: () => readLocalSubscriptionQuota(view, undefined, Date.now(), 'gpt-test'),
    database: () => db,
    changeOwner(to = 'owner-b') { return db = open(to); },
  };
}

test('signing out of ChatGPT or replacing the login removes the previous account quota from every Host reader', async t => {
  const f = await fixture(t);
  await f.read(82);
  assert.equal(await f.shown(), 82);
  assert.deepEqual((await f.group())?.windows?.map(window => window.usedPercent), [82]);
  f.state.pushes.length = 0;
  await f.codexAccounts.retireCodexAccount('openai');
  f.signIn(SECOND);
  assert.equal(await f.shown(), null);
  assert.deepEqual((await f.group())?.windows, []);
  assert.equal(f.row()?.legacySnapshot ?? null, null);
  assert.equal((await readDefaultSubscriptionPoolUsage('openai'))?.codexUsage ?? null, null);
  assert.equal((await readDefaultSubscriptionUsage('openai')).accounts.some(account => (account as { windows: unknown[] }).windows.length > 0), false);
  assert.deepEqual(f.state.pushes, [null], 'open windows are told once that the quota is gone');
});

test('a reading saved by Host names the login it belongs to, and never keeps limits of another login or of an unnamed record', async t => {
  const f = await fixture(t);
  await f.read(82);
  assert.equal(f.row()?.legacySnapshot?.accountFingerprint, label(FIRST));
  await f.read(30, 'codex_other');
  assert.deepEqual(Object.keys(f.row()!.legacySnapshot.appServerBuckets).sort(), ['codex', 'codex_other'], 'the same login still adds up its limits');
  f.signIn(SECOND);
  await f.read(5);
  assert.equal(f.row()?.legacySnapshot?.accountFingerprint, label(SECOND));
  assert.deepEqual(Object.keys(f.row()!.legacySnapshot.appServerBuckets), ['codex']);
  assert.equal(await f.shown(), 5);
});

test('the quota read right after using a reset credit is saved for the same login', async t => {
  const f = await fixture(t);
  await f.read(82);
  const offer = (await f.usage.readCodexRateLimits()).resetOffer;
  assert.ok(offer);
  assert.equal((await f.usage.consumeCodexRateLimitReset(offer.idempotencyKey)).outcome, 'reset');
  assert.equal(await f.shown(), 0);
  assert.equal(f.row()?.legacySnapshot.accountFingerprint, label(FIRST));
});

test('neither open windows nor readers ever see the login marker', async t => {
  const f = await fixture(t);
  await f.read(82);
  const seen = [f.state.pushes, await f.usage.readAccount('codex'), await readDefaultSubscriptionPoolUsage('openai'), await readDefaultSubscriptionUsage('openai')];
  f.hold();
  seen.push(await f.usage.readAccount('codex'), await f.usage.readCodexRateLimits());
  assert.equal(await f.shown(), 82);
  assert.equal(JSON.stringify(seen).includes('accountFingerprint'), false);
  assert.equal(JSON.stringify(seen).includes(label(FIRST)), false);
});

test('a login replaced outside Host hides the quota saved for the previous one, and an unnamed record still shows', async t => {
  const f = await fixture(t);
  await f.read(82);
  f.signIn(SECOND);
  assert.equal(await f.shown(), null);
  assert.deepEqual((await f.group())?.windows, []);
  assert.equal((await readDefaultSubscriptionPoolUsage('openai'))?.codexUsage ?? null, null);
  f.signIn(FIRST);
  assert.equal(await f.shown(), 82);
  f.hold();
  f.desktopWrites({ legacySnapshot: saved(64) });
  f.signIn(SECOND);
  assert.equal(await f.shown(), 64, 'the desktop does not name its records, so nothing can be checked');
  assert.equal(JSON.stringify((await readDefaultSubscriptionPoolUsage('openai'))?.codexUsage ?? null).includes('"usedPercent":64'), true);
});

for (const when of ['after', 'during'] as const) {
  test(`a reading that arrives ${when} the clear for a changed login is not saved`, async t => {
    const f = await fixture(t);
    const arrived = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
    f.state.onRead = async () => { arrived.resolve(); await answer.promise; };
    const reading = f.read(82);
    await arrived.promise;
    if (when === 'during') f.state.onQuery = async () => { f.state.onQuery = null; answer.resolve(); };
    await f.codexAccounts.retireCodexAccount('openai');
    answer.resolve();
    await reading;
    assert.equal(f.row()?.legacySnapshot ?? null, null);
    assert.equal(await f.shown(), null);
  });
}

test('a login changed while the Cindy account switches leaves the new account records alone', async t => {
  const f = await fixture(t);
  await f.read(82);
  const stopping = Promise.withResolvers<void>(), stop = Promise.withResolvers<void>();
  t.mock.method(f.graph.codex!, 'disposeLocalHostForCredentialChange', async () => { stopping.resolve(); await stop.promise; });
  const first = f.database();
  const retiring = f.codexAccounts.retireCodexAccount('openai');
  await stopping.promise;
  const other = f.changeOwner();
  f.desktopWrites({ legacySnapshot: saved(33) });
  stop.resolve();
  await retiring;
  assert.equal(f.row()?.legacySnapshot.primary.usedPercent, 33);
  assert.equal((other.prepare('SELECT count(*) AS n FROM account_usage_snapshots').get() as { n: number }).n, 1);
  assert.equal(f.row(first)?.legacySnapshot.primary.usedPercent, 82);
});

test('a quota read cut short by a switch of the Cindy account never reads on in the new account', async t => {
  const f = await fixture(t);
  let queries = 0;
  f.state.onQuery = async () => { if (++queries === 1) { f.changeOwner(); f.desktopWrites({ legacySnapshot: saved(33) }); } };
  await assert.rejects(readDefaultSubscriptionUsage('openai'), { code: 'OWNER_CHANGED' });
  assert.equal(queries, 1);
});

test('a clear cut short by a switch of the Cindy account is made up when that account returns', async t => {
  const f = await fixture(t);
  f.desktopWrites({ legacySnapshot: saved(64) });
  f.hold();
  await f.codexAccounts.retireCodexAccount('openai');
  f.release();
  f.state.onQuery = async () => { f.state.onQuery = null; f.changeOwner(); f.desktopWrites({ legacySnapshot: saved(33) }); };
  await settleHostCodexAccountUsage();
  await settleHostCodexAccountUsage();
  assert.equal(f.row()?.legacySnapshot.primary.usedPercent, 33);
  f.changeOwner('owner-a');
  assert.equal(f.row()?.legacySnapshot.primary.usedPercent, 64);
  await settleHostCodexAccountUsage();
  assert.equal(f.row()?.legacySnapshot ?? null, null);
});

test('the model overview given to agents follows the same login and hold rules', async t => {
  const f = await fixture(t, { pool: false });
  await f.read(82);
  assert.deepEqual(await f.overview(), [18]);
  f.hold();
  f.desktopWrites({ legacySnapshot: saved(21) });
  assert.deepEqual(await f.overview(), [79]);
  f.release();
  await f.read(82);
  f.signIn(SECOND);
  assert.deepEqual(await f.overview(), []);
});

test('while the desktop holds the profile Host reads what the desktop saved and writes nothing', async t => {
  const f = await fixture(t);
  await f.read(82);
  f.hold();
  f.desktopWrites({ legacySnapshot: saved(21) });
  const before = JSON.stringify(f.row());
  assert.equal(await f.shown(), 21);
  assert.equal(used((await f.usage.readCodexRateLimits()).rateLimits), 21);
  f.desktopWrites({ legacySnapshot: null });
  assert.equal(await f.shown(), null, 'a clear by the desktop shows at once');
  f.desktopWrites(JSON.parse(before));
  f.release();
  assert.equal(await f.shown(), 21, 'nothing read before the hold comes back');
  f.signIn(SECOND);
  await f.read(5);
  assert.deepEqual(Object.values(f.row()!.legacySnapshot.appServerBuckets).map(used), [5]);
});

test('a login changed during a hold clears nothing until the desktop leaves, and shows nothing meanwhile', async t => {
  const f = await fixture(t);
  await f.read(82);
  f.hold();
  f.desktopWrites({ legacySnapshot: saved(64) });
  const before = JSON.stringify(f.row());
  await f.codexAccounts.retireCodexAccount('openai');
  assert.equal(JSON.stringify(f.row()), before, 'the desktop owns the file');
  assert.equal(await f.shown(), null);
  assert.equal((await readDefaultSubscriptionPoolUsage('openai'))?.codexUsage ?? null, null);
  f.release();
  f.recording.onProfileReleased();
  for (let turn = 0; turn < 1_000 && f.row()?.legacySnapshot; turn++) await new Promise(setImmediate);
  assert.equal(f.row()?.legacySnapshot ?? null, null, 'cleared without waiting for the next read');
  assert.equal(await f.shown(), null);
  await f.read(5);
  assert.equal(await f.shown(), 5, 'the debt is paid once');
});

test('a hold that starts while the clear is on its way keeps the file, and the clear is made up afterwards', async t => {
  const f = await fixture(t);
  await f.read(82);
  const before = JSON.stringify(f.row());
  f.state.onQuery = async () => { f.state.onQuery = null; f.hold(); };
  await f.codexAccounts.retireCodexAccount('openai');
  assert.equal(f.state.held, true);
  assert.equal(JSON.stringify(f.row()), before);
  assert.equal(await f.shown(), null);
  f.release();
  assert.equal(await f.shown(), null);
  assert.equal(f.row()?.legacySnapshot ?? null, null);
});

test('a write that started before a hold is dropped even when it resumes after the desktop left', async t => {
  const f = await fixture(t);
  await f.read(82);
  const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.state.onQuery = async () => { f.state.onQuery = null; waiting.resolve(); await resume.promise; };
  const reading = f.read(90);
  await waiting.promise;
  f.hold();
  f.desktopWrites({ legacySnapshot: saved(21) });
  f.release();
  resume.resolve();
  await reading;
  assert.equal(f.row()?.legacySnapshot.primary.usedPercent, 21);
  assert.equal(await f.shown(), 21);
});

for (const mode of ['active', 'held', 'released'] as const) {
  test(`a second Codex connection checks its own login when the profile is ${mode}`, async t => {
    const f = await fixture(t);
    const id = 'openai-second';
    await migrateLegacyCodexAccounts([{ providerId: id }], { preserveDefault: true, legacyDefault: true });
    const home = f.codexAccounts.codexAccountHome(id);
    fs.mkdirSync(home, { recursive: true });
    const replace = (login: Login) => fs.writeFileSync(path.join(home, 'auth.json'), authFile(login), { mode: 0o600 });
    replace(SECOND);
    await f.read(82);
    f.state.percent = 31;
    await f.usage.readCodexRateLimits(id);
    if (mode !== 'active') f.hold();
    assert.equal(used(await f.usage.readAccount('codex', id)), 31);
    replace(FIRST);
    if (mode === 'released') f.release();
    assert.equal(used(await f.usage.readAccount('codex', id)), null);
    assert.equal(await f.shown(), 82);
    if (mode === 'held') assert.equal((await f.usage.readCodexRateLimits(id)).rateLimits.primary, null);
  });
}

test('subscription usage checks a migrated Codex connection against its own login', async t => {
  const f = await fixture(t);
  const id = 'openai-second';
  await migrateLegacyCodexAccounts([{ providerId: id }], { preserveDefault: true, legacyDefault: true });
  const accountId = readLegacyCodexAccountId(id)!;
  const home = f.codexAccounts.codexAccountHome(id);
  fs.mkdirSync(home, { recursive: true });
  const replace = (login: Login) => fs.writeFileSync(path.join(home, 'auth.json'), authFile(login), { mode: 0o600 });
  replace(SECOND);
  f.database().prepare('INSERT INTO account_usage_snapshots VALUES (?, ?, 1)').run('codex:' + accountId,
    JSON.stringify({ appServerBuckets: { codex: saved(31) }, updatedAt: Date.now(), accountFingerprint: label(SECOND) }));
  const visible = async () => (await readDefaultSubscriptionUsage('openai')).accounts.some(account => (account as { windows: unknown[] }).windows.length > 0);
  assert.equal(await visible(), true);
  replace(FIRST);
  assert.equal(await visible(), false);
});
