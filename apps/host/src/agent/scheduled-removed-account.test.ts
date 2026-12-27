import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { eq } from 'drizzle-orm';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createInputQueue } from './input-queue.mjs';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostModelGroups } from './model-groups.ts';
import { createHostProviderConfig } from './provider-config.ts';
import { createScheduledTaskAccounts } from '../../../desktop/src/main/maker-ipc/scheduledTaskAccounts.js';
import { createHostRuntimeSelection } from './runtime-selection.ts';
import { createHostAgentGraph } from './runtime.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { markSessionTurnEndedDurable, markSessionTurnStartedDurable } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { setAnthropicDiscoveredModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.ts';
import { createSubscriptionProvider, deleteCreatedSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { accountDirectory, readAccountBinding, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { parseScheduledModelBaseline } from '../../../desktop/src/shared/scheduledModelBaseline.ts';

const OWNER = 'owner-scheduled-removed-account';
const MODEL = 'claude-sonnet-4-6';
const SCHEDULED_MODEL = 'claude-haiku-4-5';
const PREFIX = createHash('sha256').update(OWNER).digest('hex').slice(0, 12);
const SECOND = `cindy-${PREFIX}-22222222-2222-4222-8222-222222222222`;
const THIRD = `cindy-${PREFIX}-33333333-3333-4333-8333-333333333333`;
const IDS = ['default', SECOND, THIRD];
const MAIN = 'main';
const TASK = 'scheduled-task';
const REMOVED = /\[SUBSCRIPTION_ACCOUNT_UNAVAILABLE\] The task subscription account is unavailable/;
const unix = { timeout: 120_000, skip: process.platform === 'win32' ? 'Fixture uses a POSIX executable script' : false };

const fakeClaude = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const configDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const args = process.argv.slice(2);
const account = JSON.parse(fs.readFileSync(path.join(configDir || path.join(process.env.HOME, '.claude'), 'fake-account.json'), 'utf8'));
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (args.includes('status')) {
  send({ loggedIn: true, authMethod: 'claude.ai', email: account.email, subscriptionType: 'max' });
} else if (args.includes('stream-json')) {
  const sessionId = '11111111-2222-4333-8444-' + String(process.pid).padStart(12, '0');
  const record = kind => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, configDir }) + '\\n');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      const { subtype } = message.request;
      if (subtype === 'initialize' && message.request_id !== 'cindy-init') record('launch');
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: subtype === 'get_usage'
        ? { subscription_type: 'max', rate_limits: account.rateLimits } : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
    } else if (message.type === 'user') {
      record('turn');
      const base = { session_id: sessionId, uuid: '11111111-2222-4333-8444-555555555555' };
      send({ type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: '${MODEL}', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.0.0' });
      send({ type: 'assistant', ...base, parent_tool_use_id: null, message: { id: 'msg', type: 'message', role: 'assistant', model: '${MODEL}', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      send({ type: 'result', subtype: 'success', ...base, is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'ok', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
    }
  }).on('close', () => process.exit(0));
}
`;

type QueueEvent = Record<string, unknown> & { type?: string; sessionId?: string; status?: string };

async function fixture(context: TestContext) {
  const t = lifoCleanup(context) as TestContext;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-scheduled-removed-account-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const [home, profile, project] = ['home', 'profile', 'project'].map(name => path.join(root, name)) as [string, string, string];
  for (const dir of [path.join(home, '.claude'), profile, project]) fs.mkdirSync(dir, { recursive: true });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  configureUserDataDir(profile);
  const previous = getActiveAppSession();
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession(previous.mode, previous.dataOwnerId, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose().catch(() => undefined); });
  resetClaudeCliLoginStatusForTest();
  t.after(() => resetClaudeCliLoginStatusForTest());
  bindNativeProviderAuth('anthropic', { sharedSystem: true });

  const directoryOf = (id: string) => id === 'default' ? path.join(home, '.claude') : accountDirectory('anthropic', id);
  for (const id of IDS) {
    fs.mkdirSync(directoryOf(id), { recursive: true });
    fs.writeFileSync(path.join(directoryOf(id), 'fake-account.json'), JSON.stringify({ email: `${id}@example.com`,
      rateLimits: { five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } }));
  }
  await updatePool('anthropic', pool => ({ ...pool, accounts: IDS.map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));
  const remove = (accountId: string) => updatePool('anthropic', pool => (
    { ...pool, accounts: pool.accounts.filter(account => account.id !== accountId) }));

  const log = path.join(root, 'claude-calls.jsonl');
  const binaryPath = path.join(root, 'claude');
  fs.writeFileSync(binaryPath, fakeClaude(log), { mode: 0o755 });
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  let held = false;
  let generation = 0;
  const config = createHostProviderConfig({ profileDir: profile, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => held, profileHoldGeneration: () => generation, getClaudeBinary: () => binaryPath, publish: () => {} });
  t.after(async () => { await config.close().catch(() => undefined); });
  setAnthropicDiscoveredModels([MODEL, SCHEDULED_MODEL].map(id => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null })));
  t.after(() => setAnthropicDiscoveredModels([]));
  await config.publicViews(true);
  await config.claudeAccounts?.warm();

  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());
  const graph = createHostAgentGraph({ userDataDir: profile, harnessRoot, gateway: null, getManagedSkills: () => [], binaryPath,
    mcpRuntime, mcpProviders: [], storage: new OwnerSessionStorage({ db: () => client }), isProfileHeld: () => held, providerConfig: config } as never);
  t.after(() => graph.maker.shutdown?.());

  const events: QueueEvent[] = [];
  let wake = () => {};
  const publish = (event: QueueEvent) => { events.push(event); wake(); };
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  let selection!: ReturnType<typeof createHostRuntimeSelection>;
  const queue = createInputQueue({
    getMaker: () => graph.maker,
    hub: { publish },
    getOwner: getCurrentDbClientSnapshot,
    readSession: (id: string) => getSessionRowSnapshotStrict(id),
    admitLocalRoute: async () => {},
    sent() {},
    checkTurnProvider: (session: Parameters<typeof graph.checkTurnProvider>[0]) => graph.checkTurnProvider(session),
    markStarted: (...args: Parameters<typeof markSessionTurnStartedDurable>) => markSessionTurnStartedDurable(...args),
    markEnded: (...args: Parameters<typeof markSessionTurnEndedDurable>) => markSessionTurnEndedDurable(...args),
    applyPendingAgentSwitch: (id: string, options: object) => selection.applyPendingAgentSwitch(id, options),
    persistMessage,
  });
  t.after(async () => { await queue.dispose(); });
  selection = createHostRuntimeSelection({
    userDataDir: profile, readProviderGroupBinding: () => null, readProviderGroup: () => null,
    getMaker: () => graph.maker, getMakerIfReady: () => graph.maker,
    publish,
    readOwnerStamp: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    createDbMessage: (id: string, body: unknown) => persistMessage(id, body as never),
    pendingHandoff: createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish() {}, log: quiet }),
    listProviderViews: () => config.currentViews(),
    resolveConfiguredContextWindow: () => 200_000, readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false, codexProxyAuthInjectionState: () => null,
    inputQueue: queue, log: quiet,
  } as never);
  const modelGroups = createHostModelGroups({
    listProviderViews: async () => config.publicViews(true), listLocalAgents: () => ['claude-code'], runningSessions: () => [],
    readPricing: async () => ({ gateway: null, reference: null }), createDbMessage: async () => undefined,
    hasLiveSession: () => false, rebuildForAccountChange: async () => undefined,
    isProfileHeld: () => held, profileHoldGeneration: () => generation,
  });
  t.after(() => modelGroups.dispose());

  await client.drizzle.insert(sessions).values({ id: TASK, source: 'desktop', status: 'active', agentKind: 'cc', model: MODEL,
    providerId: 'anthropic', workingDir: project, agentDeviceId: null, createdAt: 1, updatedAt: 1 });
  setSessionProvider(TASK, 'anthropic');
  t.after(() => clearSessionProvider(TASK));

  const row = async () => (await client.drizzle.select().from(sessions).where(eq(sessions.id, TASK)))[0]!;
  const calls = (kind: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    .filter(call => call.kind === kind)
    .map(call => call.configDir === '' ? MAIN : IDS.find(id => id !== 'default' && directoryOf(id) === call.configDir) ?? call.configDir);
  let sent = 0;
  const settled = async (from: number, clientId: string): Promise<{ ok: boolean; error: string | null }> => {
    while (true) {
      const { error, pendingQueue, turnInProgress } = queue.projection(TASK);
      const done = events.slice(from).some(event => event.sessionId === TASK && event.type === 'done')
        && !pendingQueue.some((item: { clientId: string }) => item.clientId === clientId);
      if (!turnInProgress && !queue.isTurnRunning(TASK) && (error || done)) {
        await queue.drainHistories();
        return { ok: !error, error };
      }
      await new Promise<void>(resolve => { wake = resolve; });
    }
  };
  const say = async (text: string) => {
    const [from, clientId] = [events.length, `message-${++sent}`];
    await queue.enqueue(TASK, { clientId, text });
    return settled(from, clientId);
  };
  const retry = async () => {
    const from = events.length;
    await queue.retryLastError(TASK);
    return settled(from, `message-${sent}`);
  };
  const runScheduled = async () => {
    const from = events.length;
    const { clientId } = await queue.schedulerQueue().enqueuePrompt({ sessionId: TASK, text: 'scheduled run', persistedContent: 'scheduled run',
      origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Fixture', runId: 'run' }, onAccepted() {} });
    return settled(from, clientId);
  };
  const start = async (accountId: string) => {
    await writeAccountBindings([`task:${TASK}`], 'anthropic', accountId);
    assert.equal((await say('first message')).ok, true);
    const sdkSessionId = graph.maker.getSession(TASK)!.sdkSessionId as string;
    const dir = path.join(directoryOf(accountId), 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sdkSessionId}.jsonl`), [
      { type: 'user', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', parentUuid: null, message: { role: 'user', content: 'first message' } },
      { type: 'assistant', uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', parentUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    ].map(entry => JSON.stringify({ ...entry, sessionId: sdkSessionId, isSidechain: false, cwd: project, timestamp: '2026-01-01T00:00:00.000Z' })).join('\n') + '\n');
    await client.drizzle.update(sessions).set({ sdkSessionId, contextTokens: 4_000 }).where(eq(sessions.id, TASK));
    await client.drizzle.insert(messages).values((['user', 'assistant'] as const).map((role, index) => ({ id: `${TASK}-${role}`,
      clientId: `${TASK}-${role}`, sessionId: TASK, role, content: JSON.stringify(`First ${role}`), createdAt: index + 1 })));
  };
  const schedule = (accountId?: string, extra: object = {}) => selection.useScheduledModel(TASK, { agentKind: 'claude-code', providerId: 'anthropic',
    model: SCHEDULED_MODEL, ...(accountId ? { accountId } : {}), effort: null, fastMode: false, ...extra }, { check() {} });
  const borrow = async (providerId: string, named: boolean) => {
    await schedule(named ? THIRD : undefined, { providerId });
    if (named) assert.deepEqual(await runScheduled(), { ok: true, error: null });
    else await writeAccountBindings([`task:${TASK}`], 'anthropic', THIRD, providerId);
  };
  return { row, say, retry, runScheduled, start, schedule, borrow, remove, selection, modelGroups, turns: () => calls('turn'), launches: () => calls('launch'),
    bound: () => readAccountBinding(`task:${TASK}`, 'anthropic')?.accountId,
    baseline: async () => parseScheduledModelBaseline((await row()).scheduledModelBaseline),
    pick: (model: string, providerId = 'anthropic') => selection.setModel(TASK, model, providerId, undefined, undefined),
    hold: () => { held = true; generation++; } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function refuses(f: Fixture, text: string) {
  const [turns, launches] = [f.turns(), f.launches()];
  const said = await f.say(text);
  assert.equal(said.ok, false, 'the message must not run');
  assert.match(said.error ?? '', REMOVED);
  assert.deepEqual(f.turns(), turns, 'no account receives the message');
  assert.deepEqual(f.launches(), launches, 'no account is started');
}

test('after an automation borrows another account, a task whose own account was removed says so until the user picks again', unix, async t => {
  const f = await fixture(t);
  await f.start(SECOND);
  await f.schedule('default');
  assert.deepEqual(await f.runScheduled(), { ok: true, error: null });
  assert.deepEqual(f.turns(), [SECOND, MAIN]);
  await f.remove(SECOND);

  await refuses(f, 'back to my own account');
  assert.equal((await f.baseline())?.priorTaskAccounts?.anthropic, SECOND, 'what to return to is kept');
  await refuses(f, 'and again');

  await f.pick(MODEL);
  assert.deepEqual(await f.retry(), { ok: true, error: null });
  assert.equal(await f.baseline(), null);
  assert.equal((await f.row()).model, MODEL);
});

test('a schedule that names a removed account fails before the task changes or anything starts', unix, async t => {
  const f = await fixture(t);
  await f.start(SECOND);
  await f.remove(THIRD);
  const launches = f.launches();
  await assert.rejects(f.schedule(THIRD), REMOVED);
  assert.equal(f.bound(), SECOND);
  assert.equal((await f.row()).model, MODEL);
  assert.deepEqual(f.launches(), launches);

  assert.equal((await f.say('the task still works')).ok, true);
  assert.equal(f.turns().at(-1), SECOND);
  assert.equal(await f.baseline(), null);
});

test('an account removed while the run waits in line fails the run instead of using another account', unix, async t => {
  const f = await fixture(t);
  await writeModelGroupsConfig({ routes: [{ id: 'third-only', name: 'Third only', strategy: 'order',
    candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: SCHEDULED_MODEL, accountId: THIRD }] }] } as never);
  const resolve = async () => f.modelGroups.resolveBoundScheduleModelGroup({
    sessionId: TASK, groupId: 'third-only', localOnly: true, target: await f.row() as never });
  const chosen = await resolve();
  assert.equal(chosen.kind, 'route');
  assert.equal(chosen.route.accountId, THIRD);
  await f.remove(THIRD);
  assert.equal((await resolve()).kind, 'unavailable');

  await assert.rejects(f.schedule(chosen.route.accountId, { modelGroupId: 'third-only' }), REMOVED);
  assert.deepEqual(f.launches(), []);
  assert.equal(f.bound(), undefined);
});

test('an account removed between the switch and the message fails that message', unix, async t => {
  const f = await fixture(t);
  await f.start(SECOND);
  await f.schedule(THIRD);
  await f.remove(THIRD);
  const turns = f.turns();
  await assert.rejects(f.schedule(THIRD), REMOVED, 'the same account is checked again although the task already uses it');
  assert.deepEqual(f.turns(), turns);
  assert.equal((await f.say('back to my own account')).ok, true);
  assert.deepEqual(f.turns(), [...turns, SECOND]);
});

test('a task whose separately added account is gone says so instead of staying on the borrowed one', unix, async t => {
  const f = await fixture(t);
  const own = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
  await f.pick(MODEL, own);
  await f.start(SECOND);
  await f.schedule('default');
  assert.deepEqual(await f.runScheduled(), { ok: true, error: null });
  await f.remove(SECOND);
  await deleteCreatedSubscriptionProvider(own);
  await f.schedule(THIRD);
  assert.deepEqual((await f.baseline())?.priorTaskAccounts, { [own]: SECOND }, 'a later run does not take the borrowed account for its own');

  await refuses(f, 'back to my own account');
  assert.equal((await f.baseline())?.providerId, own);
  await f.pick(MODEL);
  assert.equal((await f.say('after picking again')).ok, true);
  assert.equal(await f.baseline(), null);
});

for (const named of [true, false]) {
  const who = named ? 'names an account on' : 'only names';
  test(`after a schedule that ${who} another connection, the task returns to its own account even if that connection is deleted`, unix, async t => {
    const f = await fixture(t);
    const other = await createSubscriptionProvider('anthropic', THIRD, 'Other', () => 'aaaaaaaa');
    await f.start(SECOND);
    await f.borrow(other, named);
    await f.remove(THIRD);
    await deleteCreatedSubscriptionProvider(other);
    assert.deepEqual(await f.say('back to my own account'), { ok: true, error: null });
    assert.deepEqual(f.turns(), named ? [SECOND, THIRD, SECOND] : [SECOND, SECOND]);
    assert.equal(f.bound(), SECOND);
    assert.equal(await f.baseline(), null);
  });

  test(`after a schedule that ${who} another connection, a task whose own account was removed says so`, unix, async t => {
    const f = await fixture(t);
    const other = await createSubscriptionProvider('anthropic', THIRD, 'Other', () => 'aaaaaaaa');
    await f.start(SECOND);
    await f.borrow(other, named);
    await f.remove(SECOND);
    await refuses(f, 'back to my own account');
    await f.pick(MODEL);
    assert.deepEqual(await f.retry(), { ok: true, error: null });
    assert.notEqual(f.turns().at(-1), THIRD);
  });
}

test('a plugin engine that runs on a connection is checked against that connection', unix, async t => {
  const f = await fixture(t);
  const accounts = createScheduledTaskAccounts({ getDb: () => assert.fail('no database read is needed'), readTaskAccount: () => undefined });
  const route = (providerId: string, accountId: string) => ({ agentKind: 'acp' as const, model: MODEL, providerId, accountId, effort: null, fastMode: false });
  for (const providerId of ['anthropic', 'acp-plugin:tool:engine@anthropic']) {
    accounts.assertAvailable(route(providerId, SECOND));
    assert.equal(accounts.removedAccount(TASK, { ...route(providerId, SECOND), scopeId: 'scope', priorTaskAccounts: { [providerId]: SECOND } }), undefined);
  }
  await f.remove(SECOND);
  for (const providerId of ['anthropic', 'acp-plugin:tool:engine@anthropic']) {
    assert.throws(() => accounts.assertAvailable(route(providerId, SECOND)), REMOVED);
    assert.equal(accounts.removedAccount(TASK, { ...route(providerId, SECOND), scopeId: 'scope', priorTaskAccounts: { [providerId]: SECOND } }), 'account');
  }
  const [own, other] = ['acp-plugin:tool:engine', 'acp-plugin:tool:engine~abcdefgh'];
  assert.equal(accounts.removedAccount(TASK, { ...route(own, SECOND), scopeId: 'scope', priorTaskAccounts: { [other]: SECOND } }), 'account',
    'both connections of one engine share the task\'s account record');
});

test('an ordinary swap still returns to the task\'s own account', unix, async t => {
  const f = await fixture(t);
  await f.start(SECOND);
  await f.schedule(THIRD);
  assert.deepEqual(await f.runScheduled(), { ok: true, error: null });
  assert.equal((await f.say('back to my own account')).ok, true);
  assert.deepEqual(f.turns(), [SECOND, THIRD, SECOND]);
  assert.equal(f.bound(), SECOND);
  assert.equal(await f.baseline(), null);
});

test('a schedule that names no account keeps the task on its own account', unix, async t => {
  const f = await fixture(t);
  await f.start(SECOND);
  await f.schedule();
  assert.deepEqual(await f.runScheduled(), { ok: true, error: null });
  assert.equal(f.turns().at(-1), SECOND);
  assert.equal((await f.row()).model, SCHEDULED_MODEL);
});

test('nothing about the saved account changes while the desktop app holds the profile', unix, async t => {
  const f = await fixture(t);
  await f.start(SECOND);
  await f.schedule('default');
  await f.remove(SECOND);
  const before = await f.row();
  f.hold();
  await f.selection.restoreScheduledModel(TASK).catch(() => undefined);
  const after = await f.row();
  assert.equal(after.scheduledModelBaseline, before.scheduledModelBaseline);
  assert.equal(f.bound(), 'default');
});
