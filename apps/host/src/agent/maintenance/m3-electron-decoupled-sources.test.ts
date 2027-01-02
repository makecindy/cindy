import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Session } from '@cindy/maker-core';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { GLOBAL_MEMORY_TIDY_STATE_FILE } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { saveBotSkillSettings } from '../../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { teammateWorkspaceDir } from '../../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { accountOwnerPrefix, updatePool } from '../../../../desktop/src/main/subscription-accounts/store.js';
import { accountUsageStorageKey } from '../../../../desktop/src/main/usage/accountUsageStorage.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { readDefaultSubscriptionPoolModelAvailability } from '../../device-link-usage-plugins.js';
import { createHostMaintenanceLeafCommands } from './m3-electron-decoupled-sources.js';

function fixture(t: test.TestContext, overrides: {
  inspectModel?: Parameters<typeof createHostMaintenanceLeafCommands>[0]['inspectModel'];
  readSubscriptionPoolModelAvailability?: (providerId: string, model: string) => Promise<boolean | null> | boolean | null;
  onCreateSession?: (opts: { agentKind?: string; providerId?: string | null; model?: string }) => void;
  getRunningSessionChecker?: Parameters<typeof createHostMaintenanceLeafCommands>[0]['getRunningSessionChecker'];
  onSend?: () => Promise<void> | void;
} = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-sources-'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const root = ownerScopedUserDataPath();
  fs.mkdirSync(root, { recursive: true });
  const sql = new Database(path.join(root, 'db.sqlite'));
  sql.exec(`CREATE TABLE bot_profiles(id TEXT,display_name TEXT,status TEXT,current_version INTEGER);
    CREATE TABLE bot_profile_versions(bot_id TEXT,version INTEGER,capabilities_json TEXT);
    CREATE TABLE sessions(id TEXT,status TEXT,hidden_at INTEGER,updated_at INTEGER);
    CREATE TABLE bot_session_links(bot_id TEXT,session_id TEXT);
    CREATE TABLE messages(id TEXT,session_id TEXT,role TEXT,content TEXT,agent_meta TEXT,rewind_at INTEGER,created_at INTEGER);
    CREATE TABLE account_usage_snapshots(agent_kind TEXT PRIMARY KEY,snapshot TEXT,updated_at INTEGER);`);
  const client: DbClient = {
    drizzle: drizzle(sql, { schema }), withMemberDatabase: fn => fn(sql),
    query: async <T>(statement: string, params: unknown[] = []) => sql.prepare(statement).all(...params) as T[],
    queryOne: async <T>(statement: string, params: unknown[] = []) => sql.prepare(statement).get(...params) as T | undefined,
    exec: async () => assert.fail(), tx: async () => assert.fail(), vecAvailable: false, dispose: async () => {},
  };
  setCurrentDbClient(client, 'A');
  t.after(() => {
    clearCurrentDbClient(client);
    commitVolatileAppSession('signed-out');
    sql.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const state = path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE);
  const policy = path.join(profile, 'worktree-cleanup-policy.json');
  const activity = {
    writable: true,
    authorized: true,
    starts: 0,
    sends: 0,
    notifications: 0,
    prompt: '',
    startedRoutes: [] as Array<{ agentKind?: string; providerId?: string | null; model?: string }>,
    onWrite() {},
    onPolicy() {},
    beforeRoute() {},
    beforeSend() {},
  };
  const grant = {
    assertAuthorized() { if (!activity.authorized) throw Error('lease lost'); },
    assertWritable() { activity.onWrite(); if (!activity.writable) throw Error('held'); },
  };
  const local = { harness: 'codex' as const, model: 'fixture', providerId: null, effort: '', fastMode: false };
  const commands = createHostMaintenanceLeafCommands({
    cindyMemory: { getMaker: () => null, getManager: () => null, requestUtilityText: async () => ({ ok: false, reason: 'no_candidate', attempts: [] }) },
    getMaker: () => ({
      async createSession(opts, _context, admission) {
        await admission?.assertStartCurrent?.();
        activity.starts++;
        activity.startedRoutes.push({ agentKind: opts.agentKind, providerId: opts.providerId, model: opts.model });
        overrides.onCreateSession?.({ agentKind: opts.agentKind, providerId: opts.providerId, model: opts.model });
        sql.prepare("INSERT INTO sessions(id,status) VALUES(?,'active')").run(opts.id);
        let emit: Parameters<Session['onEvent']>[0];
        return {
          id: opts.id,
          onEvent(listener) { emit = listener; return () => {}; },
          async send(message, options) {
            activity.beforeSend();
            options?.onDispatching?.();
            await overrides.onSend?.();
            activity.sends++;
            activity.prompt = typeof message === 'string' ? message : String(message.content);
            emit({ type: 'text', data: { text: 'Updated skills', isFinal: true } });
            emit({ type: 'done', data: {} });
            return { accepted: true };
          },
        } as Session;
      },
      async closeSession() {},
    }),
    getRunningSessionChecker: overrides.getRunningSessionChecker,
    inspectModel: overrides.inspectModel ?? (async () => { activity.beforeRoute(); return { current: local, available: [{ route: local }] }; }),
    readSubscriptionPoolModelAvailability: overrides.readSubscriptionPoolModelAvailability
      ?? ((providerId, model) => readDefaultSubscriptionPoolModelAvailability(providerId, model)),
    demotedBotIds: () => ['demoted'],
    policyChanged() { activity.notifications++; activity.onPolicy(); },
    sessionPatched() {}, log: { info() {}, warn() {} },
  });
  const workspace = teammateWorkspaceDir(root, 'bot');
  function seedBot() {
    fs.mkdirSync(workspace, { recursive: true });
    sql.exec(`INSERT INTO bot_profiles VALUES('bot','Teammate','active',2),('demoted','Retired','active',1);
      INSERT INTO bot_profile_versions VALUES('bot',1,'{"memory":true}'),('bot',2,'{"memory":false}');`);
    fs.writeFileSync(state, JSON.stringify({ baselineAt: 1 }));
  }
  return { commands, grant, activity, state, sql, policy, root, workspace, seedBot };
}

test('cleanup policy persists Desktop overrides, notifies its scheduler once and delivers after a hold', async t => {
  const { commands, grant, activity, policy } = fixture(t);
  fs.writeFileSync(policy, JSON.stringify({ extra: 1, overrides: { enabled: false } }));
  activity.onPolicy = () => { activity.writable = false; };
  const result = await commands['worktree:set-auto-cleanup-policy'](grant, { idleDays: 7 });
  assert.equal(result.idleDays, 7);
  assert.equal(activity.notifications, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(policy, 'utf8')), { extra: 1, overrides: { enabled: false, idleDays: 7 } });
  await assert.rejects(commands['worktree:set-auto-cleanup-policy'](grant, { enabled: true }), /held/);
  assert.equal(activity.notifications, 1);
});

