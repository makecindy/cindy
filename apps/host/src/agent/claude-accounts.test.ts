import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { eq } from 'drizzle-orm';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostContextRecoveryRollover } from './context-recovery-assembly.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';
import { createHostAgentGraph } from './runtime.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { createSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { accountDirectory, deleteAccountBindings, readAccountBinding, readOpenAiLegacyAccountsIfReadable, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.ts';

const OWNER = 'owner-host-claude-accounts';
const MODEL = 'claude-sonnet-4-6';
const PREFIX = createHash('sha256').update(OWNER).digest('hex').slice(0, 12);
const SECOND = `cindy-${PREFIX}-22222222-2222-4222-8222-222222222222`;
const THIRD = `cindy-${PREFIX}-33333333-3333-4333-8333-333333333333`;
const MAIN = 'main';
const HISTORY = '99999999-9999-4999-8999-999999999999';
const unix = { timeout: 120_000, skip: process.platform === 'win32' ? 'Fixture uses a POSIX executable script' : false };

const fakeClaude = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const configDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const args = process.argv.slice(2);
const account = JSON.parse(fs.readFileSync(path.join(configDir || path.join(process.env.HOME, '.claude'), 'fake-account.json'), 'utf8'));
const record = kind => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, configDir, resume: args.find(arg => arg.startsWith('--resume='))?.slice('--resume='.length) ?? null }) + '\\n');
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (args.includes('status')) {
  record('status');
  if (account.broken) process.exit(3);
  send(account.signedIn ? { loggedIn: true, authMethod: 'claude.ai', email: account.email, subscriptionType: 'max' } : { loggedIn: false });
} else if (!args.includes('stream-json')) {
  record('other');
} else {
  const sessionId = '11111111-2222-4333-8444-' + String(process.pid).padStart(12, '0');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      const { subtype } = message.request;
      if (subtype === 'initialize' && message.request_id !== 'cindy-init') record('launch');
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: subtype === 'get_usage'
        ? { subscription_type: 'max', rate_limits: account.rateLimits } : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
    } else if (message.type === 'user') {
      const base = { session_id: sessionId, uuid: '11111111-2222-4333-8444-555555555555' };
      send({ type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: '${MODEL}', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.0.0' });
      send({ type: 'assistant', ...base, parent_tool_use_id: null, message: { id: 'msg', type: 'message', role: 'assistant', model: '${MODEL}', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      send({ type: 'result', subtype: 'success', ...base, is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'ok', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
    }
  }).on('close', () => process.exit(0));
}
`;

interface FakeAccount { signedIn?: boolean; broken?: boolean; usedPercent?: number }

async function fixture(context: TestContext, accounts: Record<string, FakeAccount> = {}, graphExtra: Record<string, unknown> = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-claude-accounts-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  for (const dir of [path.join(home, '.claude'), profile, project]) fs.mkdirSync(dir, { recursive: true });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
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
  const setAccount = (id: string, { signedIn = true, broken = false, usedPercent = 10 }: FakeAccount = {}) => {
    fs.mkdirSync(directoryOf(id), { recursive: true });
    fs.writeFileSync(path.join(directoryOf(id), 'fake-account.json'), JSON.stringify({ signedIn, broken, email: `${id}@example.com`,
      rateLimits: { five_hour: { utilization: usedPercent, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } }));
  };
  const ids = ['default', SECOND, THIRD];
  for (const id of ids) setAccount(id, accounts[id]);
  await updatePool('anthropic', pool => ({ ...pool, accounts: ids.map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));

  const log = path.join(root, 'claude-calls.jsonl');
  const binaryPath = path.join(root, 'claude');
  fs.writeFileSync(binaryPath, fakeClaude(log), { mode: 0o755 });
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  let held = false;
  const config = createHostProviderConfig({
    profileDir: profile, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => held, getClaudeBinary: () => binaryPath, publish: () => {},
  });
  t.after(async () => { await config.close().catch(() => undefined); });
  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());
  const graph = createHostAgentGraph({ userDataDir: profile, harnessRoot, gateway: null, getManagedSkills: () => [], binaryPath,
    mcpRuntime, mcpProviders: [], storage: new OwnerSessionStorage({ db: () => client }), isProfileHeld: () => held, providerConfig: config, ...graphExtra } as never);
  t.after(() => graph.maker.shutdown?.());

  const calls = (kind: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    .filter(call => call.kind === kind);
  const launchedAs = () => calls('launch').map(call => call.configDir === '' ? MAIN
    : ids.find(id => id !== 'default' && directoryOf(id) === call.configDir) ?? call.configDir);
  const runTask = async (id: string, providerId: string, extra: object = {}) => {
    const session = await graph.maker.createSession({ id, agentKind: 'claude-code', model: MODEL, workingDir: project, providerId, ...extra } as never);
    const finished = new Promise<void>((resolve, reject) => {
      session.onEvent((event: { type: string; data?: unknown }) => {
        if (event.type === 'done') resolve();
        else if (event.type === 'error') reject(new Error(JSON.stringify(event.data)));
      });
    });
    await session.send('hello');
    await finished;
    return session;
  };
  const editStore = (name: string, edit: (text: string) => string) => {
    const file = ownerScopedUserDataPath(name);
    fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8')));
    readOpenAiLegacyAccountsIfReadable();
  };
  const historyOf = (id: string) => path.join(directoryOf(id), 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  const writeHistory = (id: string, sessionId = HISTORY) => {
    fs.mkdirSync(historyOf(id), { recursive: true });
    fs.writeFileSync(path.join(historyOf(id), `${sessionId}.jsonl`), [
      { type: 'user', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', parentUuid: null, message: { role: 'user', content: 'hello' } },
      { type: 'assistant', uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', parentUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    ].map(row => JSON.stringify({ ...row, sessionId, isSidechain: false, cwd: project, timestamp: '2026-01-01T00:00:00.000Z' })).join('\n') + '\n');
  };
  const fork = () => graph.agent!.forkSdkSession({ sourceSdkSessionId: HISTORY, upToMessageId: undefined, model: MODEL, providerId: 'anthropic', workingDir: project });
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const taskRow = async (id: string) => (await client.drizzle.select().from(sessions).where(eq(sessions.id, id)))[0]!;
  const startedTask = async (id: string, providerId: string) => {
    const session = await runTask(id, providerId);
    const sdkSessionId = session.sdkSessionId as string;
    await session.close();
    writeHistory(readAccountBinding(`task:${id}`, 'anthropic')!.accountId, sdkSessionId);
    await client.drizzle.update(sessions).set({ sdkSessionId, contextTokens: 5_000 }).where(eq(sessions.id, id));
    await client.drizzle.insert(messages).values((['user', 'assistant'] as const).map((role, index) => (
      { id: `${id}-${role}`, clientId: `${id}-${role}`, sessionId: id, role, content: JSON.stringify(`First ${role} message`), createdAt: index + 1 })));
    return sdkSessionId;
  };
  const rollover = createHostContextRecoveryRollover({
    getMaker: () => graph.maker, publish() {}, codexHistory: {}, persistMessage: async () => {}, log: quiet,
    resolveVerifiedWindow: () => 200_000, resolveHandoffWindow: async () => 200_000, pendingHandoff: { set() {}, readGeneration: () => 0 },
  } as never, { assertCurrent() {}, drainHistories: async () => {}, coordinator: { clearError() {} }, resetWireNotes() {}, noteRebuilt() {},
    behindDurableWrites: async (_id: string, _label: string, write: () => Promise<void>) => write() } as never);
  const sendNext = async (id: string) => {
    await rollover.prepareUnhealthySession(id, `${id}-next`);
    const { providerId, sdkSessionId } = await taskRow(id);
    await runTask(id, providerId!, sdkSessionId ? { resumeSessionId: sdkSessionId } : {});
  };
  const chooseConnection = (id: string, providerId: string) =>
    client.drizzle.update(sessions).set({ providerId }).where(eq(sessions.id, id));
  const routeTo = async (id: string, target: { providerId: string; accountId?: string }, crossAccount: boolean) => {
    const selection = createHostRuntimeSelection({
      getMaker: () => graph.maker, getMakerIfReady: () => graph.maker, publish() {}, createDbMessage: async () => {}, log: quiet,
      pendingHandoff: { set() {}, readGeneration: () => 0 }, listProviderViews: async () => config.publicViews(),
      resolveConfiguredContextWindow: () => 200_000, readStoredSessionContextWindowBudget: async () => null,
      contextWindowBudgetChangesEffectiveWindow: () => false, codexProxyAuthInjectionState: () => null,
      inputQueue: { contextRecoveryRollover: () => rollover, accountSelectionReplay: () => undefined, sessionDbAgentKind: () => 'cc',
        isTurnRunning: () => false, isHeldForDesktop: () => held, profileRouteStartupSignal: () => new AbortController().signal,
        wakeSession() {}, refreshQueuedRoute() {}, cancelUsageLimitWait() {} },
      modelGroups: { projectBinding: () => null, readBeforeSendSessionRow: taskRow, describeTurnSwitchCause: () => 'source unavailable', commitTurnRoutePick() {},
        evaluateTurnRouting: async (_id: string, _current: unknown, turn: { excludedCandidateKeys?: ReadonlySet<string> }) => turn.excludedCandidateKeys?.size
          ? { action: 'keep', reason: 'no-alternative' }
          : { action: 'switch', cause: 'preflight-unavailable', selection: { type: 'route', id: 'smart' }, groupName: 'Smart', fromLabel: 'Main', toLabel: 'Other',
            crossEngine: false, crossLocation: false, ...(crossAccount ? { crossAccount: true } : {}),
            target: { agentKind: 'cc', model: MODEL, agentDeviceId: null, ...target } } },
    } as never);
    await selection.applyPendingAgentSwitch(id);
  };
  return { config, graph, historyOf, writeHistory, fork, setAccount, launchedAs, runTask, calls, editStore,
    taskRow, startedTask, sendNext, chooseConnection, routeTo, hold: (value: boolean) => { held = value; } };
}

test('a task on a separately added Claude account starts Claude in that account\'s folder and stays bound to it', unix, async t => {
  const f = await fixture(t);
  const providerId = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');

  await f.runTask('new-task', providerId);

  assert.deepEqual(f.launchedAs(), [SECOND]);
  assert.equal(readAccountBinding('task:new-task', 'anthropic')?.accountId, SECOND);
  const views = await f.config.publicViews();
  assert.equal(views.find((view: { id: string }) => view.id === providerId)?.connected, true);
});

test('an old task keeps its own account while the main account is signed in and first in line', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);

  await f.runTask('old-task', 'anthropic');
  await f.runTask('main-task', 'anthropic');

  assert.deepEqual(f.launchedAs(), [SECOND, MAIN]);
  assert.equal(readAccountBinding('task:old-task', 'anthropic')?.accountId, SECOND);
  assert.equal(readAccountBinding('task:main-task', 'anthropic')?.accountId, 'default');
});

test('the account a smart route picked is the account Claude starts with', unix, async t => {
  const f = await fixture(t);
  const pickedKey = modelGroupCandidateKey({ providerId: 'anthropic', model: MODEL, agentKind: 'claude-code', accountId: THIRD });
  assert.equal(bindModelGroupSession('routed-task', { type: 'route', id: 'smart' }, pickedKey), true);

  await f.runTask('routed-task', 'anthropic');

  assert.deepEqual(f.launchedAs(), [THIRD]);
  assert.equal(readAccountBinding('task:routed-task', 'anthropic')?.accountId, THIRD);
});

for (const [name, account, reason] of [
  ['signed out', { signedIn: false }, /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/],
  ['not readable', { broken: true }, /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/],
  ['out of quota', { usedPercent: 100 }, /SUBSCRIPTION_ACCOUNT_LIMITED/],
] as const) {
  test(`a task whose account is ${name} is refused and no other account is started`, unix, async t => {
    const f = await fixture(t, { [SECOND]: account });
    await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);

    await assert.rejects(f.runTask('old-task', 'anthropic'), reason);

    assert.deepEqual(f.launchedAs(), []);
    assert.equal(readAccountBinding('task:old-task', 'anthropic')?.accountId, SECOND);
  });
}

test('a task whose account was removed is refused and no other account is started', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== SECOND) }));

  await assert.rejects(f.runTask('old-task', 'anthropic'));

  assert.deepEqual(f.launchedAs(), []);
});

test('nothing starts while the desktop app holds the profile', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  f.hold(true);

  await assert.rejects(f.runTask('old-task', 'anthropic'));

  assert.deepEqual(f.launchedAs(), []);
});

test('the account list shows each account\'s real sign-in and quota', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false }, [THIRD]: { usedPercent: 100 } });

  const view = await readDefaultSubscriptionPoolView('anthropic');

  assert.deepEqual(view.accounts.map(account => [account.id, account.status]),
    [['default', 'ready'], [SECOND, 'signed-out'], [THIRD, 'limited']]);
  const limited = view.accounts.find(account => account.id === THIRD);
  assert.ok(limited?.usage?.claude?.updatedAt);
  assert.equal(limited.usageUpdatedAt, limited.usage.claude.updatedAt);
  const known = await readDefaultSubscriptionPoolView('anthropic', { claudeRead: 'known' });
  assert.equal(known.accounts.find(account => account.id === SECOND)?.status, 'signed-out');
  assert.equal(known.accounts.find(account => account.id === THIRD)?.usageUpdatedAt, limited.usageUpdatedAt);
  assert.equal(f.calls('launch').length, 0);
});

for (const [name, edit] of [
  ['lost its Claude entry', (text: string) => { const file = JSON.parse(text); delete (file.value ?? file).pools.anthropic; return JSON.stringify(file); }],
  ['cannot be read', () => '{"pools":'],
] as const) {
  test(`a bound task is refused, not moved to the main account, when the account file ${name}`, unix, async t => {
    const f = await fixture(t);
    await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
    f.editStore('subscription-accounts.json', edit);

    await assert.rejects(f.runTask('old-task', 'anthropic'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

    assert.deepEqual(f.launchedAs(), []);
  });
}

test('a task on a separate connection that no longer exists is refused, not moved to the main account', unix, async t => {
  const f = await fixture(t);

  await assert.rejects(f.runTask('new-task', 'anthropic-sub-bbbbbbbb'));

  assert.deepEqual(f.launchedAs(), []);
});

test('a paused account keeps its old tasks and takes no new ones', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== THIRD })) }));

  await f.runTask('new-task', 'anthropic');
  await f.runTask('old-task', 'anthropic').catch(() => undefined);

  assert.equal(f.launchedAs()[0], THIRD);
  assert.ok(f.launchedAs().slice(1).every(account => account === SECOND), JSON.stringify(f.launchedAs()));
});

test('reopening a task resumes it on the account it ran on, even with another account first in line', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  const session = await f.runTask('old-task', 'anthropic');
  const sdkSessionId = session.sdkSessionId as string;
  await session.close();

  await f.runTask('old-task', 'anthropic', { resumeSessionId: sdkSessionId });

  assert.deepEqual(f.launchedAs(), [SECOND, SECOND]);
  assert.equal(readAccountBinding(`native:${sdkSessionId}`, 'anthropic')?.accountId, SECOND);
});

test('a fork is made from the task account\'s own history and stays on that account', unix, async t => {
  const f = await fixture(t);
  f.writeHistory(SECOND);
  await writeAccountBindings([`native:${HISTORY}`], 'anthropic', SECOND);

  const { newSdkSessionId } = await f.fork();

  assert.equal(fs.existsSync(path.join(f.historyOf(SECOND), `${newSdkSessionId}.jsonl`)), true);
  assert.equal(fs.existsSync(f.historyOf('default')), false);
  assert.equal(readAccountBinding(`native:${newSdkSessionId}`, 'anthropic')?.accountId, SECOND);
});

test('a fork is refused instead of using the main account\'s copy when the account file cannot be read', unix, async t => {
  const f = await fixture(t);
  f.writeHistory('default');
  await writeAccountBindings([`native:${HISTORY}`], 'anthropic', SECOND);
  f.editStore('subscription-accounts.json', () => '{"pools":');

  await assert.rejects(f.fork(), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

  assert.deepEqual(fs.readdirSync(f.historyOf('default')), [`${HISTORY}.jsonl`]);
});

test('an extra account works, and shows as connected, while the main account is signed out', unix, async t => {
  const f = await fixture(t, { default: { signedIn: false } });
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);

  await f.runTask('old-task', 'anthropic');

  assert.deepEqual(f.launchedAs(), [SECOND]);
  const views = await f.config.publicViews();
  assert.equal(views.find((view: { id: string }) => view.id === 'anthropic')?.connected, true);
});

test('models are discovered through an account that can sign in, not always the main one', unix, async t => {
  const f = await fixture(t, { default: { signedIn: false } });

  await f.graph.maker.refreshAgentLocalModels('claude-code', { providerId: 'anthropic', onSupportedModels: () => {} });

  assert.deepEqual(f.launchedAs(), [SECOND]);
});

for (const [name, from, to] of [['to a separately added account', MAIN, SECOND], ['back to the main account', SECOND, MAIN]] as const) {
  test(`switching a task in progress ${name} starts a new Claude session on the chosen account`, unix, async t => {
    const f = await fixture(t);
    const work = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
    const connection = (account: string) => account === MAIN ? 'anthropic' : work;
    await f.startedTask('task', connection(from));

    await f.chooseConnection('task', connection(to));
    await f.sendNext('task');

    assert.deepEqual(f.launchedAs(), [from, to]);
    assert.deepEqual(f.calls('launch').map(call => call.resume), [null, null]);
    assert.equal(readAccountBinding('task:task', 'anthropic')?.accountId, to === MAIN ? 'default' : to);
  });
}

test('a task from before accounts were recorded can switch to a separately added account', unix, async t => {
  const f = await fixture(t);
  const work = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
  const sdkSessionId = await f.startedTask('task', 'anthropic');
  await deleteAccountBindings(['task:task', `native:${sdkSessionId}`], 'anthropic');

  await f.chooseConnection('task', work);
  await f.sendNext('task');

  assert.deepEqual(f.launchedAs(), [MAIN, SECOND]);
});

test('a task that stays on its account keeps its Claude session', unix, async t => {
  const f = await fixture(t);
  const work = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
  const sdkSessionId = await f.startedTask('task', work);

  await f.sendNext('task');

  assert.deepEqual(f.calls('launch').map(call => call.resume), [null, sdkSessionId]);
  assert.deepEqual(f.launchedAs(), [SECOND, SECOND]);
});

test('switching to an account that is signed out is refused and leaves the task\'s session alone', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false } });
  const work = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
  const sdkSessionId = await f.startedTask('task', 'anthropic');

  await f.chooseConnection('task', work);
  await assert.rejects(f.sendNext('task'), /No subscription account is available/);

  assert.deepEqual(f.launchedAs(), [MAIN]);
  assert.equal((await f.taskRow('task')).sdkSessionId, sdkSessionId);
});

for (const separate of [false, true]) {
  test(`a smart route that moves a task to ${separate ? 'another connection' : 'another account'} mid-task starts the next turn there`, unix, async t => {
    const f = await fixture(t);
    const providerId = separate ? await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa') : 'anthropic';
    await f.startedTask('task', 'anthropic');

    await f.routeTo('task', { providerId, accountId: SECOND }, !separate);
    await f.sendNext('task');

    assert.deepEqual(f.launchedAs(), [MAIN, SECOND]);
    assert.equal(readAccountBinding('task:task', 'anthropic')?.accountId, SECOND);
  });
}

test('a smart route that stops naming an account frees the task from the one it was on', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'anthropic', SECOND);
  await f.startedTask('task', 'anthropic');

  await f.routeTo('task', { providerId: 'anthropic' }, true);
  await f.sendNext('task');

  assert.deepEqual(f.launchedAs(), [SECOND, MAIN]);
});

test('a smart route cannot move a task to an account that is paused', unix, async t => {
  const f = await fixture(t);
  const sdkSessionId = await f.startedTask('task', 'anthropic');
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id === SECOND })) }));

  await f.routeTo('task', { providerId: 'anthropic', accountId: SECOND }, true);

  assert.equal((await f.taskRow('task')).sdkSessionId, sdkSessionId);
  assert.equal(readAccountBinding('task:task', 'anthropic')?.accountId, 'default');
});

test('a task whose smart route picked an account is refused when the account file no longer lists any', unix, async t => {
  const f = await fixture(t);
  const pickedKey = modelGroupCandidateKey({ providerId: 'anthropic', model: MODEL, agentKind: 'claude-code', accountId: THIRD });
  bindModelGroupSession('routed-task', { type: 'route', id: 'smart' }, pickedKey);
  f.editStore('subscription-accounts.json', text => { const file = JSON.parse(text); delete (file.value ?? file).pools.anthropic; return JSON.stringify(file); });

  await assert.rejects(f.runTask('routed-task', 'anthropic'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

  assert.deepEqual(f.launchedAs(), []);
});

test('with the record of which accounts are separate unreadable, new tasks are refused and old ones keep their account', unix, async t => {
  const f = await fixture(t, { default: { signedIn: false } });
  await writeAccountBindings(['task:old-task'], 'anthropic', THIRD);
  fs.writeFileSync(ownerScopedUserDataPath('subscription-account-placement.json'), '{"accounts":');

  await assert.rejects(f.runTask('new-task', 'anthropic'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
  await f.runTask('old-task', 'anthropic');

  assert.deepEqual(f.launchedAs(), [THIRD]);
});

test('a companion task on an extra Claude account waits for servicePath, resolves its environment, and launches in that account\'s folder', unix, async t => {
  let releasePath!: () => void;
  let markWaitingOnPath!: () => void;
  let pathAwaited = false;
  const waitingOnPath = new Promise<void>(resolve => { markWaitingOnPath = resolve; });
  const rawServicePath = new Promise<void>(resolve => { releasePath = resolve; });
  const servicePath = {
    then<TResult1 = void, TResult2 = never>(
      onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) {
      pathAwaited = true;
      markWaitingOnPath();
      return rawServicePath.then(onfulfilled, onrejected);
    },
  } as unknown as Promise<void>;
  const resolvedSessions: string[] = [];
  let assertCurrentCalls = 0;
  const f = await fixture(t, { default: { signedIn: false } }, {
    servicePath,
    resolveSessionEnvironment: async (sessionId: string) => {
      resolvedSessions.push(sessionId);
      return { identity: 'companion-extra-account-env', assertCurrent: () => { assertCurrentCalls += 1; } };
    },
  });
  const providerId = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');

  await f.config.claudeAccounts.warm();
  const authStatus = await f.graph.maker.getAgentAuthState('claude-code');
  assert.equal(typeof authStatus.authenticated, 'boolean');
  assert.equal(pathAwaited, false);

  const running = f.runTask('companion-extra-account', providerId, {
    botRuntimeProfile: {
      botId: 'imported-bot',
      profileVersion: 1,
      skillPolicy: { mode: 'inherit', configured: [], catalog: [] },
      mcpPolicy: { mode: 'inherit', configured: [], catalog: [] },
      toolsetPolicy: { mode: 'inherit', configured: [], catalog: [] },
    },
  });
  await waitingOnPath;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.launchedAs(), []);
  assert.deepEqual(resolvedSessions, []);

  releasePath();
  await running;

  assert.deepEqual(f.launchedAs(), [SECOND]);
  assert.deepEqual(resolvedSessions, ['companion-extra-account']);
  assert.ok(assertCurrentCalls > 0);
});
