import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { watch } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { bindHostProviderInfo, hostProviderInfo } from './pluginProviderInfoCore.ts';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostAgentGraph } from './runtime.ts';
import { activeHostSubscriptionAccounts } from './subscriptionAccountsCore.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { readDefaultSubscriptionPoolUsage, readDefaultSubscriptionPoolView, readDefaultSubscriptionUsage } from '../device-link-usage-plugins.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { subscriptionAccountTasks } from '../test-support/subscription-account-tasks.ts';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { bindNativeProviderAuth, isNativeProviderAuthBound, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { createSubscriptionProvider, placeSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/placement.ts';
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
if (args.includes('login')) {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind: 'login', configDir, email: args.includes('--email') ? args[args.indexOf('--email') + 1] : null }) + '\\n');
  const signIn = () => {
    if (!fs.existsSync(path.join(process.env.HOME, 'next-claude.json'))) process.exit(1);
    fs.copyFileSync(path.join(process.env.HOME, 'next-claude.json'), path.join(configDir || path.join(process.env.HOME, '.claude'), 'fake-account.json'));
    process.exit(0);
  };
  const waiting = path.join(process.env.HOME, 'wait-for-login');
  if (!fs.existsSync(waiting)) signIn();
  fs.watch(process.env.HOME, () => { if (!fs.existsSync(waiting)) signIn(); });
  fs.writeFileSync(path.join(process.env.HOME, 'login-started'), String(process.pid));
  setInterval(() => {}, 60_000);
} else {
const saved = path.join(configDir || path.join(process.env.HOME, '.claude'), 'fake-account.json');
const read = () => fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, 'utf8')) : { signedIn: false };
const account = read();
const record = (kind, text) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, configDir, ...(text === undefined ? {} : { text }), resume: args.find(arg => arg.startsWith('--resume='))?.slice('--resume='.length) ?? null }) + '\\n');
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
      if (subtype === 'interrupt') send({ type: 'result', subtype: 'error_during_execution', session_id: sessionId, uuid: '11111111-2222-4333-8444-555555555555', is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], errors: [] });
      if (subtype === 'initialize' && message.request_id !== 'cindy-init') record('launch');
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: subtype === 'get_usage'
        ? { subscription_type: 'max', rate_limits: account.rateLimits } : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
    } else if (message.type === 'user') {
      const said = typeof message.message.content === 'string' ? message.message.content : message.message.content.map(block => block.text ?? '').join('');
      record('turn', said);
      const base = { session_id: sessionId, uuid: '11111111-2222-4333-8444-555555555555' };
      send({ type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: '${MODEL}', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.0.0' });
      send({ type: 'assistant', ...base, parent_tool_use_id: null, message: { id: 'msg', type: 'message', role: 'assistant', model: '${MODEL}', content: [{ type: 'text', text: read().signedIn ? 'ok' : 'Failed to authenticate. API Error: 401 Invalid authentication credentials' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }, ...(read().signedIn ? {} : { error: 'authentication_failed' }) });
      if (said.trim().endsWith('hold the reply')) return;
      if (line.includes('start a helper')) send({ type: 'system', subtype: 'task_started', ...base, task_id: 'helper', tool_use_id: 'helper-call', description: 'helper', task_type: 'local_agent' });
      const { signedIn, stopsAt } = read();
      if (signedIn && stopsAt) {
        send({ type: 'result', subtype: 'success', ...base, is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'You have hit your usage limit · resets ' + stopsAt, stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
        return;
      }
      if (signedIn) record('reply');
      send({ type: 'result', subtype: 'success', ...base, is_error: !signedIn, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: signedIn ? 'ok' : 'Failed to authenticate. API Error: 401 Invalid authentication credentials', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
    }
  }).on('close', () => process.exit(0));
}
}
`;

interface FakeAccount { signedIn?: boolean; broken?: boolean; usedPercent?: number; stopsAt?: string }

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
  const setAccount = (id: string, { signedIn = true, broken = false, usedPercent = 10, stopsAt }: FakeAccount = {}) => {
    fs.mkdirSync(directoryOf(id), { recursive: true });
    fs.writeFileSync(path.join(directoryOf(id), 'fake-account.json'), JSON.stringify({ signedIn, broken, stopsAt, email: `${id}@example.com`,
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
  let holds = 0;
  const config = createHostProviderConfig({
    profileDir: profile, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => held, profileHoldGeneration: () => holds, getClaudeBinary: () => binaryPath, publish: () => {},
  });
  t.after(async () => { await config.close().catch(() => undefined); });
  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());
  const graph = createHostAgentGraph({ userDataDir: profile, harnessRoot, gateway: null, getManagedSkills: () => [], binaryPath: () => binaryPath,
    mcpRuntime, mcpProviders: [], storage: new OwnerSessionStorage({ db: () => client }), isProfileHeld: () => held, providerConfig: config, ...graphExtra } as never);
  t.after(() => graph.maker.shutdown?.());

  const calls = (kind: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    .filter(call => call.kind === kind);
  const launchedAs = () => calls('launch').map(call => call.configDir === '' ? MAIN
    : ids.find(id => id !== 'default' && directoryOf(id) === call.configDir) ?? call.configDir);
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
  const nextLogin = (email: string) => fs.writeFileSync(path.join(home, 'next-claude.json'), JSON.stringify({ signedIn: true, email,
    rateLimits: { five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } }));
  const waitingLogin = async (signIn: () => Promise<unknown>, stop: (pid: number) => unknown) => {
    const [waiting, started] = ['wait-for-login', 'login-started'].map(name => path.join(home, name)) as [string, string];
    fs.rmSync(started, { force: true });
    fs.writeFileSync(waiting, '');
    const result = signIn().then(() => 'signed in', (error: Error) => error.message);
    const pid = () => fs.existsSync(started) ? Number(fs.readFileSync(started, 'utf8')) : 0;
    for await (const _ of watch(home, { signal: t.signal })) if (pid()) break;
    await stop(pid());
    fs.rmSync(waiting);
    return result;
  };
  const fork = () => graph.agent!.forkSdkSession({ sourceSdkSessionId: HISTORY, upToMessageId: undefined, model: MODEL, providerId: 'anthropic', workingDir: project });
  const tasks = subscriptionAccountTasks({ client, graph, config, project, agentKind: 'claude-code', model: MODEL, held: () => held, after: t.after,
    started: (id, sdkSessionId) => writeHistory(readAccountBinding(`task:${id}`, 'anthropic')!.accountId, sdkSessionId) });
  return { config, graph, profile, historyOf, writeHistory, fork, setAccount, nextLogin, directoryOf, launchedAs, calls, editStore, ...tasks, hold: (value: boolean) => { held = value; if (value) holds++; },
    waitingLogin, switchTo: (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId }) };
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
  test(`a conversation kept on an account that is ${name} is refused, while a task without one starts on another account`, unix, async t => {
    const f = await fixture(t, { [SECOND]: account });
    await writeAccountBindings(['task:old-task', 'task:new-start'], 'anthropic', SECOND);
    f.writeHistory(SECOND);

    await assert.rejects(f.runTask('old-task', 'anthropic', { resumeSessionId: HISTORY }), reason);
    assert.deepEqual(f.launchedAs(), []);
    assert.equal(readAccountBinding('task:old-task', 'anthropic')?.accountId, SECOND);

    await f.runTask('new-start', 'anthropic');
    assert.deepEqual(f.launchedAs(), [MAIN]);
    assert.equal(readAccountBinding('task:new-start', 'anthropic')?.accountId, 'default');
  });
}

test('a conversation kept on a removed account is refused, while a task without one starts on another account', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task', 'task:new-start'], 'anthropic', SECOND);
  f.writeHistory(SECOND);
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== SECOND) }));

  await assert.rejects(f.runTask('old-task', 'anthropic', { resumeSessionId: HISTORY }));
  assert.deepEqual(f.launchedAs(), []);

  await f.runTask('new-start', 'anthropic');
  assert.deepEqual(f.launchedAs(), [MAIN]);
});

test('an old task that names no provider still runs on its own Claude account', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  await writeAccountBindings([`native:${HISTORY}`], 'anthropic', THIRD);
  f.writeHistory(THIRD);

  await f.runTask('old-task', null);
  await f.runTask('reopened-task', null, { resumeSessionId: HISTORY });

  assert.deepEqual(f.launchedAs(), [SECOND, THIRD]);
  assert.equal(readAccountBinding('task:old-task', 'anthropic')?.accountId, SECOND);
});

for (const [name, accounts, reason] of [
  ['its account is signed out', { [SECOND]: { signedIn: false } }, /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/],
  ['the main account is signed out', { default: { signedIn: false } }, /claude-code not authenticated/],
] as const) {
  test(`an old conversation that names no provider never goes on with the main Claude account when ${name}`, unix, async t => {
    const f = await fixture(t, accounts);
    await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
    f.writeHistory(SECOND);

    await assert.rejects(f.runTask('old-task', null, { resumeSessionId: HISTORY }), reason);

    assert.deepEqual(f.launchedAs(), []);
    assert.equal(readAccountBinding('task:old-task', 'anthropic')?.accountId, SECOND);
  });
}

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
  assert.equal(f.calls('launch').length, 0);
});

test('an account moved into the main pool is still found by its earlier provider id', unix, async t => {
  await fixture(t, { [SECOND]: { usedPercent: 35 } });
  const earlier = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
  await placeSubscriptionAccount('anthropic', SECOND, 'anthropic');
  await writeStoredAccountUsage('anthropic', SECOND, { source: 'oauth-endpoint', updatedAt: Date.now(),
    fiveHour: { utilization: 35, resetsAt: 9_999_999_999 }, sevenDay: null, scoped: [] });

  const { accounts } = await readDefaultSubscriptionUsage(earlier);

  assert.deepEqual((accounts as { accountId: string; providerId: string }[]).map(row => [row.accountId, row.providerId]), [[SECOND, 'anthropic']]);
  assert.equal((await readDefaultSubscriptionPoolUsage(earlier))?.claudeUsage?.fiveHour?.utilization, 35);
  await assert.rejects(readDefaultSubscriptionUsage('anthropic-sub-bbbbbbbb'), { code: 'NOT_FOUND' });
  assert.deepEqual((await readDefaultSubscriptionUsage('xai')).accounts, []);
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

for (const next of ['message', 'task'] as const) {
  test(`an account linked to another Claude login stops before the next ${next} once that login changes`, unix, async t => {
    const f = await fixture(t);
    const linked = path.join(process.env.HOME!, 'other-claude');
    await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id !== SECOND ? account
      : { ...account, linkedLogin: { directory: linked, identity: `${SECOND}@example.com` } }) }));
    f.setAccount(SECOND);
    await writeAccountBindings(['task:first', 'task:second'], 'anthropic', SECOND);
    f.writeHistory(SECOND);

    const running = await f.runTask('first', 'anthropic');
    fs.cpSync(path.join(accountDirectory('anthropic', THIRD), 'fake-account.json'), path.join(linked, 'fake-account.json'));

    if (next === 'message') await assert.rejects(running.send('next'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
    else await assert.rejects(f.runTask('second', 'anthropic', { resumeSessionId: HISTORY }), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
    assert.deepEqual(f.launchedAs(), [SECOND]);
  });
}

test('a paused account takes no new tasks and never goes on with a conversation it kept', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  f.writeHistory(SECOND);
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== THIRD })) }));

  await f.runTask('new-task', 'anthropic');
  await assert.rejects(f.runTask('old-task', 'anthropic', { resumeSessionId: HISTORY }), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

  assert.deepEqual(f.launchedAs(), [THIRD]);
  assert.equal(readAccountBinding('task:old-task', 'anthropic')?.accountId, SECOND);
});

test('signing in to the main Claude account again counts at once', unix, async t => {
  const f = await fixture(t, { default: { signedIn: false }, [SECOND]: { signedIn: false }, [THIRD]: { signedIn: false } });
  await assert.rejects(f.runTask('before', 'anthropic'));
  f.setAccount('default');

  assert.equal((await f.config.claudeNative.runClaudeCliLogin(new AbortController().signal)).ok, true);

  await f.runTask('after', 'anthropic');
  assert.deepEqual(f.launchedAs(), [MAIN]);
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

test('a task that runs on another computer is not held up by an account that is signed out on this one', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false } });
  const work = await createSubscriptionProvider('anthropic', SECOND, 'Work', () => 'aaaaaaaa');
  const sdkSessionId = await f.startedTask('task', 'anthropic');
  const moved = { agentKind: 'claude-code', providerId: work, model: MODEL, sdkSessionId };
  const { needsNewSession } = activeHostSubscriptionAccounts()!;

  await assert.rejects(needsNewSession('task', moved), /No subscription account is available/);
  assert.equal(await needsNewSession('task', { ...moved, agentDeviceId: 'other-computer' }), false);
  assert.deepEqual(f.launchedAs(), [MAIN]);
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

  await f.config.subscriptionAccounts.warm();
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

test('an account added on Host signs in to its own folder and the next task starts with it', unix, async t => {
  const f = await fixture(t);
  f.nextLogin('work@example.com');

  const connection = await f.config.subscriptionAccounts.change({ action: 'create', providerId: 'anthropic', loginKey: 'one' });

  assert.ok(getActiveCatalog().providers.some(provider => provider.id === connection), 'models can be picked on it right away');
  const view = await readDefaultSubscriptionPoolView(connection, { localView: true });
  assert.deepEqual(view.accounts.map(account => [account.identity, account.status]), [['work@example.com', 'ready']]);
  const folder = f.directoryOf(view.accounts[0]!.id);
  assert.deepEqual(f.calls('login').map(call => call.configDir), [folder]);
  assert.equal((await f.config.publicViews()).find((row: { id: string }) => row.id === connection)?.name, 'Claude · work@example.com');
  await f.runTask('new-task', connection);
  assert.deepEqual(f.launchedAs(), [folder]);
});

test('adding another Claude account keeps the main account\'s model list', unix, async t => {
  const f = await fixture(t);
  fs.rmSync(ownerScopedUserDataPath('subscription-accounts.json'));
  readOpenAiLegacyAccountsIfReadable();
  const { nativeModelDiscovery, subscriptionAccounts } = f.config;
  await f.config.publicViews();
  nativeModelDiscovery.authChanged('anthropic', true, { email: 'default@example.com' });
  nativeModelDiscovery.noteClaudeModels('anthropic', [{ value: 'claude-opus-9-1', displayName: 'Opus 9.1' }]);
  await nativeModelDiscovery.waitForIdleForTest();
  const offered = async () => ((await f.config.publicViews()).find((row: { id: string }) => row.id === 'anthropic')?.models['claude-code'] ?? [])
    .some((model: { id: string }) => model.id === 'claude-opus-9-1');
  assert.equal(await offered(), true);

  f.nextLogin('work@example.com');
  await subscriptionAccounts.change({ action: 'add', providerId: 'anthropic', loginKey: 'one' });
  await nativeModelDiscovery.waitForIdleForTest();

  assert.equal(await offered(), true);
});

test('the main Claude login already on this computer is connected without signing in again', unix, async t => {
  const f = await fixture(t);
  await updatePool('anthropic', pool => ({ ...pool, disconnected: true, accounts: pool.accounts.filter(account => account.id !== 'default') }));
  unbindNativeProviderAuth('anthropic');

  await f.config.subscriptionAccounts.change({ action: 'connect', providerId: 'anthropic', target: 'default', loginKey: 'one' });
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id === 'default') }));
  await f.runTask('main-task', 'anthropic');

  assert.deepEqual([f.calls('login'), f.launchedAs()], [[], [MAIN]]);
  assert.equal(isNativeProviderAuthBound('anthropic'), true);
});

for (const account of ['main', 'extra']) test(`the ${account} account cannot be signed in again or removed while a finished reply still waits for a helper`, unix, async t => {
  const f = await fixture(t);
  const accountId = account === 'main' ? 'default' : SECOND;
  if (account === 'main') {
    fs.rmSync(ownerScopedUserDataPath('subscription-accounts.json'));
    readOpenAiLegacyAccountsIfReadable();
  } else await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(({ id }) => id === SECOND) }));
  const task = await f.runTask('task', 'anthropic');
  f.nextLogin('work@example.com');
  await f.config.subscriptionAccounts.change({ action: 'add', providerId: 'anthropic', loginKey: 'one' });
  await readDefaultSubscriptionPoolView('anthropic', { localView: true });
  const change = (action: 'login' | 'remove') => f.config.subscriptionAccounts.change({ action, providerId: 'anthropic', accountId, loginKey: 'one' });

  const replied = new Promise<void>(resolve => { task.onEvent((event: { type: string }) => { if (event.type === 'done') resolve(); }); });
  await task.send('start a helper');
  await replied;
  assert.equal(task.isAwaitingBackgroundTasks(), true);

  f.nextLogin('someone-else@example.com');
  await assert.rejects(change('login'), { message: 'Account is in use' });
  await assert.rejects(change('remove'), { message: 'Account is in use' });
  await task.close();
  await assert.rejects(change('login'), { message: 'account_mismatch' });
  await change('remove');
});

test('an account signed in again as someone else keeps its task stopped until the right person signs in', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false } });
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id === SECOND
    ? { ...account, lastConfirmedIdentity: `${SECOND}@example.com` } : { ...account, paused: true }) }));
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  const signInAgain = () => f.config.subscriptionAccounts.change({ action: 'login', providerId: 'anthropic', accountId: SECOND, loginKey: 'one' });

  f.nextLogin('someone-else@example.com');
  await assert.rejects(signInAgain(), { message: 'account_mismatch' });
  await assert.rejects(f.runTask('old-task', 'anthropic'));
  assert.deepEqual(f.launchedAs(), []);

  f.nextLogin(`${SECOND}@example.com`);
  await signInAgain();
  await f.runTask('old-task', 'anthropic');
  assert.deepEqual(f.launchedAs(), [SECOND]);
  assert.deepEqual(f.calls('login').map(call => call.email), [`${SECOND}@example.com`, `${SECOND}@example.com`]);
});

test('an open task stops when its account is signed in as someone else, and goes on when the sign-in was only given up', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'anthropic', SECOND);
  const open = await f.runTask('old-task', 'anthropic');
  const signInAgain = () => f.config.subscriptionAccounts.change({ action: 'login', providerId: 'anthropic', accountId: SECOND, loginKey: 'one' });

  await assert.rejects(signInAgain(), { message: 'login_failed' });
  const finished = new Promise<void>(resolve => { open.onEvent((event: { type: string }) => { if (event.type === 'done') resolve(); }); });
  await open.send('next');
  await finished;

  f.nextLogin('someone-else@example.com');
  await assert.rejects(signInAgain(), { message: 'account_mismatch' });
  await assert.rejects(open.send('again'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
});

test('a main-account task that was open before other accounts were added stops when the main account is signed in as someone else', unix, async t => {
  const f = await fixture(t);
  fs.rmSync(ownerScopedUserDataPath('subscription-accounts.json'));
  readOpenAiLegacyAccountsIfReadable();
  const [open, quiet, busy] = [await f.runTask('main-task', 'anthropic'), await f.runTask('quiet-task', 'anthropic'), await f.runTask('busy-task', 'anthropic')];
  const signInAgain = () => f.config.subscriptionAccounts.change({ action: 'login', providerId: 'anthropic', accountId: 'default', loginKey: 'one' });
  const replied = async (task: typeof open, text: string) => {
    const finished = new Promise<void>(resolve => { task.onEvent((event: { type: string }) => { if (event.type === 'done') resolve(); }); });
    await task.send(text);
    await finished;
  };
  f.nextLogin('work@example.com');
  await f.config.subscriptionAccounts.change({ action: 'add', providerId: 'anthropic', loginKey: 'one' });
  await readDefaultSubscriptionPoolView('anthropic', { localView: true });
  await replied(open, 'still me');
  const replying = new Promise<void>(resolve => { busy.onEvent((event: { type: string }) => { if (event.type === 'text') resolve(); }); });
  await busy.send('hold the reply');
  await replying;
  await assert.rejects(signInAgain(), { message: 'Account is in use' });
  await busy.close();

  f.nextLogin('someone-else@example.com');
  await assert.rejects(signInAgain(), { message: 'account_mismatch' });
  await assert.rejects(open.send('as someone else'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);

  f.nextLogin('default@example.com');
  await signInAgain();
  await replied(quiet, 'me again');
  assert.deepEqual(f.calls('turn').map(call => call.configDir), ['', '', '', '', '', ''], 'every message went out from the main account');
});

for (const open of [false, true]) {
  test(`a task that stopped ${open ? 'during a reply' : 'before it could start'} because its Claude login ended goes on with the same account once that signs in again, and answers once`, unix, async t => {
    const f = await fixture(t);
    await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id === SECOND
      ? { ...account, lastConfirmedIdentity: `${SECOND}@example.com` } : { ...account, paused: true }) }));
    await writeAccountBindings(['task:task'], 'anthropic', SECOND);
    const chat = await f.chat('task', 'anthropic');
    if (open) assert.equal(await chat.say('first'), null);
    f.setAccount(SECOND, { signedIn: false });
    const answers = () => f.calls('reply').slice(open ? 1 : 0).map(call => call.configDir);
    assert.match(await chat.say('question') ?? '', open ? /401/ : /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
    f.nextLogin(`${SECOND}@example.com`);

    await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'anthropic', accountId: SECOND, loginKey: 'one' });
    assert.deepEqual(answers(), [], 'signing in alone sends nothing');
    assert.equal(await chat.retry(), null);

    assert.deepEqual(answers(), [f.directoryOf(SECOND)]);
    assert.ok(f.launchedAs().every(account => account === SECOND), JSON.stringify(f.launchedAs()));
    assert.equal(readAccountBinding('task:task', 'anthropic')?.accountId, SECOND);
    if (!open) assert.deepEqual(await chat.said(), ['question']);
  });
}

const paused = (...ids: string[]) => updatePool('anthropic', pool => ({ ...pool,
  accounts: pool.accounts.map(account => ({ ...account, paused: ids.includes(account.id) })) }));
const removed = (id: string) => updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== id) }));

async function talking(t: TestContext) {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'anthropic', SECOND);
  const chat = await f.chat('task', 'anthropic');
  assert.equal(await chat.say('the first question'), null);
  const turns = () => f.calls('turn').map(call => [call.configDir, call.text] as const);
  const sentTo = (id: string, text: string) => turns().filter(([dir, sent]) => dir === (id === 'default' ? '' : f.directoryOf(id)) && sent.includes(text)).length;
  return { ...f, chat, turns, sentTo, account: () => readAccountBinding('task:task', 'anthropic')?.accountId };
}

for (const [name, block] of [
  ['is paused', async () => { await paused(SECOND); }],
  ['is removed', async () => { await removed(SECOND); }],
  ['is signed out', async f => { f.setAccount(SECOND, { signedIn: false }); assert.match(await f.chat.say('hello?') ?? '', /401/); }],
  ['reaches its limit during a reply', async f => { f.setAccount(SECOND, { stopsAt: '5pm' }); assert.match(await f.chat.say('hello?') ?? '', /hit your usage limit/); }],
  ['is seen out of quota', async f => { f.setAccount(SECOND, { usedPercent: 100 }); await activeHostSubscriptionAccounts()!.facts.facts('anthropic', SECOND, () => {}, { fresh: true }); }],
] satisfies [string, (f: Awaited<ReturnType<typeof talking>>) => Promise<unknown>][]) {
  test(`when the account of an open conversation ${name}, the next message goes once to another account of the same connection, with the conversation`, unix, async t => {
    const f = await talking(t);
    await createSubscriptionProvider('anthropic', THIRD, 'Work', () => 'aaaaaaaa');
    await block(f);

    assert.equal(await f.chat.say('the second question'), null);

    assert.deepEqual([f.launchedAs(), f.account()], [[SECOND, MAIN], 'default']);
    assert.deepEqual([f.sentTo(SECOND, 'the second question'), f.sentTo('default', 'the second question')], [0, 1]);
    assert.equal(f.sentTo('default', 'the first question'), 1, 'the new account gets the earlier conversation');
    assert.deepEqual((await f.chat.said()).filter(text => text !== 'hello?'), ['the first question', 'the second question']);

    if (name !== 'is removed') await f.config.subscriptionAccounts.change({ action: 'remove', providerId: 'anthropic', accountId: SECOND });
    assert.equal(await f.chat.say('the third question'), null);
    assert.deepEqual([f.launchedAs(), f.sentTo('default', 'the third question')], [[SECOND, MAIN], 1]);
  });
}

test('a paused account with no other account on its connection stops the message, and unpausing it sends that message once', unix, async t => {
  const f = await talking(t);
  await createSubscriptionProvider('anthropic', THIRD, 'Work', () => 'aaaaaaaa');
  await paused(SECOND, 'default');

  assert.match(await f.chat.say('the second question') ?? '', /account/i);
  assert.deepEqual([f.launchedAs(), f.account(), f.turns().length], [[SECOND], SECOND, 1]);

  await paused('default');
  assert.equal(await f.chat.retry(), null);
  assert.deepEqual([f.sentTo(SECOND, 'the second question'), f.account(), f.turns().length], [1, SECOND, 2]);
  assert.deepEqual(await f.chat.said(), ['the first question', 'the second question']);
});

for (const [name, block, reason] of [
  ['is paused', async () => { await paused(SECOND); }, /account/i],
  ['reaches its limit', async f => { f.setAccount(SECOND, { stopsAt: '5pm' }); await f.chat.say('hello?'); f.setAccount(SECOND, { stopsAt: '5pm', usedPercent: 100 }); }, /SUBSCRIPTION_ACCOUNT_LIMITED|usage limit/],
] satisfies [string, (f: Awaited<ReturnType<typeof talking>>) => Promise<unknown>, RegExp][]) {
  test(`a task given an account by the user keeps it when that account ${name}, and says so`, unix, async t => {
    const f = await talking(t);
    const key = modelGroupCandidateKey({ providerId: 'anthropic', model: MODEL, agentKind: 'claude-code', accountId: SECOND });
    assert.equal(bindModelGroupSession('task', { type: 'route', id: 'smart' }, key), true);
    await block(f);

    assert.match(await f.chat.say('the second question') ?? '', reason);

    assert.ok(f.launchedAs().every(account => account === SECOND), JSON.stringify(f.launchedAs()));
    assert.deepEqual([f.account(), f.sentTo('default', 'the second question')], [SECOND, 0]);
  });
}

test('with every account out of quota the message is not sent, the earliest reset is given, and it goes on once an account has quota again', unix, async t => {
  const f = await talking(t);
  const facts = activeHostSubscriptionAccounts()!.facts;
  for (const id of ['default', SECOND, THIRD]) {
    f.setAccount(id, { usedPercent: 100 });
    await facts.facts('anthropic', id, () => {}, { fresh: true });
  }

  const stopped = await f.chat.say('the second question') ?? '';
  assert.match(stopped, /SUBSCRIPTION_ACCOUNT_LIMITED/);
  assert.match(stopped, /resetAtMs=\d+/);
  assert.deepEqual([f.launchedAs(), f.account(), f.turns().length], [[SECOND], SECOND, 1]);

  f.setAccount(THIRD);
  await facts.facts('anthropic', THIRD, () => {}, { fresh: true });
  assert.equal(await f.chat.retry(), null);
  assert.deepEqual([f.account(), f.sentTo(THIRD, 'the second question'), f.turns().length], [THIRD, 1, 2]);
});

for (const change of ['the desktop app takes the profile back', 'Cindy switches accounts'] as const) {
  test(`when ${change} while a paused account is being replaced, nothing is sent and the task keeps its account`, unix, async t => {
    const f = await talking(t);
    await paused(SECOND);
    const saved = new Promise<void>(resolve => { f.onRebuild(() => { change === 'Cindy switches accounts' ? f.switchTo('another-owner') : f.hold(true); resolve(); }); });

    const answer = f.chat.queue.enqueue('task', { clientId: 'the second question', text: 'the second question' });
    await saved;
    await Promise.resolve(answer).catch(() => undefined);
    await f.chat.idle();

    f.switchTo(OWNER);
    assert.deepEqual([f.launchedAs(), f.turns().length], [[SECOND], 1]);
    assert.equal(readAccountBinding('task:task', 'anthropic')?.accountId, SECOND);
  });
}

for (const [name, accountId] of [['an extra', SECOND], ['the main', 'default']] as const) {
  test(`signing in ${name} Claude account again keeps the old login, still usable, when it is cancelled, fails, is given up on, or the desktop app takes over`, unix, async t => {
    const f = await fixture(t);
    await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, lastConfirmedIdentity: `${account.id}@example.com` })) }));
    await writeAccountBindings(['task:task'], 'anthropic', accountId);
    const login = () => fs.readFileSync(path.join(f.directoryOf(accountId), 'fake-account.json'), 'utf8');
    const before = login();
    const signIn = () => f.config.subscriptionAccounts.change({ action: 'login', providerId: 'anthropic', accountId, loginKey: 'one' });
    for (const [stop, reason] of [
      [() => {}, 'login_failed'],
      [(pid: number) => { process.kill(pid); }, 'login_failed'],
      [() => f.config.subscriptionAccounts.change({ action: 'cancel', providerId: 'anthropic', loginKey: 'one' }), 'login_cancelled'],
      [() => { f.hold(true); f.hold(false); }, 'login_cancelled'],
    ] as const) {
      assert.equal(await f.waitingLogin(signIn, stop), reason, String(stop));
      assert.equal(login(), before);
    }

    await f.runTask('task', 'anthropic');
    assert.deepEqual(f.launchedAs(), [accountId === 'default' ? MAIN : SECOND]);
  });
}

test('a Claude account added while Cindy switches accounts is saved for neither person', unix, async t => {
  const f = await fixture(t);
  const files = () => fs.readdirSync(f.profile, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.json')).sort()
    .map(name => `${name}\n${fs.readFileSync(path.join(f.profile, name), 'utf8')}`);
  const before = files();
  f.nextLogin('work@example.com');

  const result = await f.waitingLogin(() => f.config.subscriptionAccounts.change({ action: 'create', providerId: 'anthropic', loginKey: 'one' }), () => { f.switchTo('someone-else'); });

  assert.notEqual(result, 'signed in');
  assert.deepEqual(files(), before);
});

test('an account a task is answering with cannot be removed, and once it is gone the next message goes to another account of the same connection', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'anthropic', SECOND);
  const chat = await f.chat('task', 'anthropic');
  const remove = () => f.config.subscriptionAccounts.change({ action: 'remove', providerId: 'anthropic', accountId: SECOND });
  await chat.answering('hold the reply');

  await assert.rejects(remove(), { message: 'Account is in use' });
  assert.equal(chat.queue.isTurnRunning('task'), true);
  await chat.queue.stop('task', { keepQueue: false });
  await remove();

  assert.equal(await chat.say('question'), null);
  assert.deepEqual([f.launchedAs(), f.calls('turn').length, readAccountBinding('task:task', 'anthropic')?.accountId], [[SECOND, 'main'], 2, 'default']);
});

test('a plugin question right after Host starts does not start Claude', unix, async t => {
  const f = await fixture(t);
  bindHostProviderInfo(() => ({ deviceId: () => 'self', listProviders: () => f.config.publicViewsReadOnly(), organizationQuota: () => null }));
  t.after(() => bindHostProviderInfo(() => null));
  await hostProviderInfo()!({ providerId: 'anthropic' });
  assert.deepEqual(['status', 'other'].flatMap(f.calls), []);
});

test('a Claude account whose new sign-in was never confirmed stays unknown to plugins while Claude is signed in on this computer', unix, async t => {
  const f = await fixture(t);
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'default@example.com' });
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool!.accounts.map(account => ({ ...account, reloginIdentity: 'default@example.com' })) }));
  const listProviders = () => f.config.publicViewsReadOnly();
  assert.equal((await listProviders()).find(provider => provider.id === 'anthropic')?.connected, true);
  bindHostProviderInfo(() => ({ deviceId: () => 'self', listProviders, organizationQuota: () => null }));
  t.after(() => bindHostProviderInfo(() => null));

  const answer = await hostProviderInfo()!({ providerId: 'anthropic' });

  assert.deepEqual([answer?.accessKind, answer?.billingMode, answer?.source], ['unknown', 'unknown', undefined]);
  assert.deepEqual(['status', 'other'].flatMap(f.calls), []);
});