test('cleanup policy validates the writer after parsing and refuses a retired recipient after commit', async t => {
  const { commands, grant, activity, policy } = fixture(t);
  await assert.rejects(commands['worktree:set-auto-cleanup-policy'](grant, {
    get enabled() { activity.writable = false; return false; },
  }), /held/);
  assert.equal(fs.existsSync(policy), false);
  assert.equal(activity.notifications, 0);
  activity.writable = true;
  activity.onPolicy = () => { activity.authorized = false; };
  await assert.rejects(commands['worktree:set-auto-cleanup-policy'](grant, { enabled: true }), /lease lost/);
  assert.equal(JSON.parse(fs.readFileSync(policy, 'utf8')).overrides.enabled, true);
  assert.equal(activity.notifications, 1);
});

test('tidy cold status is read only, and account or hold changes at cadence publication have distinct receipts', async t => {
  const { commands, grant, activity, state } = fixture(t);
  assert.equal((await commands['maker:memory:tidy-status'](grant)).cadence, 'weekly');
  assert.equal(fs.existsSync(state), false);
  const rename = fs.promises.rename;
  let switchAccount = false;
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === state) {
      if (switchAccount) commitVolatileAppSession('cloud', 'B');
      else activity.writable = false;
    }
  });
  assert.equal((await commands['maker:memory:tidy-set-cadence'](grant, 'off')).cadence, 'off');
  activity.writable = true;
  switchAccount = true;
  await assert.rejects(commands['maker:memory:tidy-set-cadence'](grant, 'monthly'), /account changed/);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).cadenceOverride, 'monthly');
});

test('tidy resolves the current SQLite version, starts once, archives the session and takes a real Git snapshot', async t => {
  const { commands, grant, activity, sql, seedBot, workspace } = fixture(t);
  seedBot();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-C', workspace, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@invalid.test');
  git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'base');
  fs.writeFileSync(path.join(path.dirname(workspace), 'project-gitignore.json'), '{}');
  fs.writeFileSync(path.join(workspace, 'updated.txt'), 'local fixture');
  const result = await commands['maker:memory:tidy-run'](grant);
  assert.equal(result.outcome, 'updated', result.summary);
  assert.deepEqual(result.touchedBots, ['Teammate']);
  assert.match(activity.prompt, /memory_enabled: false/);
  assert.equal(activity.starts, 1);
  assert.equal(activity.sends, 1);
  assert.equal(sql.prepare("SELECT count(*) FROM sessions WHERE status='archived' AND hidden_at IS NOT NULL").pluck().get(), 1);
  assert.equal(git('show', 'HEAD:updated.txt'), 'local fixture');
});

test('a retired writer after model lookup cannot create a tidy session, dispatch a turn or update state', async t => {
  const { commands, grant, activity, state, seedBot, sql } = fixture(t);
  seedBot();
  const before = fs.readFileSync(state);
  activity.beforeRoute = () => { activity.writable = false; };
  await assert.rejects(commands['maker:memory:tidy-run'](grant), /held/);
  assert.equal(activity.starts, 0);
  assert.equal(activity.sends, 0);
  assert.equal(sql.prepare('SELECT count(*) FROM sessions').pluck().get(), 0);
  assert.deepEqual(fs.readFileSync(state), before);
});

test('cadence revocation after preparing the owner directory prevents the first temporary-file write', async t => {
  const { commands, grant, activity, root, state } = fixture(t);
  const mkdir = fs.promises.mkdir;
  t.mock.method(fs.promises, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    if (args[0] === root) activity.writable = false;
    return result;
  });
  const open = fs.promises.open;
  let filesCreated = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(state + '.')) filesCreated++;
    return handle;
  });
  const write = fs.promises.writeFile;
  const bytesAfterRevocation: number[] = [];
  t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (!activity.writable && typeof args[0] === 'string' && args[0].startsWith(state + '.'))
      bytesAfterRevocation.push(fs.readFileSync(args[0]).length);
  });
  await assert.rejects(commands['maker:memory:tidy-set-cadence'](grant, 'off'), /held/);
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(bytesAfterRevocation, []);
  assert.equal(filesCreated, 0);
});

test('failed first tidy state write closes and removes only its temporary file', async t => {
  const { commands, grant, root, state } = fixture(t);
  const original = 'previous-state';
  fs.writeFileSync(state, original);
  const other = state + '.other.tmp';
  fs.writeFileSync(other, 'other-writer');
  const files = fs.readdirSync(root);
  const open = fs.promises.open;
  let partialBytes = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(state + '.')) {
      t.mock.method(handle, 'writeFile', async () => {
        partialBytes = (await handle.write('partial')).bytesWritten;
        throw Object.assign(Error('fixture full disk'), { code: 'ENOSPC' });
      });
    }
    return handle;
  });
  await assert.rejects(commands['maker:memory:tidy-set-cadence'](grant, 'off'), { code: 'ENOSPC' });
  assert.equal(partialBytes, 7);
  assert.deepEqual(fs.readdirSync(root), files);
  assert.equal(fs.readFileSync(state, 'utf8'), original);
  assert.equal(fs.readFileSync(other, 'utf8'), 'other-writer');
});

test('tidy rechecks its request at turn delivery and inside the original SQLite transaction', async t => {
  const { commands, grant, activity, sql, seedBot } = fixture(t);
  seedBot();
  sql.function('retire_writer', () => { activity.writable = false; return 1; });
  sql.exec('CREATE TRIGGER retire_when_hidden AFTER UPDATE OF hidden_at ON sessions BEGIN SELECT retire_writer(); END');
  await assert.rejects(commands['maker:memory:tidy-run'](grant), /held/);
  assert.equal(sql.prepare('SELECT count(*) FROM sessions WHERE hidden_at IS NOT NULL').pluck().get(), 0);
  assert.equal(activity.sends, 0);
  sql.exec('DROP TRIGGER retire_when_hidden');
  activity.writable = true;
  activity.beforeSend = () => { activity.writable = false; };
  await assert.rejects(commands['maker:memory:tidy-run'](grant), /held/);
  assert.equal(activity.starts, 2);
  assert.equal(activity.sends, 0);
});

test('revocation while opening the cadence file closes it before any bytes are written', async t => {
  const { commands, grant, activity, state, root } = fixture(t);
  const open = fs.promises.open;
  const files = fs.readdirSync(root);
  let opened = 0;
  let bytes = 0n;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(state + '.')) {
      opened++;
      activity.writable = false;
      const write = handle.writeFile.bind(handle);
      t.mock.method(handle, 'writeFile', async (...writeArgs: Parameters<typeof write>) => {
        await write(...writeArgs);
        bytes = (await handle.stat({ bigint: true })).size;
      });
    }
    return handle;
  });
  await assert.rejects(commands['maker:memory:tidy-set-cadence'](grant, 'off'), /held/);
  assert.equal(opened, 1);
  assert.equal(bytes, 0n);
  assert.deepEqual(fs.readdirSync(root), files);
});

test('Host tidy skips a pre-known limited subscription pool and falls back across stale-cache pool limits', async t => {
  const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
  const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
  const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
  const pi = { harness: 'pi' as const, providerId: 'deepseek', model: 'deepseek-chat', effort: '', fastMode: false };
  const inspected = { current: acp, available: [{ route: acp }, { route: claude }, { route: codex }, { route: pi }] };

  const prefiltered = fixture(t, {
    inspectModel: async () => inspected,
    readSubscriptionPoolModelAvailability: async (providerId) => providerId === 'anthropic' ? false : providerId === 'openai' ? true : null,
  });
  prefiltered.seedBot();
  const firstRun = await prefiltered.commands['maker:memory:tidy-run'](prefiltered.grant);
  assert.equal(firstRun.outcome, 'updated');
  assert.deepEqual(prefiltered.activity.startedRoutes, [
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
  ]);

  const fallback = fixture(t, {
    inspectModel: async () => inspected,
    onCreateSession(opts) {
      if (opts.providerId === 'anthropic') {
        throw new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${Date.now() + 7_200_000}`);
      }
    },
  });
  fallback.seedBot();
  const secondRun = await fallback.commands['maker:memory:tidy-run'](fallback.grant);
  assert.equal(secondRun.outcome, 'updated');
  assert.deepEqual(fallback.activity.startedRoutes, [
    { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
  ]);

  const now = Date.now();
  const earlierReset = now + 1_800_000;
  const allLimited = fixture(t, {
    inspectModel: async () => ({ current: acp, available: [{ route: acp }, { route: claude }, { route: codex }] }),
    onCreateSession(opts) {
      if (opts.providerId === 'anthropic') {
        throw new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${now + 7_200_000}`);
      }
      throw new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${earlierReset}`);
    },
  });
  allLimited.seedBot();
  const exhausted = await allLimited.commands['maker:memory:tidy-run'](allLimited.grant);
  assert.equal(exhausted.outcome, 'error');
  assert.equal(
    exhausted.summary,
    `[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${earlierReset}\nproviderId=openai\nmodel=gpt-5.4`,
  );
  const persisted = JSON.parse(fs.readFileSync(allLimited.state, 'utf8')) as { lastErrorAt: number; lastSummary: string };
  assert.ok(persisted.lastErrorAt > 0);
  assert.equal(persisted.lastSummary, exhausted.summary);

  let holdOnFirstFailure = false;
  const heldBetweenCandidates = fixture(t, {
    inspectModel: async () => ({ current: acp, available: [{ route: acp }, { route: claude }, { route: codex }] }),
    onCreateSession(opts) {
      if (opts.providerId === 'anthropic') {
        holdOnFirstFailure = true;
        throw new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${earlierReset}`);
      }
    },
  });
  heldBetweenCandidates.activity.onWrite = () => {
    if (holdOnFirstFailure) heldBetweenCandidates.activity.writable = false;
  };
  heldBetweenCandidates.seedBot();
  await assert.rejects(heldBetweenCandidates.commands['maker:memory:tidy-run'](heldBetweenCandidates.grant), /held/);
  assert.deepEqual(heldBetweenCandidates.activity.startedRoutes, [
    { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
  ]);
});

test('Host maintenance requires readSubscriptionPoolModelAvailability and evaluates stored pool snapshots cleanly', async t => {
  const f = fixture(t);
  assert.throws(
    () => createHostMaintenanceLeafCommands({
      getMaker: () => null,
      demotedBotIds: () => [],
      policyChanged() {},
      sessionPatched() {},
      log: { info() {}, warn() {} },
    } as unknown as Parameters<typeof createHostMaintenanceLeafCommands>[0]),
    /Tidy quota availability reader unavailable/,
  );

  assert.equal(await readDefaultSubscriptionPoolModelAvailability('deepseek', 'deepseek-chat'), null);

  bindNativeProviderAuth('anthropic');
  bindNativeProviderAuth('openai');
  t.after(() => {
    unbindNativeProviderAuth('anthropic');
    unbindNativeProviderAuth('openai');
  });

  await updatePool('anthropic', () => ({
    strategy: 'order',
    disconnected: false,
    accounts: [{ id: 'default', paused: false, limit: 100, weight: 1 }],
  }));
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6'), null);

  const secondId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;
  await updatePool('anthropic', () => ({
    strategy: 'order',
    disconnected: false,
    accounts: [
      { id: 'default', paused: false, limit: 100, weight: 1 },
      { id: secondId, paused: false, limit: 100, weight: 1, lastConfirmedIdentity: 'b@example.test' },
    ],
  }));
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6'), null);

  const now = Date.now();
  const insertUsage = (provider: 'anthropic' | 'openai', accountId: string, payload: object) => {
    f.sql.prepare(
      'INSERT OR REPLACE INTO account_usage_snapshots(agent_kind, snapshot, updated_at) VALUES (?, ?, ?)',
    ).run(accountUsageStorageKey(provider, accountId), JSON.stringify(payload), now);
  };
  const exhaustedClaude = {
    updatedAt: now,
    fiveHour: { utilization: 100, resetsAt: Math.floor((now + 3_600_000) / 1000) },
    sevenDay: { utilization: 50, resetsAt: Math.floor((now + 86_400_000) / 1000) },
  };
  const healthyClaude = {
    updatedAt: now,
    fiveHour: { utilization: 15, resetsAt: Math.floor((now + 3_600_000) / 1000) },
    sevenDay: { utilization: 20, resetsAt: Math.floor((now + 86_400_000) / 1000) },
  };
  insertUsage('anthropic', 'default', exhaustedClaude);
  insertUsage('anthropic', secondId, exhaustedClaude);
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6'), false);

  insertUsage('anthropic', secondId, healthyClaude);
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6'), true);

  await updatePool('anthropic', pool => ({ ...pool, disconnected: true }));
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6'), false);

  await updatePool('openai', () => ({
    strategy: 'order',
    disconnected: false,
    accounts: [
      { id: 'default', paused: false, limit: 100, weight: 1 },
      { id: secondId, paused: false, limit: 100, weight: 1, lastConfirmedIdentity: 'codex-b@example.test' },
    ],
  }));
  const exhaustedCodex = {
    appServerBuckets: {
      codex: {
        limitId: 'codex',
        updatedAt: now,
        primary: { usedPercent: 100, windowMinutes: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
        secondary: null,
      },
    },
    webSnapshot: null,
    nativeAccountPool: true,
  };
  const healthyCodex = {
    appServerBuckets: {
      codex: {
        limitId: 'codex',
        updatedAt: now,
        primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
        secondary: null,
      },
    },
    webSnapshot: null,
    nativeAccountPool: true,
  };
  insertUsage('openai', 'default', exhaustedCodex);
  insertUsage('openai', secondId, exhaustedCodex);
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('openai', 'gpt-5.4'), false);

  insertUsage('openai', secondId, healthyCodex);
  assert.equal(await readDefaultSubscriptionPoolModelAvailability('openai', 'gpt-5.4'), true);
});

test('Host tidy marks a buddy concurrent when a skill is saved via Host skill settings during tidy', async t => {
  let targetRoot = '';
  let targetWorkspace = '';
  let saveDuringSend = false;
  const f = fixture(t, {
    getRunningSessionChecker: () => () => false,
    async onSend() {
      if (!saveDuringSend) {
        fs.writeFileSync(path.join(targetWorkspace, '.cindy', 'memory', 'MEMORY.md'), 'tidied cleanly\n', 'utf8');
        return;
      }
      await saveBotSkillSettings(
        targetRoot,
        'bot',
        {
          slug: 'host-manual-skill',
          name: 'Host Manual Skill',
          description: 'Edited via Host settings during tidy',
          body: 'Keep host manual skill content.',
        },
        {
          projectMode: true,
          workspace: targetWorkspace,
          assertWritable() {},
        },
        () => null,
      );
    },
  });
  targetRoot = f.root;
  targetWorkspace = f.workspace;
  f.sql.exec('ALTER TABLE sessions ADD COLUMN working_dir TEXT; ALTER TABLE sessions ADD COLUMN project_dir TEXT;');
  f.seedBot();
  fs.mkdirSync(path.join(f.workspace, '.cindy', 'memory'), { recursive: true });
  fs.mkdirSync(path.join(f.workspace, '.agents', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, '.cindy', 'memory', 'MEMORY.md'), 'initial\n', 'utf8');

  await f.commands['maker:memory:tidy-run'](f.grant);
  const cleanRun = (await f.commands['maker:memory:tidy-status'](f.grant)).recentRuns?.[0];
  assert.ok(cleanRun?.id);
  assert.equal(cleanRun.undoableFileCount, 1);

  saveDuringSend = true;
  await f.commands['maker:memory:tidy-run'](f.grant);
  const status = await f.commands['maker:memory:tidy-status'](f.grant);
  const run = status.recentRuns?.[0];
  assert.ok(run?.id);
  assert.equal(run.undoableFileCount, 0);

  const detail = await f.commands['maker:memory:tidy-run-detail'](f.grant, run.id);
  assert.equal(detail?.bots[0]?.concurrentActivity, true);

  const undo = await f.commands['maker:memory:tidy-run-undo'](f.grant, run.id);
  assert.equal(undo.status, 'not-undoable');
  assert.equal(undo.blockedReason, 'concurrent-activity');
  const savedSkill = fs.readFileSync(path.join(f.workspace, '.agents', 'skills', 'host-manual-skill', 'SKILL.md'), 'utf8');
  assert.match(savedSkill, /Keep host manual skill content\./);
});

test('readDefaultSubscriptionPoolModelAvailability reads .bak native auth without repair writes', async t => {
  const f = fixture(t);
  bindNativeProviderAuth('anthropic');
  const secondId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;
  await updatePool('anthropic', () => ({
    strategy: 'order',
    disconnected: false,
    accounts: [
      { id: 'default', paused: false, limit: 100, weight: 1 },
      { id: secondId, paused: false, limit: 100, weight: 1, lastConfirmedIdentity: 'b@example.test' },
    ],
  }));
  const now = Date.now();
  const insertUsage = (accountId: string, payload: object) => {
    f.sql.prepare(
      'INSERT OR REPLACE INTO account_usage_snapshots(agent_kind, snapshot, updated_at) VALUES (?, ?, ?)',
    ).run(accountUsageStorageKey('anthropic', accountId), JSON.stringify(payload), now);
  };
  insertUsage('default', {
    updatedAt: now,
    fiveHour: { utilization: 15, resetsAt: Math.floor((now + 3_600_000) / 1000) },
    sevenDay: { utilization: 20, resetsAt: Math.floor((now + 86_400_000) / 1000) },
  });
  insertUsage(secondId, {
    updatedAt: now,
    fiveHour: { utilization: 100, resetsAt: Math.floor((now + 3_600_000) / 1000) },
    sevenDay: { utilization: 50, resetsAt: Math.floor((now + 86_400_000) / 1000) },
  });

  const authFile = path.join(path.dirname(f.policy), 'native-provider-auth.json');
  const authBackup = `${authFile}.bak`;
  const lockDb = `${authFile}.mutation-lock.db`;
  fs.rmSync(lockDb, { force: true });
  fs.rmSync(`${lockDb}-wal`, { force: true });
  fs.rmSync(`${lockDb}-shm`, { force: true });
  fs.renameSync(authFile, authBackup);

  assert.equal(await readDefaultSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6'), true);
  assert.equal(fs.existsSync(authFile), false);
  assert.equal(fs.existsSync(authBackup), true);
  assert.equal(fs.existsSync(lockDb), false);
});
