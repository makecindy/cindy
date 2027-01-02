import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { watch } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { HOST_TEST_SYSTEM_CODEX_AUTH_ENV } from './codex-system-login.ts';
import { createClaudeTaskLookup, createHostClaudeProxyRuntime } from './claude-proxy-runtime.ts';
import { createHostCodexRuntime } from './codex-runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostModelAccess } from './model-access.ts';
import { bindHostProviderInfo, hostProviderInfo } from './pluginProviderInfoCore.ts';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostBuiltinRemoteHosting } from './remote-agent-builtin-hosting.ts';
import { createHostAgentGraph } from './runtime.ts';
import { activeHostSubscriptionAccounts } from './subscriptionAccountsCore.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostGroupStorage } from '../assembly/provider-group-storage.ts';
import { readDefaultSubscriptionPoolView, readHostBoundSubscriptionBelowReserve, readHostBoundSubscriptionReserveHold } from '../device-link-usage-plugins.ts';
import { makerSubscriptionAccountsIpcBindings } from '../ipc-bindings/maker-subscription-accounts.ts';
import { hostOutbound } from '../outbound.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { subscriptionAccountTasks } from '../test-support/subscription-account-tasks.ts';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { getActiveCatalog, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { closeCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.ts';
import { createCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { codexAccountDisplayKey, parseCodexAccountIdentity } from '../../../desktop/src/main/maker-host/codex-auth-identity.ts';
import { bindNativeProviderAuth, isNativeProviderAuthBound, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { bindModelGroupSession, readModelGroupRoutedAccount } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { openLocalAgentRuntime } from '../../../desktop/src/main/local-agent/runtime.ts';
import { createSubscriptionProvider, detachRemovedProviders, placeSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { apiKeyMemberForConnection, legacyApiKeyPoolBindingRemoved, saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import { accountDirectory, deleteAccountBindings, readAccountBinding, readLegacyCodexProviderId, readOpenAiLegacyAccountsIfReadable, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { hostedStartOptions } from '../../../desktop/src/main/remote-agent/host/hostedStartOptions.ts';
import type { HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { readStoredAccountUsage, writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.ts';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.ts';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../desktop/src/shared/subscriptionAccounts.ts';
import { invalidateHostCodexLogin } from './codex-invalidation.js';
import { currentCodexCredentialGeneration } from '../../../desktop/src/main/maker-host/codexCredentialRead.js';

const OWNER = 'owner-host-chatgpt-accounts';
const MODEL = 'gpt-5.4';
const PREFIX = createHash('sha256').update(OWNER).digest('hex').slice(0, 12);
const SECOND = `cindy-${PREFIX}-22222222-2222-4222-8222-222222222222`;
const THIRD = `cindy-${PREFIX}-33333333-3333-4333-8333-333333333333`;
const SOMEBODY_ELSE = `cindy-${PREFIX}-44444444-4444-4444-8444-444444444444`;
const MAIN = 'main';
const THREAD = '01990000-0000-7000-8000-000000000001';
const unix = { timeout: 120_000, skip: process.platform === 'win32' ? 'Fixture uses a POSIX executable script' : false };
const encoded = (claims: object) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');

const fakeCodex = (log: string, quota: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME ?? '';
const catalog = ${JSON.stringify({ models: [{ slug: MODEL }] }, null, 2)};
const record = (kind, extra = {}) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, home, pid: process.pid, ...extra }) + '\\n');
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const args = process.argv.slice(2);
const signedIn = () => { fs.copyFileSync(path.join(process.env.HOME, 'next-login.json'), path.join(home, 'auth.json')); const own = name => fs.existsSync(path.join(home, name)) ? fs.readFileSync(path.join(home, name), 'utf8') : ''; record('other', { settings: own('config.toml'), environment: own('.env') }); process.exit(0); };
if (args[0] === 'login') fs.rmSync(path.join(home, 'auth.json'), { force: true });
if (args[0] === 'login' && fs.existsSync(path.join(process.env.HOME, 'wait-for-login'))) {
  fs.watch(process.env.HOME, () => { if (!fs.existsSync(path.join(process.env.HOME, 'wait-for-login'))) signedIn(); });
  fs.writeFileSync(path.join(process.env.HOME, 'login-started'), String(process.pid));
  setInterval(() => {}, 60_000);
} else {
if (args[0] === 'login') signedIn();
if (!args.includes('app-server')) { record('other', { args }); process.exit(0); }
record('server');
const ephemeral = args.some(arg => arg.includes('cli_auth_credentials_store="ephemeral"'));
const onDisk = () => fs.existsSync(path.join(home, 'auth.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).tokens.access_token : null;
let token = ephemeral ? null : onDisk();
const account = () => token ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).fake : {};
const now = () => ({ ...account(), ...(fs.existsSync(${JSON.stringify(quota)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(quota)}, 'utf8'))[account().id] : {}) });
const used = () => now().usedPercent;
let threads = 0;
let refreshed = () => {};
const revoked = path.join(process.env.HOME, 'revoked-token');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'refresh') return refreshed(result?.accessToken);
  if (id === undefined || !method) return;
  const threadId = params?.threadId ?? '01990000-0000-7000-8000-' + String(process.pid * 100 + (++threads)).padStart(12, '0');
  if (method === 'account/login/start') token = params.accessToken;
  if (method === 'thread/start' || method === 'thread/resume') record('launch', { token, method, resumed: params?.threadId ?? null });
  if (method === 'model/list') record('models', { token });
  if (method === 'model/list' && account().replaced) fs.copyFileSync(path.join(process.env.HOME, 'next-login.json'), path.join(home, 'auth.json'));
  if (method === 'turn/start') record('turn', { token, text: JSON.stringify(params.input) });
  if (method === 'turn/start') {
    const turn = { id: 'turn-' + process.pid + '-' + id, status: 'inProgress' };
    send({ id, result: { turn } });
    send({ method: 'turn/started', params: { threadId, turn } });
    const reply = () => {
      record('reply', { token });
      send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: { id: 'reply', type: 'agentMessage', text: 'ok' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    };
    if (now().stops) {
      const error = { message: "You've hit your usage limit. Try again later.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
      send({ method: 'error', params: { threadId, turnId: turn.id, willRetry: false, error } });
      return send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error } } });
    }
    if (!fs.existsSync(revoked) || fs.readFileSync(revoked, 'utf8') !== token) return reply();
    refreshed = renewed => {
      if (renewed && renewed !== token) { token = renewed; return reply(); }
      const error = { message: 'unexpected status 401 Unauthorized', codexErrorInfo: 'unauthorized', additionalDetails: null };
      send({ method: 'error', params: { threadId, turnId: turn.id, willRetry: false, error } });
      send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error } } });
    };
    if (ephemeral) return send({ id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'workspace-' + account().id } });
    return refreshed(onDisk());
  }
  const thread = { thread: { id: threadId }, model: '${MODEL}', modelProvider: 'openai', cwd: process.cwd() };
  if (method === 'account/rateLimits/read' && used() === 'unreadable') return send({ id, error: { code: -32000, message: 'usage is unavailable' } });
  const window = usedPercent => ({ usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 });
  send({ id, result: {
    initialize: { userAgent: 'fixture/0.156.0', codexHome: home, platformOs: process.platform },
    'account/login/start': { type: 'chatgptAuthTokens' },
    'config/read': { config: { cli_auth_credentials_store: ephemeral ? 'ephemeral' : 'file', features: { memories: false } } },
    'account/rateLimits/read': { rateLimits: { limitId: 'codex', limitName: 'codex', primary: window(used() ?? 10), secondary: null, planType: 'plus' } },
    'model/list': { data: (account().models ?? ['${MODEL}']).map(model => ({ id: model, model, displayName: model, hidden: false, isDefault: true, supportedReasoningEfforts: [] })), nextCursor: null },
    'mcpServerStatus/list': { data: [], nextCursor: null }, 'skills/list': { data: [] }, 'experimentalFeature/list': { data: [{ name: 'shell_tool', stage: 'stable', enabled: true }], nextCursor: null },
    'thread/start': thread, 'thread/resume': thread, 'thread/read': thread, 'thread/unsubscribe': { status: 'unsubscribed' },
  }[method] ?? {} });
}).on('close', () => process.exit(0));
}
`;

const fakeClaude = `#!${process.execPath}
const args = process.argv.slice(2);
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (args.includes('status')) { send({ loggedIn: false }); process.exit(0); }
if (!args.includes('stream-json')) process.exit(0);
const option = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1) ?? (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const model = option('--model');
let sessionId = option('--session-id') ?? option('--resume');
const headers = Object.fromEntries((process.env.ANTHROPIC_CUSTOM_HEADERS ?? '').split('\\n').filter(Boolean).map(line => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]));
let working = false;
const statuses = [];
const ask = (extra = {}) => fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01',
  ...(process.env.ANTHROPIC_AUTH_TOKEN ? { authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN } : {}), ...(process.env.ANTHROPIC_API_KEY ? { 'x-api-key': process.env.ANTHROPIC_API_KEY } : {}), 'x-claude-code-session-id': sessionId, ...headers, ...extra },
  body: JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hello' }], metadata: { user_id: JSON.stringify({ session_id: sessionId }) } }) });
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id,
      response: { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
  } else if (message.type === 'user') {
    const said = JSON.stringify(message);
    working = said.includes('keep working');
    if (said.includes('/clear')) sessionId = require('node:crypto').randomUUID();
    const base = { session_id: sessionId, uuid: '11111111-2222-4333-8444-555555555555' };
    send({ type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model, permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.0.0' });
    if (said.includes('/clear')) return send({ type: 'result', subtype: 'success', ...base, is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: '', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [] });
    if (said.includes('use a helper')) for (const extra of [{}, { 'x-claude-code-agent-id': 'a2ac3bc5646401686' }]) statuses.push((await ask(extra)).status);
    const reply = await ask();
    const text = await reply.text();
    const failed = !reply.ok || statuses.some(status => status !== 200);
    send({ type: 'assistant', ...base, parent_tool_use_id: null, message: { id: 'msg', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: failed ? text : 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send({ type: 'result', subtype: 'success', ...base, is_error: failed, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: failed ? text : 'ok', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
  }
}).on('close', async () => {
  if (working) require('node:fs').writeFileSync(process.env.HOME + '/late-reply', String((await ask()).status));
  process.exit(0);
});
`;

const fakePi = `#!${process.execPath}
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const args = process.argv.slice(2);
if (!args.includes('rpc')) process.exit(0);
const model = args[args.indexOf('--model') + 1];
const provider = args[args.indexOf('--provider') + 1];
const providers = JSON.parse(require('node:fs').readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json', 'utf8')).providers;
const headers = Object.fromEntries(Object.entries(providers[provider].headers).map(([name, value]) => [name, value.startsWith('$') ? process.env[value.slice(1)] : value]));
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const command = JSON.parse(line);
  if (command.type === 'extension_ui_response') return;
  const data = command.type === 'get_state' ? { sessionId: 'pi-session', sessionFile: process.env.HOME + '/pi-session.jsonl', model: { id: model, contextWindow: 200000 }, thinkingLevel: 'low' }
    : command.type === 'get_commands' ? { commands: [] } : command.type === 'get_available_models' ? { models: [] } : {};
  send({ type: 'response', id: command.id, command: command.type, success: true, data });
  if (command.type !== 'prompt') return;
  send({ type: 'agent_start' });
  const reply = await fetch(providers[provider].baseUrl + '/codex/responses', { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, stream: true, input: [{ role: 'user', content: 'hello' }] }) });
  await reply.text();
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 1, output: 1, cost: { total: 0 } }, stopReason: 'stop' } });
  send({ type: 'agent_end', messages: [] });
  send({ type: 'agent_settled' });
}).on('close', () => process.exit(0));
`;

interface FakeAccount { signedIn?: boolean; expired?: boolean; usedPercent?: number | 'unreadable'; models?: string[]; replaced?: boolean }

async function fixture(context: TestContext, accounts: Record<string, FakeAccount> = {}, pooled = true, graphPorts: object = {}) {
  const t = lifoCleanup(context) as TestContext;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-chatgpt-accounts-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const savedEnv = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]; Object.assign(process.env, savedEnv); });
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  for (const dir of [path.join(home, '.codex'), path.join(profile, 'codex-home'), project]) fs.mkdirSync(dir, { recursive: true });
  process.env.HOME = process.env.USERPROFILE = home;
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'XDT_OFFICIAL_SHARED_PROFILE']) delete process.env[key];
  process.env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV] = path.join(home, '.codex', 'auth.json');
  const requests: { url: string; authorization: string | null; account: string | null; body: string }[] = [];
  const answer = () => new Response([
    { type: 'response.created', response: { id: 'r', status: 'in_progress', output: [] } },
    { type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: 'ok' },
    { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  let respond = (_url: string, _authorization: string | null): Response => answer();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization');
    requests.push({ url: String(url), authorization, account: headers.get('chatgpt-account-id'), body: String(init?.body ?? '') });
    return respond(String(url), authorization);
  });
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose().catch(() => undefined); });
  bindNativeProviderAuth('openai', { sharedSystem: true });

  const ids = ['default', SECOND, THIRD];
  const directoryOf = (id: string) => id === 'default' ? path.join(home, '.codex') : accountDirectory('openai', id);
  const tokenOf = (id: string, account: FakeAccount = {}, serial = 1) => encoded({ exp: Math.floor(Date.now() / 1000) + (account.expired ? -60 : 86_400), serial, fake: { id, ...account } });
  const setAccount = (id: string, account: FakeAccount = {}, serial = 1) => {
    fs.mkdirSync(directoryOf(id), { recursive: true });
    const accessToken = tokenOf(id, account, serial);
    const file = path.join(directoryOf(id), 'auth.json');
    if (account.signedIn === false) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, JSON.stringify({ tokens: { access_token: accessToken, refresh_token: `refresh-${id}`, account_id: `workspace-${id}`,
      id_token: encoded({ email: `${id}@example.com`, sub: id, 'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${id}` } }) } }), { mode: 0o600 });
    return accessToken;
  };
  for (const id of ids) setAccount(id, accounts[id]);
  if (pooled) await updatePool('openai', pool => ({ ...pool, accounts: ids.map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));

  const log = path.join(root, 'codex-calls.jsonl');
  const quota = path.join(root, 'codex-quota.json');
  const codexBinary = path.join(root, 'codex');
  const claudeBinary = path.join(root, 'claude');
  fs.writeFileSync(codexBinary, fakeCodex(log, quota), { mode: 0o755 });
  fs.writeFileSync(claudeBinary, fakeClaude, { mode: 0o755 });
  const piBinary = path.join(root, 'pi');
  fs.writeFileSync(piBinary, fakePi, { mode: 0o755 });
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  let held = false;
  let holds = 0;
  const published: string[] = [];
  const remoteOpen = new Set<string>();
  const isProfileHeld = () => held;
  const config = createHostProviderConfig({
    profileDir: profile, ownerId: OWNER, credentials, openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld, profileHoldGeneration: () => holds, getClaudeBinary: () => claudeBinary, getCodexBinary: () => codexBinary, publish: channel => { published.push(channel); },
    getRemoteProviderInvocationEnabled: id => remoteOpen.has(id),
  });
  t.after(async () => { await config.close().catch(() => undefined); });
  const modelAccess = createHostModelAccess({ ownerId: OWNER, region: 'global', readKey: () => null, writeKey: () => false,
    request: async () => { throw new Error('this fixture has no gateway'); }, onKeyChanged: () => {}, publish: () => {}, isProfileHeld, profileHoldGeneration: () => 0 });
  t.after(() => modelAccess.close());
  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());
  const codexRuntime = createHostCodexRuntime({ profileDir: profile, binaryPath: () => codexBinary, config, modelAccess, mcp: mcpRuntime,
    groupStorage: createHostGroupStorage(() => null), publish: () => {}, isProfileHeld });
  t.after(() => codexRuntime.close());
  let graph: ReturnType<typeof createHostAgentGraph>;
  const claudeProxy = createHostClaudeProxyRuntime({ profileDir: profile, gateway: () => modelAccess.gateway, fastRequestPolicy: codexRuntime.fastRequestPolicy,
    isOpenAiSubscriptionProviderId: (id: string) => config.codexAccounts.isOpenAiSubscriptionProviderId(id), subscriptions: codexRuntime.subscriptions,
    resolveTaskId: createClaudeTaskLookup({ activeTasks: () => graph.maker.listActiveSessions(), hostedTask: () => null }) } as never);
  t.after(() => claudeProxy.close());
  await claudeProxy.ready();
  graph = createHostAgentGraph({ userDataDir: profile, harnessRoot, gateway: null, getManagedSkills: () => [], binaryPath: () => claudeBinary, codexBinaryPath: () => codexBinary, piBinaryPath: piBinary,
    codexRuntime, fastPolicies: codexRuntime.fastPolicies, claudeProxy, mcpRuntime, mcpProviders: [], storage: new OwnerSessionStorage({ db: () => client }), isProfileHeld, profileHoldGeneration: () => holds, providerConfig: config, ...graphPorts } as never);
  t.after(() => graph.maker.shutdown?.());
  t.after(() => graph.piPackages.close());
  t.after(closeCliProxyBridge);

  const calls = (kind: string): { kind: string; home: string; pid: number; token: string | null; resumed: string | null; text?: string }[] =>
    (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []).filter(call => call.kind === kind);
  const accountOf = (token: string | null) => {
    const { id } = token ? JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).fake : { id: 'none' };
    return id === 'default' ? MAIN : id as string;
  };
  const tasks = subscriptionAccountTasks({ client, graph, config, project, agentKind: 'codex', model: MODEL, codexHistory: codexRuntime.codexHistory, held: isProfileHeld, after: t.after,
    started(_id, threadId) {
      const folder = path.join(calls('launch').at(-1)!.home, 'sessions', '2026', '11', '18');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `rollout-2026-11-18T00-00-00-${threadId}.jsonl`),
        `${JSON.stringify({ type: 'session_meta', timestamp: '2026-11-18T00:00:00Z', payload: { id: threadId, source: 'cli', cwd: project } })}\n`);
    } });
  const editStore = (name: string, text: string) => {
    const file = ownerScopedUserDataPath(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    readOpenAiLegacyAccountsIfReadable();
  };
  const nextLogin = (account: FakeAccount, serial = 1, id = 'default') => {
    const file = path.join(directoryOf(id), 'auth.json');
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const token = setAccount(id, account, serial);
    fs.renameSync(file, path.join(home, 'next-login.json'));
    if (before) fs.writeFileSync(file, before, { mode: 0o600 });
    return token;
  };
  const revoke = (id: string) => fs.writeFileSync(path.join(home, 'revoked-token'), JSON.parse(fs.readFileSync(path.join(directoryOf(id), 'auth.json'), 'utf8')).tokens.access_token);
  const waitForLogin = () => {
    fs.rmSync(path.join(home, 'login-started'), { force: true });
    fs.writeFileSync(path.join(home, 'wait-for-login'), '');
  };
  const loginStarted = async () => {
    const pid = () => fs.existsSync(path.join(home, 'login-started')) ? Number(fs.readFileSync(path.join(home, 'login-started'), 'utf8')) : 0;
    for await (const _ of watch(home, { signal: t.signal })) if (pid()) return pid();
    throw new Error('the sign-in never started');
  };
  const personSignsIn = () => fs.rmSync(path.join(home, 'wait-for-login'));
  const savedLogins = () => [home, profile].flatMap(root => fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).map(name => path.join(root, name)))
    .filter(name => /(?:auth|account|subscription-accounts)\.json$/.test(name) || /login-[^/]*$/.test(path.dirname(name)))
    .filter(name => fs.lstatSync(name).isFile()).sort()
    .map(name => `${name}\n${fs.readFileSync(name, 'utf8')}`);
  return { config, graph, project, profile, directoryOf, setAccount, nextLogin, revoke, waitForLogin, loginStarted, personSignsIn, savedLogins, published, remoteOpen, tokenOf, calls, requests, home, editStore, ...tasks,
    accountOf, launchedAs: () => calls('launch').map(call => accountOf(call.token)),
    sentAs: () => requests.filter(request => request.url.includes('/codex/')).map(request => accountOf(request.authorization?.replace(/^Bearer /, '') ?? null)),
    answer,
    renewals: () => requests.filter(request => request.url.includes('/oauth/token')).map(request => new URLSearchParams(request.body).get('refresh_token')),
    switchTo: (ownerId: string) => configureHostOwner({ userDataDir: profile, ownerId }),
    setUsed: (id: string | readonly string[], usedPercent: FakeAccount['usedPercent'], stops = false) =>
      fs.writeFileSync(quota, JSON.stringify(Object.fromEntries([id].flat().map(each => [each, { usedPercent, stops }])))),
    respondWith: (next: typeof respond) => { respond = next; }, hold: (value: boolean) => { held = value; if (value) holds++; } };
}

test('a task on a separately added ChatGPT account starts Codex in that account\'s folder and stays bound to it', unix, async t => {
  const f = await fixture(t);
  const providerId = await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');

  await f.runTask('new-task', providerId);

  assert.deepEqual(f.launchedAs(), [SECOND]);
  assert.equal(f.calls('launch')[0]!.home, f.directoryOf(SECOND));
  assert.equal(readAccountBinding('task:new-task', 'openai')?.accountId, SECOND);
  const views = await f.config.publicViews();
  assert.equal(views.find((view: { id: string }) => view.id === providerId)?.connected, true);
});

test('a companion task on a separately added ChatGPT account waits for the service PATH and its own environment before Codex starts', unix, async t => {
  const waiting = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const resolved: string[] = [];
  const f = await fixture(t, {}, true, {
    servicePath: { then: (...args: Parameters<Promise<void>['then']>) => { waiting.resolve(); return ready.promise.then(...args); } },
    resolveSessionEnvironment: async (sessionId: string) => { resolved.push(sessionId); return { identity: 'companion-chatgpt-env', assertCurrent: () => {} }; },
  });
  await writeAccountBindings(['task:companion-chatgpt'], 'openai', SECOND);

  const running = f.runTask('companion-chatgpt', 'openai', { botRuntimeProfile: {
    botId: 'imported-bot', profileVersion: 1, skillPolicy: { mode: 'inherit', configured: [], catalog: [] },
    mcpPolicy: { mode: 'inherit', configured: [], catalog: [] }, toolsetPolicy: { mode: 'inherit', configured: [], catalog: [] },
  } });
  await waiting.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual([f.launchedAs(), resolved], [[], []]);
  ready.resolve();
  await running;

  assert.deepEqual([f.launchedAs(), resolved], [[SECOND], ['companion-chatgpt']]);
});

test('an old task keeps its own ChatGPT account while the main account is signed in and first in line', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);

  await f.runTask('old-task', 'openai');
  await f.runTask('main-task', 'openai');

  assert.deepEqual(f.launchedAs(), [SECOND, MAIN]);
  assert.deepEqual(f.calls('launch').map(call => call.home), [f.directoryOf(SECOND), path.join(f.profile, 'codex-home')]);
  assert.equal(readAccountBinding('task:old-task', 'openai')?.accountId, SECOND);
  assert.equal(readAccountBinding('task:main-task', 'openai')?.accountId, 'default');
});

test('the ChatGPT account a smart route picked is the account Codex starts with', unix, async t => {
  const f = await fixture(t);
  const pickedKey = modelGroupCandidateKey({ providerId: 'openai', model: MODEL, agentKind: 'codex', accountId: THIRD });
  assert.equal(bindModelGroupSession('routed-task', { type: 'route', id: 'smart' }, pickedKey), true);

  await f.runTask('routed-task', 'openai');

  assert.deepEqual(f.launchedAs(), [THIRD]);
  assert.equal(readAccountBinding('task:routed-task', 'openai')?.accountId, THIRD);
});

for (const [name, agentKind, model] of [['Claude Code', 'claude-code', `chatgpt/${MODEL}`], ['Pi', 'pi', MODEL]] as const) {
  for (const separate of [false, true]) {
    test(`${name} on ${separate ? 'a separately added ChatGPT account' : 'the ChatGPT subscription'} sends the task's own account to OpenAI`, unix, async t => {
      const f = await fixture(t);
      const providerId = separate ? await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa') : 'openai';
      if (!separate) await writeAccountBindings(['task:task'], 'openai', SECOND);

      await f.runTask('task', providerId, { agentKind, model });

      assert.deepEqual(f.sentAs(), [SECOND]);
      assert.equal(f.requests[0]!.account, `workspace-${SECOND}`);
      assert.equal(readAccountBinding('task:task', 'openai')?.accountId, SECOND);
    });
  }
}

for (const separate of [false, true]) {
  test(`every request of a healthy Claude task keeps ${separate ? 'its separately added ChatGPT account' : 'the subscription account it is bound to'}: first, helper, background, compact, after clearing, resumed and forked`, unix, async t => {
    const f = await fixture(t);
    const providerId = separate ? await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa') : 'openai';
    if (!separate) await writeAccountBindings(['task:task', 'task:fork'], 'openai', SECOND);
    const claude = { agentKind: 'claude-code', model: `chatgpt/${MODEL}` };
    const task = await f.runTask('task', providerId, claude);
    const say = async (text: string) => {
      const ended = new Promise<void>((resolve, reject) => {
        const stop = task.onEvent((event: { type: string; data?: unknown }) => {
          if (event.type !== 'done' && event.type !== 'error') return;
          stop();
          if (event.type === 'done') resolve(); else reject(new Error(JSON.stringify(event.data)));
        });
      });
      const before = f.sentAs().length;
      await task.send(text);
      await ended;
      return f.sentAs().slice(before);
    };

    assert.deepEqual(f.sentAs(), [SECOND]);
    assert.deepEqual(await say('use a helper'), [SECOND, SECOND, SECOND]);
    assert.deepEqual(await say('/compact'), [SECOND]);
    const beforeClearing = task.sdkSessionId;
    assert.deepEqual(await say('/clear'), []);
    assert.notEqual(task.sdkSessionId, beforeClearing);
    assert.deepEqual(await say('after clearing'), [SECOND]);

    const resumeSessionId = task.sdkSessionId as string;
    await task.close();
    await f.runTask('task', providerId, { ...claude, resumeSessionId });
    const fork = await f.runTask('fork', providerId, { ...claude, resumeSessionId, vendorOptions: { forkSession: true } });
    assert.notEqual(fork.sdkSessionId, resumeSessionId);
    assert.deepEqual(f.sentAs().slice(-2), [SECOND, SECOND]);
    assert.equal(new Set(f.sentAs()).size, 1);
  });
}

test('another application\'s Claude task on a separately added ChatGPT account sends that account to OpenAI', unix, async t => {
  const f = await fixture(t);
  const providerId = await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');
  const answered = Promise.withResolvers<void>();
  const runtime = await openLocalAgentRuntime(f.graph.maker, path.join(f.profile, 'local-agent'), {
    isolationKey: 'client', mcpName: 'client', legacyRuntime: false, cwd: f.project, access: 'full', tools: [],
    model: { id: 'model', label: 'model', provider: providerId, engine: 'claude-code', model: `chatgpt/${MODEL}`, efforts: [], images: false, isDefault: true },
  }, { url: 'http://127.0.0.1:9/', token: 'fixture', emit: event => { if ((event as { type?: string }).type === 'turn_end') answered.resolve(); } });
  t.after(() => runtime.close());

  await runtime.call('send', { parts: [{ type: 'text', text: 'hello' }] });
  await answered.promise;

  assert.deepEqual(f.sentAs(), [SECOND]);
});

test('a Claude Code request sent after its task closed is refused, not moved to the main ChatGPT account', unix, async t => {
  const f = await fixture(t);
  const providerId = await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');
  const session = await f.runTask('task', providerId, { agentKind: 'claude-code', model: `chatgpt/${MODEL}` });
  const finished = new Promise<void>(resolve => { session.onEvent((event: { type: string }) => { if (event.type === 'done') resolve(); }); });
  await session.send('keep working');
  await finished;

  const lateReply = async () => {
    const status = () => fs.existsSync(path.join(f.home, 'late-reply')) ? fs.readFileSync(path.join(f.home, 'late-reply'), 'utf8') : '';
    for await (const _ of watch(f.home, { signal: t.signal })) if (status()) return status();
    throw new Error('no request was sent after the task closed');
  };
  const refused = lateReply();
  await session.close();

  assert.deepEqual([await refused, f.sentAs()], ['403', [SECOND, SECOND]]);
});

test('an expired token is renewed from the task account\'s own login and saved there', unix, async t => {
  const f = await fixture(t, { [SECOND]: { expired: true } });
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  const renewed = f.tokenOf(SECOND, {}, 2);
  const mainLogin = fs.readFileSync(path.join(f.directoryOf('default'), 'auth.json'), 'utf8');
  f.respondWith(url => url.includes('/oauth/token') ? Response.json({ access_token: renewed, refresh_token: 'refresh-next' }) : f.answer());

  await f.runTask('task', 'openai', { agentKind: 'pi' });

  assert.deepEqual(f.renewals(), [`refresh-${SECOND}`]);
  assert.deepEqual(f.requests.filter(request => request.url.includes('/codex/')).map(request => request.authorization), [`Bearer ${renewed}`]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directoryOf(SECOND), 'auth.json'), 'utf8')).tokens.refresh_token, 'refresh-next');
  assert.equal(fs.readFileSync(path.join(f.directoryOf('default'), 'auth.json'), 'utf8'), mainLogin);
});

for (const released of [false, true]) {
  test(`a renewal answered ${released ? 'once the desktop app has closed again' : 'while the desktop app is open'} is saved, but the task that asked for it cannot use it`, unix, async t => {
    const f = await fixture(t);
    await writeAccountBindings(['task:task'], 'openai', SECOND);
    const lease = (await f.config.subscriptionAccounts.acquire('openai', MODEL, ['task:task']))!;
    t.after(() => lease.release());
    assert.equal(lease.accountId, SECOND);
    f.respondWith(() => {
      f.hold(true);
      if (released) f.hold(false);
      return Response.json({ access_token: f.tokenOf(SECOND, {}, 2), refresh_token: 'refresh-next' });
    });

    await assert.rejects(lease.account!.readCodexTokens!(true), /Subscription account owner changed/);

    assert.deepEqual(f.renewals(), [`refresh-${SECOND}`]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.directoryOf(SECOND), 'auth.json'), 'utf8')).tokens.refresh_token, 'refresh-next');
  });
}

test('a login that can no longer be renewed never falls back to another account', unix, async t => {
  const f = await fixture(t, { [SECOND]: { expired: true } });
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  f.respondWith(url => url.includes('/oauth/token') ? new Response('{"error":"invalid_grant"}', { status: 400 }) : new Response('{}', { status: 401 }));

  await f.runTask('task', 'openai', { agentKind: 'pi' }).catch(() => undefined);

  assert.ok(f.renewals().every(token => token === `refresh-${SECOND}`));
  assert.ok(f.sentAs().every(account => account === SECOND), JSON.stringify(f.sentAs()));
});

test('a conversation kept on a signed-out ChatGPT account is refused, while a task without one starts on another account', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false } });
  await writeAccountBindings(['task:task', 'task:new-start'], 'openai', SECOND);

  await assert.rejects(f.runTask('task', 'openai', { resumeSessionId: THREAD }), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
  assert.deepEqual(f.launchedAs(), []);
  assert.equal(readAccountBinding('task:task', 'openai')?.accountId, SECOND);

  await f.runTask('new-start', 'openai');
  assert.deepEqual(f.launchedAs(), [MAIN]);
  assert.equal(readAccountBinding('task:new-start', 'openai')?.accountId, 'default');
});

test('a conversation on a ChatGPT account out of quota stays there, leaving extra credits to OpenAI, while a task without one starts on another account', unix, async t => {
  const f = await fixture(t, { [SECOND]: { usedPercent: 100 } });
  await writeAccountBindings(['task:task', 'task:new-start'], 'openai', SECOND);

  await f.runTask('task', 'openai', { resumeSessionId: THREAD });
  await f.runTask('new-start', 'openai');

  assert.deepEqual(f.launchedAs(), [SECOND, MAIN]);
});

test('a conversation kept on a removed ChatGPT account is refused, while a task without one starts on another account', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task', 'task:new-start'], 'openai', SECOND);
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== SECOND) }));

  await assert.rejects(f.runTask('task', 'openai', { resumeSessionId: THREAD }));
  assert.deepEqual(f.launchedAs(), []);

  await f.runTask('new-start', 'openai');
  assert.deepEqual(f.launchedAs(), [MAIN]);
});

test('a ChatGPT task on a separate connection that no longer exists is refused, not moved to the main account', unix, async t => {
  const f = await fixture(t);

  for (const extra of [{}, { agentKind: 'claude-code', model: `chatgpt/${MODEL}` }, { agentKind: 'pi' }])
    await assert.rejects(f.runTask('task', 'openai-sub-aaaaaaaa', extra));

  assert.deepEqual([f.launchedAs(), f.sentAs()], [[], []]);
});

test('an old task that names no provider still runs on its own ChatGPT account', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);

  await f.runTask('old-task', null);

  assert.deepEqual(f.launchedAs(), [SECOND]);
  assert.equal(readAccountBinding('task:old-task', 'openai')?.accountId, SECOND);
});

for (const [name, accounts, start, reason] of [
  ['its account is signed out', { [SECOND]: { signedIn: false } }, { resumeSessionId: THREAD }, /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/],
  ['the main account is signed out', { default: { signedIn: false } }, {}, /codex not authenticated/],
] as const) {
  test(`an old task that names no provider never starts on the main ChatGPT account when ${name}`, unix, async t => {
    const f = await fixture(t, accounts);
    await writeAccountBindings(['task:old-task'], 'openai', SECOND);

    await assert.rejects(f.runTask('old-task', null, start), reason);

    assert.deepEqual(f.launchedAs(), []);
    assert.equal(readAccountBinding('task:old-task', 'openai')?.accountId, SECOND);
  });
}

test('nothing starts on a ChatGPT account while the desktop app holds the profile', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  f.hold(true);

  await assert.rejects(f.runTask('task', 'openai'));

  assert.deepEqual(f.launchedAs(), []);
});

for (const [change, providerId, account] of [
  ['moved to another account', 'openai', THIRD], ['given another smart-route pick', 'openai', THIRD], ['put on a new connection', 'openai-sub-aaaaaaaa', SECOND],
] as const) {
  test(`a task ${change} in the desktop app uses that account once the desktop app hands the profile back`, unix, async t => {
    const f = await fixture(t);
    const picked = (accountId: string) => modelGroupCandidateKey({ providerId: 'openai', model: MODEL, agentKind: 'codex', accountId });
    const chooseInDesktop = (name: string, edit: (file: any) => object) => {
      const file = ownerScopedUserDataPath(name);
      fs.writeFileSync(file, JSON.stringify(edit(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {})));
    };
    if (change === 'moved to another account') await writeAccountBindings(['task:task'], 'openai', SECOND);
    assert.equal(bindModelGroupSession(change === 'given another smart-route pick' ? 'task' : 'other', { type: 'route', id: 'smart' }, picked(SECOND)), true);
    await readModelGroupRoutedAccount('task', 'openai');
    f.hold(true);
    await f.config.publicViews();
    if (change === 'moved to another account') chooseInDesktop('subscription-accounts.json', file => ({ ...file,
      bindings: { 'openai:task:task': { providerId: 'openai', accountId: THIRD } } }));
    else if (change === 'given another smart-route pick') chooseInDesktop('model-group-session-bindings.json', file => ({
      bindings: { task: { ...file.bindings.task, pickedKey: picked(THIRD) } } }));
    else chooseInDesktop('subscription-account-placement.json', file => ({ ...file, accounts: { [`openai:${SECOND}`]: providerId },
      providers: { [providerId]: { kind: 'openai', name: 'Work', account: SECOND } } }));
    f.hold(false);

    await f.runTask('task', providerId);

    assert.deepEqual(f.launchedAs(), [account]);
    assert.equal(readAccountBinding('task:task', 'openai')?.accountId, account);
  });
}

for (const next of ['message', 'task'] as const) {
  test(`an account linked to another Codex login keeps history in Cindy's folder and stops before the next ${next} once that login changes`, unix, async t => {
    const f = await fixture(t);
    const linked = path.join(f.home, 'other-codex');
    fs.cpSync(f.directoryOf(SECOND), linked, { recursive: true });
    const identity = `${SECOND}@example.com`;
    await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id !== SECOND ? account
      : { ...account, linkedLogin: { directory: linked, identity, accountKey: codexAccountDisplayKey(identity, `workspace-${SECOND}`)! } }) }));
    await writeAccountBindings(['task:first', 'task:second'], 'openai', SECOND);

    const running = await f.runTask('first', 'openai');
    fs.cpSync(path.join(f.directoryOf(THIRD), 'auth.json'), path.join(linked, 'auth.json'));

    if (next === 'message') await assert.rejects(running.send('next'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
    else await assert.rejects(f.runTask('second', 'openai', { resumeSessionId: THREAD }), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);

    assert.deepEqual(f.launchedAs(), [SECOND]);
    assert.ok(f.calls('launch')[0]!.home.startsWith(`${f.profile}${path.sep}`), f.calls('launch')[0]!.home);
  });
}

test('a running ChatGPT task cannot change to a model its account does not offer', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  const session = await f.runTask('task', 'openai');

  await assert.rejects(session.setModel('gpt-5.4-mini'), /does not offer this model/);

  assert.deepEqual(f.launchedAs(), [SECOND]);
});

test('signing in to the main ChatGPT account again counts at once, without the previous login\'s quota', unix, async t => {
  const f = await fixture(t, { default: { signedIn: false }, [SECOND]: { signedIn: false }, [THIRD]: { signedIn: false } });
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  await updatePool('openai', pool => ({ ...pool, legacyCodexDefault: true }));
  await assert.rejects(f.runTask('before', 'openai'));
  for (const [serial, usedPercent, status] of [[1, 100, 'limited'], [2, 5, 'ready']] as const) {
    f.nextLogin({ usedPercent }, serial);
    assert.equal((await f.graph.maker.triggerAgentLogin('codex')).authenticated, true);
    assert.equal((await readDefaultSubscriptionPoolView('openai')).accounts[0]?.status, status);
    assert.ok(f.published.splice(0).includes(SUBSCRIPTION_ACCOUNTS_CHANGED), 'open windows are told');
  }

  await f.runTask('after', 'openai');
  assert.deepEqual(f.launchedAs(), [MAIN]);
});

test('signing in to an older separate ChatGPT connection counts at once', unix, async t => {
  const f = await fixture(t);
  const id = 'openai-12345678';
  await createCustomProvider({ id, name: 'Older', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: MODEL, name: MODEL }] } } } as never);
  await f.config.list();
  await updatePool('openai', pool => ({ ...pool, legacyCodexAccounts: { [id]: SECOND } }));
  const status = async () => (await readDefaultSubscriptionPoolView('openai')).accounts.find(account => account.id === SECOND)?.status;
  assert.equal(await status(), 'signed-out');
  f.nextLogin({});
  f.published.length = 0;

  assert.equal((await f.config.codexAccounts.loginCodexAccount(id, () => true)).ok, true);

  assert.equal(await status(), 'ready');
  assert.ok(f.published.includes(SUBSCRIPTION_ACCOUNTS_CHANGED), 'open windows are told');
});

test('a new task skips paused, signed-out and exhausted ChatGPT accounts', unix, async t => {
  const f = await fixture(t, { default: { usedPercent: 100 } });
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id === SECOND })) }));

  await f.runTask('task', 'openai');

  assert.deepEqual(f.launchedAs(), [THIRD]);
});

test('a new task goes to an account that offers its model', unix, async t => {
  const f = await fixture(t, { default: { models: ['gpt-5.4-mini'] } });

  await f.runTask('task', 'openai');

  assert.deepEqual(f.launchedAs(), [SECOND]);
});

test('refreshing ChatGPT models lists what every account offers, and an account that cannot answer keeps its last models', unix, async t => {
  const f = await fixture(t, { default: { models: ['gpt-main', 'gpt-both'] }, [SECOND]: { models: ['gpt-both', 'gpt-second'] }, [THIRD]: { models: ['gpt-apart'] } });
  t.after(() => setDiscoveredCodexModels([]));
  await createSubscriptionProvider('openai', THIRD, 'Work', () => 'aaaaaaaa');
  const refresh = () => f.graph.maker.refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer' });
  const listed = () => getActiveCatalog().providers.find(provider => provider.id === 'openai')!.models.codex!.map(model => model.id);

  assert.equal(await refresh(), true);
  assert.deepEqual(listed(), ['gpt-main', 'gpt-both', 'gpt-second']);

  f.setAccount('default', { models: ['gpt-newer'] }, 2);
  f.setAccount(SECOND, { models: [] }, 2);
  await refresh();
  assert.deepEqual(listed(), ['gpt-newer', 'gpt-both', 'gpt-second']);
});

test('an account someone else signs in to while its models are being read no longer lists the earlier login\'s models', unix, async t => {
  const f = await fixture(t, { default: { models: ['gpt-main'] }, [SECOND]: { models: ['gpt-second'] } });
  t.after(() => setDiscoveredCodexModels([]));
  const refresh = () => f.graph.maker.refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer' });
  const listed = () => getActiveCatalog().providers.find(provider => provider.id === 'openai')!.models.codex!.map(model => model.id);
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== THIRD) }));
  assert.equal(await refresh(), true);
  assert.deepEqual(listed(), ['gpt-main', 'gpt-second']);

  f.setAccount(SECOND, { models: ['gpt-second'], replaced: true }, 2);
  f.nextLogin({}, 1, THIRD);
  assert.equal(await refresh(), false);
  assert.deepEqual(listed(), ['gpt-main']);
});

test('a ChatGPT pool with an API key member is refused by name instead of quietly using a subscription account', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);
  await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key' }], () => {});

  await assert.rejects(f.runTask('new-task', 'openai'), /API key members/);
  await assert.rejects(f.runTask('old-task', 'openai'), /API key members/);

  assert.deepEqual(f.launchedAs(), []);
});

test('with the record of separate ChatGPT accounts unreadable, new tasks are refused and old ones keep their account', unix, async t => {
  const f = await fixture(t);
  await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');
  await writeAccountBindings(['task:old-task'], 'openai', THIRD);
  f.editStore('subscription-account-placement.json', '{"providers":');

  await assert.rejects(f.runTask('new-task', 'openai'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
  await f.runTask('old-task', 'openai');

  assert.deepEqual(f.launchedAs(), [THIRD]);
});

test('a ChatGPT task is refused when the account file cannot be read', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  f.editStore('subscription-accounts.json', '{"pools":');

  await assert.rejects(f.runTask('task', 'openai'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

  assert.deepEqual(f.launchedAs(), []);
});

test('reopening a Codex task resumes it on the account it ran on, even with another account first in line', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  const sdkSessionId = await f.startedTask('task', 'openai');

  await f.sendNext('task');

  assert.deepEqual(f.launchedAs(), [SECOND, SECOND]);
  assert.deepEqual(f.calls('launch').map(call => call.resumed), [null, sdkSessionId]);
});

test('an extra ChatGPT account works, and shows as connected, while the main account is signed out', unix, async t => {
  const f = await fixture(t, { default: { signedIn: false } });
  await writeAccountBindings(['task:task'], 'openai', SECOND);

  await f.runTask('task', 'openai');

  assert.deepEqual(f.launchedAs(), [SECOND]);
  const views = await f.config.publicViews();
  assert.equal(views.find((view: { id: string }) => view.id === 'openai')?.connected, true);
});

test('once the desktop app signs Cindy out of the main ChatGPT account, nothing runs or moves there and the extra account keeps working', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:main-task'], 'openai', 'default');
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  const thread = await f.startedTask('task', 'openai');
  f.hold(true);
  unbindNativeProviderAuth('openai');
  f.hold(false);

  await f.routeTo('task', { providerId: 'openai', accountId: 'default' }, true);
  assert.equal((await f.taskRow('task')).sdkSessionId, thread);
  assert.equal(readAccountBinding('task:task', 'openai')?.accountId, SECOND);
  await assert.rejects(f.runTask('main-task', 'openai', { resumeSessionId: THREAD }), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
  await f.runTask('new-task', 'openai');
  await f.sendNext('task');

  assert.deepEqual(f.launchedAs(), [SECOND, SECOND, SECOND]);
});

for (const [name, id, onItsKey] of [
  ['an account', 'account-task', false], ['an API key', 'key-task', true], ['an API key recorded by an older version', 'legacy-task', true],
] as const) {
  test(`deleting a connection that ${name} was merged into never moves the old task to the main account, but it can be given another one`, unix, async t => {
    const f = await fixture(t);
    const work = await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');
    await placeSubscriptionAccount('openai', SECOND, 'merged');
    await saveApiKeyPoolMembers('merged', [{ connectionId: 'merged' }, { connectionId: 'other-key' }], () => {}, undefined,
      { 'legacy-task': { source: 'openai', connectionId: 'merged' } });
    await writeAccountBindings(['task:account-task'], 'openai', SECOND, 'merged');
    await writeAccountBindings(['task:key-task'], 'openai', apiKeyMemberForConnection('merged')!.id, 'merged');

    await detachRemovedProviders(providerId => providerId === 'merged', () => {});

    if (onItsKey) {
      for (const extra of [{}, { resumeSessionId: THREAD }])
        await assert.rejects(f.runTask(id, 'openai', extra), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
      await writeAccountBindings([`task:${id}`], 'openai', THIRD);
      await f.runTask(id, 'openai');
    } else await f.runTask(id, work);
    assert.deepEqual([f.launchedAs(), f.sentAs()], [[onItsKey ? THIRD : SECOND], []]);
  });
}

for (const choice of ['another connection', 'an account of the same connection'] as const) {
  test(`a conversation whose API key was deleted sends nothing until its user picks ${choice}`, unix, async t => {
    const f = await fixture(t);
    const work = await createSubscriptionProvider('openai', THIRD, 'Work', () => 'aaaaaaaa');
    await f.startedTask('task', 'openai');
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'my-key' }], () => {});
    await writeAccountBindings(['task:task'], 'openai', apiKeyMemberForConnection('my-key')!.id, 'openai');
    await detachRemovedProviders(providerId => providerId === 'my-key', () => {});

    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(f.sendNext('task'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    assert.deepEqual([f.launchedAs(), (await f.taskRow('task')).providerId], [[MAIN], 'openai']);

    if (choice === 'another connection') await f.chooseConnection('task', work);
    else await f.routeTo('task', { providerId: 'openai', accountId: SECOND }, true);
    await f.sendNext('task');
    assert.deepEqual(f.launchedAs(), [MAIN, choice === 'another connection' ? THIRD : SECOND]);
  });
}

for (const [place, signedIn, runsOn] of [
  ['a separate connection that is still there', true, MAIN], ['its own connection', true, MAIN],
  ['the main connection', true, MAIN], ['the main connection', false, THIRD], ['the main connection, by an older version', true, MAIN],
] as const) {
  test(`a conversation whose API key was deleted from ${place} goes on once its user picks the main connection, ${signedIn ? 'on' : 'or on another account without'} the main account`, unix, async t => {
    const f = await fixture(t);
    t.after(() => setDiscoveredCodexModels([]));
    assert.equal(await f.graph.maker.refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer' }), true);
    const thread = await f.startedTask('task', 'openai');
    const keys = ['task:task', `native:${thread}`];
    const from = place === 'its own connection' ? 'my-key'
      : place === 'a separate connection that is still there' ? await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa') : 'openai';
    const older = place.endsWith('older version');
    await saveApiKeyPoolMembers(from, [{ connectionId: 'my-key' }], () => {}, undefined, older ? { task: { source: 'openai', connectionId: 'my-key' } } : undefined);
    if (older) await deleteAccountBindings(keys, 'openai');
    else await writeAccountBindings(keys, 'openai', apiKeyMemberForConnection('my-key')!.id, from);
    await f.chooseConnection('task', from);
    await detachRemovedProviders(providerId => providerId === 'my-key', () => {});
    if (from !== 'my-key') await assert.rejects(f.sendNext('task'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    if (!signedIn) await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== THIRD })) }));

    await f.pickConnection('task', 'openai');
    await f.sendNext('task');

    assert.deepEqual(f.launchedAs(), [MAIN, runsOn]);
    assert.deepEqual([readAccountBinding('task:task', 'openai')?.accountId, f.calls('turn').length], [runsOn === MAIN ? 'default' : runsOn, 2]);
  });
}

for (const [name, picked, runsOn] of [
  ['goes on in its separate connection when its user picks that one again', 'work', SECOND],
  ['stays on the main connection its user picks, even after the main account moved to another connection', 'openai', THIRD],
] as const) {
  test(`a conversation whose API key was deleted ${name}`, unix, async t => {
    const f = await fixture(t);
    t.after(() => setDiscoveredCodexModels([]));
    assert.equal(await f.graph.maker.refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer' }), true);
    const chat = await f.chat('task', 'openai');
    assert.equal(await chat.say('first'), null);
    const work = await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');
    const chosen = picked === 'work' ? work : 'openai';
    if (picked === 'openai') await placeSubscriptionAccount('openai', 'default', work);
    await saveApiKeyPoolMembers(chosen, [{ connectionId: 'my-key' }], () => {});
    await writeAccountBindings(['task:task', `native:${(await f.taskRow('task')).sdkSessionId}`], 'openai', apiKeyMemberForConnection('my-key')!.id, chosen);
    await f.chooseConnection('task', chosen);
    setSessionProvider('task', chosen);
    await detachRemovedProviders(providerId => providerId === 'my-key', () => {});
    assert.match(await chat.say('question') ?? '', /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

    await f.pickConnection('task', chosen);
    setSessionProvider('task', chosen);
    assert.equal(await chat.retry(), null);

    assert.deepEqual([f.launchedAs(), f.calls('launch').map(call => call.resumed)], [[MAIN, runsOn], [null, null]]);
    assert.deepEqual([f.calls('reply').length, await chat.said()], [2, ['first', 'question']]);
    assert.equal(readAccountBinding('task:task', 'openai')?.accountId, runsOn);
  });
}

for (const older of [false, true]) {
  test(`a conversation whose API key${older ? ', recorded by an older version,' : ''} was deleted goes on with another API key connection its user picks`, unix, async t => {
    const f = await fixture(t);
    const thread = await f.startedTask('task', 'openai');
    await createCustomProvider({ id: 'other-key', name: 'Other', auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://fixture.invalid/v1', models: [{ id: MODEL, name: MODEL }] } } } as never);
    f.config.mutationSecrets.writeKey('other-key', 'codex', 'fake-test-key-other');
    await f.config.list();
    const keys = ['task:task', `native:${thread}`];
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'my-key' }], () => {}, undefined, older ? { task: { source: 'openai', connectionId: 'my-key' } } : undefined);
    if (older) await deleteAccountBindings(keys, 'openai');
    else await writeAccountBindings(keys, 'openai', apiKeyMemberForConnection('my-key')!.id);
    await saveApiKeyPoolMembers('other-key', [{ connectionId: 'other-key' }], () => {});
    await detachRemovedProviders(providerId => providerId === 'my-key', () => {});

    await f.pickConnection('task', 'other-key');
    await f.sendNext('task');

    assert.deepEqual([f.calls('turn').length, f.launchedAs()], [2, [MAIN, 'none']]);
    assert.notEqual(readAccountBinding('task:task', 'openai')?.accountId, 'default');
    assert.equal(legacyApiKeyPoolBindingRemoved('task'), false);
  });
}

test('a message sent after its API key was deleted stays unanswered, and is answered once its user picks another account', unix, async t => {
  const f = await fixture(t);
  const chat = await f.chat('task', 'openai');
  assert.equal(await chat.say('first'), null);
  await saveApiKeyPoolMembers('openai', [{ connectionId: 'my-key' }], () => {});
  await writeAccountBindings(['task:task'], 'openai', apiKeyMemberForConnection('my-key')!.id, 'openai');
  await detachRemovedProviders(providerId => providerId === 'my-key', () => {});

  assert.match(await chat.say('question') ?? '', /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
  assert.deepEqual([f.launchedAs(), f.calls('reply').length], [[MAIN], 1]);

  await f.routeTo('task', { providerId: 'openai', accountId: SECOND }, true);
  assert.equal(await chat.retry(), null);
  assert.deepEqual([f.launchedAs(), f.calls('reply').length], [[MAIN, SECOND], 2]);
  assert.deepEqual(await chat.said(), ['first', 'question']);
});

for (const [name, from, to] of [['to a separately added ChatGPT account', MAIN, SECOND], ['back to the main ChatGPT account', SECOND, MAIN]] as const) {
  test(`switching a Codex task in progress ${name} starts a new thread on the chosen account`, unix, async t => {
    const f = await fixture(t);
    const work = await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa');
    const connection = (account: string) => account === MAIN ? 'openai' : work;
    await f.startedTask('task', connection(from));

    await f.chooseConnection('task', connection(to));
    await f.sendNext('task');

    assert.deepEqual(f.launchedAs(), [from, to]);
    assert.deepEqual(f.calls('launch').map(call => call.resumed), [null, null]);
    assert.equal(readAccountBinding('task:task', 'openai')?.accountId, to === MAIN ? 'default' : to);
  });
}

for (const separate of [false, true]) {
  test(`a smart route that moves a Codex task to ${separate ? 'another connection' : 'another account'} mid-task starts the next turn there`, unix, async t => {
    const f = await fixture(t);
    const providerId = separate ? await createSubscriptionProvider('openai', SECOND, 'Work', () => 'aaaaaaaa') : 'openai';
    await f.startedTask('task', 'openai');

    await f.routeTo('task', { providerId, accountId: SECOND }, !separate);
    await f.sendNext('task');

    assert.deepEqual(f.launchedAs(), [MAIN, SECOND]);
    assert.equal(readAccountBinding('task:task', 'openai')?.accountId, SECOND);
  });
}

test('the account list shows each ChatGPT account\'s real sign-in and quota', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false }, [THIRD]: { usedPercent: 100 } });

  const view = await readDefaultSubscriptionPoolView('openai');

  assert.deepEqual(view.accounts.map(account => [account.id, account.status]),
    [['default', 'ready'], [SECOND, 'signed-out'], [THIRD, 'limited']]);
  assert.equal(f.calls('launch').length, 0);
});

const BELOW_RESERVE = /MODEL_SELECTION_UNAVAILABLE.*belowReserve/;
const QUOTA_UNREADABLE = /MODEL_SELECTION_UNAVAILABLE.*quotaUnreadable/;
const RESERVE = 10;
const visitors = ['another computer of yours', 'a share guest'] as const;
const accountsInUse = [
  ['the only ChatGPT login', 'default', false, false],
  ['the main ChatGPT account', 'default', true, false],
  ['an extra ChatGPT account', SECOND, true, false],
  ['a separately added ChatGPT account', SECOND, true, true],
] as const;

const othersOfConnection = ([, account, pooled, separate]: typeof accountsInUse[number]) =>
  pooled && !separate ? ['default', SECOND, THIRD].filter(id => id !== account) : [];

async function hostedFixture(t: TestContext, visitor: typeof visitors[number], used: typeof accountsInUse[number], usedPercent: FakeAccount['usedPercent']) {
  const [, account, pooled, separate] = used;
  const f = await fixture(t, Object.fromEntries([account, ...othersOfConnection(used)].map(id => [id, { usedPercent }])), pooled);
  const providerId = separate ? await createSubscriptionProvider('openai', account, 'Work', () => 'aaaaaaaa') : 'openai';
  if (pooled && !separate) await writeAccountBindings(['task:hosted'], 'openai', account);
  const guest = visitor === 'a share guest';
  if (guest) f.editStore('remote-model-access.json', JSON.stringify({ providers: { [providerId]: { members: {}, shareReservePercent: RESERVE } } }));
  const hosting = createHostBuiltinRemoteHosting({
    getMaker: () => f.graph.maker, readProviders: async () => [], isRemoteProviderInvocationAllowed: () => true, piAgentHome: () => f.home,
    modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null, ...(guest ? { shareReservePercent: RESERVE } : {}) }) }),
    readInheritedReserve: () => 0, readBoundSubscriptionBelowReserve: readHostBoundSubscriptionReserveHold, readBoundPluginEngineBelowReserve: async () => undefined,
  });
  const input = {
    kind: 'codex', hostSessionId: 'hosted', shadowDir: f.project, mirrorRoot: f.project, mcpServers: [],
    ...(guest ? { guest, guestHome: path.join(f.project, 'guest-home'), guestProvider: { providerId, modelIds: [MODEL] } } : {}),
    options: { model: MODEL, providerId, ...(guest ? {} : { subscriptionReservePercent: RESERVE }) },
    workspace: { workingDir: '/elsewhere/project', platform: 'darwin', extraDirs: [], writableDirs: [] },
    tunnel: { url: 'http://127.0.0.1:9/tunnel', token: 'tunnel-token' },
  } as unknown as HostedStartInput;
  const start = () => guest ? f.graph.maker.startHostedAgentSession('codex', hostedStartOptions(input)) : hosting.startHosted(input);
  const beforeSend = () => hosting.checkHostedReserve!({ controller: 'other', trust: guest ? 'guest' : 'owner', kind: 'codex', providerId, hostSessionId: 'hosted', model: MODEL,
    ...(guest ? {} : { controllerReservePercent: RESERVE }) });
  const finishTurn = async (session: Awaited<ReturnType<typeof start>>) => {
    const finished = (async () => { for await (const event of session.events()) if (event.type === 'done') return; })();
    await session.send({ type: 'user', content: 'hello' });
    await finished;
  };
  const passTime = (ms: number) => { const now = Date.now; t.mock.method(Date, 'now', () => now() + ms); };
  return { ...f, providerId, start, beforeSend, finishTurn, passTime };
}

for (const visitor of visitors) {
  for (const used of accountsInUse) {
    const [name, account, pooled] = used;
    const label = account === 'default' ? MAIN : account;
    const others = othersOfConnection(used);
    test(`${visitor} cannot start on ${name} below the reserve${others.length ? ' while every other account of the connection is below it too' : ', and no other account is used instead'}`, unix, async t => {
      const f = await hostedFixture(t, visitor, used, 50);
      for (const id of [account, ...others]) await activeHostSubscriptionAccounts()!.read('openai', id);
      f.setUsed([account, ...others], 95);
      f.passTime(60_000);

      await assert.rejects(f.start(), BELOW_RESERVE);

      assert.deepEqual(f.launchedAs(), []);
      if (pooled && others.length) assert.equal(readAccountBinding('task:hosted', 'openai')?.accountId, account);
    });

    if (others.length) test(`${visitor} starts on the one account of the connection above the reserve when ${name} is below it`, unix, async t => {
      const f = await hostedFixture(t, visitor, used, 50);
      const open = others.at(-1)!;
      f.setUsed([account, ...others].filter(id => id !== open), 95);

      const session = await f.start();
      t.after(() => session.close());
      await f.finishTurn(session);

      assert.deepEqual([f.launchedAs(), f.calls('turn').length], [[open], 1]);
      assert.equal(readAccountBinding('task:hosted', 'openai')?.accountId, open);
    });

    test(`${visitor} is stopped on ${name} once a running task takes it below the reserve`, unix, async t => {
      const f = await hostedFixture(t, visitor, used, 50);
      const session = await f.start();
      t.after(() => session.close());
      assert.equal(await f.beforeSend(), 'ok');
      await f.finishTurn(session);
      f.setUsed(account, 95);
      f.passTime(60_000);

      assert.equal(await f.beforeSend(), 'below-reserve');
      if (!pooled) await assert.rejects(session.send({ type: 'user', content: 'hello' }), BELOW_RESERVE);

      assert.deepEqual(f.launchedAs(), [label]);
      assert.equal(f.calls('turn').length, 1);
      if (pooled) assert.equal(readAccountBinding('task:hosted', 'openai')?.accountId, account);
    });
  }
}

for (const used of accountsInUse) {
  const [name, account, pooled, separate] = used;
  const label = account === 'default' ? MAIN : account;
  test(`your own tasks on this computer keep using ${name} below the reserve kept from others`, unix, async t => {
    const f = await fixture(t, { [account]: { usedPercent: 95 } }, pooled);
    const providerId = separate ? await createSubscriptionProvider('openai', account, 'Work', () => 'aaaaaaaa') : 'openai';
    if (pooled && !separate) await writeAccountBindings(['task:task'], 'openai', account);
    f.editStore('remote-model-access.json', JSON.stringify({ providers: { [providerId]: { members: {}, shareReservePercent: RESERVE } } }));

    await f.runTask('task', providerId);

    assert.deepEqual(f.launchedAs(), [label]);
  });

  test(`another computer cannot use ${name} while its quota cannot be read, until a saved reading shows it above the reserve`, unix, async t => {
    const f = await hostedFixture(t, 'another computer of yours', used, 'unreadable');
    const save = (usedPercent: number) => writeStoredAccountUsage('openai', account, {
      primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: null,
      accountFingerprint: codexAccountDisplayKey(`${account}@example.com`, `workspace-${account}`), updatedAt: Date.now() } as never);

    await assert.rejects(f.start(), QUOTA_UNREADABLE);
    if (!separate) assert.equal(await f.beforeSend(), 'quota-unreadable');
    assert.deepEqual(f.launchedAs(), []);

    await save(50);
    const session = await f.start();
    t.after(() => session.close());
    assert.equal(await f.beforeSend(), 'ok');
    assert.deepEqual(f.launchedAs(), [label]);
    await save(95);
    assert.equal(await f.beforeSend(), 'below-reserve');
  });
}

const OLDER = 'openai-12345678';
const OTHER_MODEL = 'gpt-5.4-mini';
const allowOnly = (model: string) => JSON.stringify({ providers: { [OLDER]: { members: {}, models: [model] } } });

async function olderConnection(t: TestContext, usedPercent = 0) {
  const f = await fixture(t);
  await createCustomProvider({ id: OLDER, name: 'Older', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: MODEL, name: MODEL }] } } } as never);
  await f.config.list();
  await updatePool('openai', pool => ({ ...pool, legacyCodexAccounts: { [OLDER]: SECOND } }));
  f.nextLogin({ usedPercent });
  assert.equal((await f.config.codexAccounts.loginCodexAccount(OLDER, () => true)).ok, true);
  const input = {
    kind: 'codex', hostSessionId: 'hosted', shadowDir: f.project, mirrorRoot: f.project, mcpServers: [],
    options: { model: MODEL, providerId: OLDER, subscriptionReservePercent: RESERVE },
    workspace: { workingDir: '/elsewhere/project', platform: 'darwin', extraDirs: [], writableDirs: [] },
    tunnel: { url: 'http://127.0.0.1:9/tunnel', token: 'tunnel-token' },
  } as unknown as HostedStartInput;
  const start = () => f.graph.maker.startHostedAgentSession('codex', hostedStartOptions(input));
  const belowReserve = () => readHostBoundSubscriptionBelowReserve(OLDER, 'hosted', MODEL, RESERVE);
  return { ...f, start, belowReserve };
}

test('another computer can use an older separate ChatGPT connection that is open to it', unix, async t => {
  const f = await olderConnection(t);
  f.remoteOpen.add(OLDER);
  f.editStore('remote-model-access.json', allowOnly(MODEL));

  const session = await f.start();
  t.after(() => session.close());

  assert.equal(f.launchedAs().length, 1);
  assert.equal(readAccountBinding('task:hosted', 'openai')?.accountId, SECOND);
  assert.equal(await f.belowReserve(), false);
});

test('another computer cannot start on an older separate ChatGPT connection below the reserve, and no other account is used instead', unix, async t => {
  const f = await olderConnection(t, 95);
  f.remoteOpen.add(OLDER);
  f.editStore('remote-model-access.json', allowOnly(MODEL));

  await assert.rejects(f.start(), BELOW_RESERVE);

  assert.equal(await f.belowReserve(), true);
  assert.deepEqual(f.launchedAs(), []);
});

for (const [name, open, model] of [['is not open to it', false, MODEL], ['does not offer it the model', true, OTHER_MODEL]] as const) {
  test(`another computer cannot use an older separate ChatGPT connection that ${name}, and no other account is used instead`, unix, async t => {
    const f = await olderConnection(t);
    if (open) f.remoteOpen.add(OLDER);
    f.editStore('remote-model-access.json', allowOnly(model));

    await assert.rejects(f.start());

    assert.deepEqual(f.launchedAs(), []);
  });
}

for (const [name, close] of [
  ['the connection is closed to it', (f: Awaited<ReturnType<typeof olderConnection>>) => { f.remoteOpen.delete(OLDER); }],
  ['the model is taken away', (f: Awaited<ReturnType<typeof olderConnection>>) => { f.editStore('remote-model-access.json', allowOnly(OTHER_MODEL)); }],
] as const) {
  test(`another computer's running task on an older separate ChatGPT connection stops before the next message once ${name}`, unix, async t => {
    const f = await olderConnection(t);
    f.remoteOpen.add(OLDER);
    f.editStore('remote-model-access.json', allowOnly(MODEL));
    const session = await f.start();
    t.after(() => session.close());

    close(f);

    await assert.rejects(session.send({ type: 'user', content: 'hello' }), /remote access was revoked/);
    assert.equal(f.calls('turn').length, 0);
  });
}

test('a ChatGPT account added on Host signs in to its own folder, leaves the main login alone, and the next task uses it', unix, async t => {
  const f = await fixture(t);
  const mainLogin = fs.readFileSync(path.join(f.home, '.codex', 'auth.json'), 'utf8');
  f.nextLogin({});

  const connection = await f.config.subscriptionAccounts.change({ action: 'create', providerId: 'openai', loginKey: 'one' });

  const { accounts } = await readDefaultSubscriptionPoolView(connection, { localView: true });
  assert.deepEqual(accounts.map(account => [account.identity, account.status]), [['default@example.com', 'ready']]);
  const folder = f.directoryOf(accounts[0]!.id);
  await f.runTask('new-task', connection);
  assert.equal(f.calls('launch').at(-1)!.home, folder);
  assert.equal(fs.readFileSync(path.join(f.home, '.codex', 'auth.json'), 'utf8'), mainLogin);
});

test('an expired ChatGPT account signed in again on Host runs its old task with the new login', unix, async t => {
  const f = await fixture(t, { [SECOND]: { signedIn: false } });
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);
  await assert.rejects(f.runTask('old-task', 'openai', { resumeSessionId: THREAD }));
  const renewed = f.nextLogin({}, 2);

  await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: SECOND, loginKey: 'one' });
  await f.runTask('old-task', 'openai');

  const { home, token } = f.calls('launch').at(-1)!;
  assert.deepEqual([home, token], [f.directoryOf(SECOND), renewed]);
});

test('the main ChatGPT account kept in the Codex app is signed in again there, through its own proxy, without touching its settings', unix, async t => {
  const f = await fixture(t);
  const settings = path.join(f.home, '.codex', 'config.toml');
  const chosen = 'model = "fixture"\nforced_chatgpt_workspace_id = "workspace-default"\n[features]\nrespect_system_proxy = true\n';
  const proxy = 'HTTPS_PROXY=http://proxy.example.test:8080\n';
  fs.writeFileSync(settings, chosen);
  fs.writeFileSync(path.join(f.home, '.codex', '.env'), proxy);
  const renewed = f.nextLogin({}, 2);

  await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'one' });
  await f.runTask('main-task', 'openai');

  assert.deepEqual(f.calls('other').map(call => path.dirname(call.home)), [path.join(f.home, '.codex')]);
  assert.equal(f.calls('launch').at(-1)!.token, renewed);
  assert.equal(fs.readFileSync(settings, 'utf8'), chosen);
  assert.deepEqual(fs.readdirSync(path.join(f.home, '.codex')).filter(name => name.startsWith('cindy-login-')), []);
  const used = f.calls('other')[0] as unknown as { settings: string; environment: string };
  assert.match(used.settings, /^forced_chatgpt_workspace_id = "workspace-default"$/m);
  assert.match(used.settings, /^respect_system_proxy = true$/m);
  assert.equal(used.environment, proxy);
});

for (const [name, settings, reason] of [
  ['keeps its login in the keychain', 'cli_auth_credentials_store = "keyring"\n', 'not_a_subscription'],
  ['has settings nobody can read', 'model = \n', 'codex_config_invalid'],
] as const) {
  test(`a Codex app that ${name} is left alone when its account signs in again`, unix, async t => {
    const f = await fixture(t);
    fs.writeFileSync(path.join(f.home, '.codex', 'config.toml'), settings);
    f.nextLogin({}, 2);
    const before = f.savedLogins();

    await assert.rejects(f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'one' }), { message: reason });

    assert.deepEqual([f.calls('other'), f.savedLogins()], [[], before]);
  });
}

test('a removed ChatGPT account is gone from the list with its usage, and its task says so instead of moving', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);
  for (const id of [SECOND, THIRD]) await writeStoredAccountUsage('openai', id, { planType: 'plus' } as never);

  await f.config.subscriptionAccounts.change({ action: 'remove', providerId: 'openai', accountId: SECOND });

  const { accounts } = await readDefaultSubscriptionPoolView('openai', { localView: true });
  assert.deepEqual(accounts.map(account => account.id), ['default', THIRD]);
  assert.equal(await readStoredAccountUsage('openai', SECOND, []), null);
  assert.notEqual(await readStoredAccountUsage('openai', THIRD, []), null);
  await assert.rejects(f.runTask('old-task', 'openai', { resumeSessionId: THREAD }), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
  assert.deepEqual(f.launchedAs(), []);
});

test('from the window, a paused account takes no new task, a sign-in can be cancelled, and nothing changes while the desktop app holds the profile', unix, async t => {
  const f = await fixture(t);
  const held = () => { throwIpcError('PRECONDITION_FAILED', 'Desktop holds this profile'); };
  let assertWritable = () => {};
  const window = makerSubscriptionAccountsIpcBindings({ readPool: readDefaultSubscriptionPoolView, assertWritable: () => assertWritable() } as never)['maker:subscription-accounts']!;
  const change = (command: object) => window([{ providerId: 'openai', ...command }], undefined as never) as Promise<{ accounts: { id: string; paused: boolean }[] }>;

  const shown = await change({ action: 'configure', accountId: SECOND, paused: true });
  assert.deepEqual(shown.accounts.map(account => [account.id, account.paused]), [['default', false], [SECOND, true], [THIRD, false]]);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);
  await assert.rejects(f.runTask('old-task', 'openai', { resumeSessionId: THREAD }));
  assert.deepEqual(f.launchedAs(), []);

  f.waitForLogin();
  const adding = assert.rejects(change({ action: 'add', loginKey: 'one' }), { code: 'SUBSCRIPTION_LOGIN_CANCELLED' });
  await f.loginStarted();
  await change({ action: 'cancel', loginKey: 'one' });
  await adding;
  assertWritable = held;
  for (const command of [{ action: 'add', loginKey: 'two' }, { action: 'configure', accountId: SECOND, paused: false }, { action: 'remove', accountId: THIRD }]) {
    await assert.rejects(change(command), { code: 'PRECONDITION_FAILED' });
  }
  const { accounts } = await readDefaultSubscriptionPoolView('openai', { localView: true });
  assert.deepEqual(accounts.map(account => [account.id, account.paused]), [['default', false], [SECOND, true], [THIRD, false]]);
});

test('the ChatGPT login already in the Codex app is connected as the main account without signing in again', unix, async t => {
  const f = await fixture(t);
  await updatePool('openai', pool => ({ ...pool, disconnected: true, accounts: [] }));
  unbindNativeProviderAuth('openai');

  await f.config.subscriptionAccounts.change({ action: 'connect', providerId: 'openai', target: 'default', loginKey: 'one' });
  await f.runTask('main-task', 'openai');

  assert.deepEqual([f.calls('other'), f.launchedAs()], [[], [MAIN]]);
  assert.equal(isNativeProviderAuthBound('openai'), true);
});

test('an open task waits while its account signs in again, and signing Cindy out stops that sign-in', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);
  const open = await f.runTask('old-task', 'openai');
  await writeAccountBindings(['task:quiet-task'], 'openai', SECOND);
  const quiet = await f.runTask('quiet-task', 'openai');
  f.waitForLogin();
  const adding = assert.rejects(f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: SECOND, loginKey: 'one' }), { message: 'login_cancelled' });
  await f.loginStarted();
  await assert.rejects(open.send('next'), /SUBSCRIPTION_ACCOUNT_SIGNING_IN/);
  await f.runTask('opened-meanwhile', 'openai');
  await f.config.cancelLogins();
  await adding;
  const finished = new Promise<void>(resolve => { quiet.onEvent((event: { type: string }) => { if (event.type === 'done') resolve(); }); });
  await quiet.send('after');
  await finished;
});

test('the main ChatGPT login Cindy keeps itself is signed in again in place, and the login in the Codex app stays as it was', unix, async t => {
  const f = await fixture(t);
  const own = path.join(f.profile, 'codex-home', 'auth.json');
  const systemLogin = fs.readFileSync(path.join(f.home, '.codex', 'auth.json'), 'utf8');
  const renewed = f.nextLogin({}, 2);
  fs.writeFileSync(own, systemLogin, { mode: 0o600 });
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  await updatePool('openai', pool => ({ ...pool, legacyCodexDefault: true }));

  await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'one' });
  await f.runTask('main-task', 'openai');

  assert.equal(JSON.parse(fs.readFileSync(own, 'utf8')).tokens.access_token, renewed);
  assert.equal(f.calls('launch').at(-1)!.token, renewed);
  assert.equal(fs.readFileSync(path.join(f.home, '.codex', 'auth.json'), 'utf8'), systemLogin);
});

test('an account that already ran a task uses the new login right after signing in again', unix, async t => {
  const f = await fixture(t);
  await writeAccountBindings(['task:old-task'], 'openai', SECOND);
  await (await f.runTask('old-task', 'openai')).close();
  const renewed = f.nextLogin({}, 2);

  await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: SECOND, loginKey: 'one' });
  await f.runTask('old-task', 'openai');

  assert.equal(f.calls('launch').at(-1)!.token, renewed);
});

for (const open of [false, true]) {
  test(`a task that stopped ${open ? 'during a reply' : 'before it could start'} because its ChatGPT login ended goes on with the same account once that signs in again, and answers once`, unix, async t => {
    const f = await fixture(t);
    await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== SECOND })) }));
    await writeAccountBindings(['task:task'], 'openai', SECOND);
    const chat = await f.chat('task', 'openai');
    if (open) {
      assert.equal(await chat.say('first'), null);
      f.revoke(SECOND);
    } else f.setAccount(SECOND, { signedIn: false });
    const answers = () => f.calls('reply').slice(open ? 1 : 0).map(call => call.token);
    assert.match(await chat.say('question') ?? '', open ? /401 Unauthorized/ : /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
    const renewed = f.nextLogin({}, 2, SECOND);

    await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: SECOND, loginKey: 'one' });
    assert.deepEqual(answers(), [], 'signing in alone sends nothing');
    assert.equal(await chat.retry(), null);

    assert.deepEqual(answers(), [renewed]);
    assert.deepEqual(f.launchedAs(), [SECOND]);
    assert.equal(readAccountBinding('task:task', 'openai')?.accountId, SECOND);
    if (!open) assert.deepEqual(await chat.said(), ['question']);
  });
}

const LOGIN_PLACES = {
  'an extra account': async () => SECOND,
  'the main account Cindy keeps': async f => {
    fs.copyFileSync(path.join(f.home, '.codex', 'auth.json'), path.join(f.profile, 'codex-home', 'auth.json'));
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    await updatePool('openai', pool => ({ ...pool, legacyCodexDefault: true }));
    return 'default';
  },
  'the main account kept in the Codex app': async () => 'default',
  'an older separate connection': async f => {
    await createCustomProvider({ id: OLDER, name: 'Older', auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: MODEL, name: MODEL }] } } } as never);
    await f.config.list();
    await updatePool('openai', pool => ({ ...pool, legacyCodexAccounts: { [OLDER]: SECOND } }));
    f.nextLogin({}, 1, SECOND);
    assert.equal((await f.config.codexAccounts.loginCodexAccount(OLDER, () => true)).ok, true);
    fs.rmSync(path.join(f.home, 'next-login.json'));
    return SECOND;
  },
  'an account linked to another Codex folder': async f => {
    const directory = path.join(f.home, 'other-codex');
    fs.cpSync(f.directoryOf(SECOND), directory, { recursive: true });
    const identity = `${SECOND}@example.com`;
    await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id !== SECOND ? account
      : { ...account, linkedLogin: { directory, identity, accountKey: codexAccountDisplayKey(identity, `workspace-${SECOND}`)! } }) }));
    return SECOND;
  },
} satisfies Record<string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<string>>;

for (const [name, prepare] of Object.entries(LOGIN_PLACES)) {
  test(`signing in ${name} again keeps the old login, still usable, when it is cancelled, fails, is given up on, or the desktop app takes over`, unix, async t => {
    const f = await fixture(t);
    const accountId = await prepare(f);
    const connection = readLegacyCodexProviderId(accountId) ?? 'openai';
    await writeAccountBindings(['task:task'], 'openai', accountId, connection);
    const before = f.savedLogins();
    const { access_token: token } = JSON.parse(fs.readFileSync(path.join(f.directoryOf(accountId), 'auth.json'), 'utf8')).tokens;
    const signIn = () => f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId, loginKey: 'one' });
    const stopped = async (reason: RegExp, stop: (pid: number) => unknown) => {
      f.waitForLogin();
      const refused = assert.rejects(signIn(), { message: reason });
      await stop(await f.loginStarted());
      await refused;
      assert.deepEqual(f.savedLogins(), before, String(stop));
    };
    await stopped(/login_failed/, f.personSignsIn);
    await stopped(/login_failed/, pid => { process.kill(pid); });
    f.nextLogin({}, 2, accountId);
    await stopped(/login_cancelled/, () => f.config.subscriptionAccounts.change({ action: 'cancel', providerId: 'openai', loginKey: 'one' }));
    await stopped(/login_cancelled|owner changed/, () => { f.hold(true); f.hold(false); f.personSignsIn(); });

    await f.runTask('task', connection);
    assert.deepEqual(f.calls('launch').map(call => call.token), [token]);
  });

  test(`a sign-in for ${name} that finishes after Cindy switched accounts is saved for neither person`, unix, async t => {
    const f = await fixture(t);
    const accountId = await prepare(f);
    f.nextLogin({}, 2, accountId);
    f.waitForLogin();
    const before = f.savedLogins();
    const signingIn = assert.rejects(f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId, loginKey: 'one' }));
    await f.loginStarted();

    f.switchTo('someone-else');
    f.personSignsIn();
    await signingIn;

    assert.deepEqual(f.savedLogins(), before);
    assert.equal(isNativeProviderAuthBound('openai'), false);
  });

  test(`a sign-in for ${name} that is still open when Cindy switches accounts is stopped, and saved for neither person`, unix, async t => {
    const f = await fixture(t);
    const accountId = await prepare(f);
    f.nextLogin({}, 2, accountId);
    f.waitForLogin();
    const before = f.savedLogins();
    const signingIn = assert.rejects(f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId, loginKey: 'one' }));
    const pid = await f.loginStarted();

    f.switchTo('someone-else');
    await signingIn;

    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(f.savedLogins(), before);
    assert.equal(isNativeProviderAuthBound('openai'), false);
  });
}

for (const place of ['the main account Cindy keeps', 'the main account kept in the Codex app'] as const) {
  test(`${place} keeps asking for a sign-in until a new one finishes and OpenAI accepts it, whatever happens to the other sign-ins`, unix, async t => {
    const f = await fixture(t);
    const accountId = await LOGIN_PLACES[place](f);
    const codexHome = path.join(f.profile, 'codex-home');
    const mainLogin = () => f.graph.maker.getAgentAuthState('codex', { providerId: 'openai', credentialMode: 'oauth-bearer' });
    const asksFor = async () => { const state = await mainLogin(); return state.recoveryRequiredReason ?? state.errorReason ?? null; };
    const usage = (answer: Promise<string> = Promise.resolve('accepted')) => f.graph.verifyCodexRecoveryWithAccountRpc(() => answer);
    const signIn = (id: string) => f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: id, loginKey: 'one' });
    const cancelled = async (id: string) => {
      f.waitForLogin();
      const refused = assert.rejects(signIn(id), { message: 'login_cancelled' });
      await f.loginStarted();
      await usage();
      await f.config.subscriptionAccounts.change({ action: 'cancel', providerId: 'openai', loginKey: 'one' });
      await refused;
      f.personSignsIn();
    };
    assert.equal(await asksFor(), null);
    assert.equal(await invalidateHostCodexLogin({ codexHome, systemAuthPath: path.join(f.home, '.codex', 'auth.json'), reason: 'token_revoked',
      isCodexAccountProvider: () => false, credentialGeneration: JSON.stringify(currentCodexCredentialGeneration(path.join(codexHome, 'auth.json'))) }), 'invalidated');
    const before = f.savedLogins();

    f.nextLogin({}, 2);
    await cancelled(accountId);
    assert.deepEqual([await asksFor(), f.savedLogins()], ['token_revoked', before]);
    f.nextLogin({}, 2, SECOND);
    await signIn(SECOND);
    await usage();
    assert.equal(await asksFor(), 'token_revoked');

    f.nextLogin({}, 2);
    await signIn(accountId);
    assert.deepEqual([(await mainLogin()).authenticated, await asksFor()], [true, 'token_revoked']);
    const { promise: slow, resolve: answer } = Promise.withResolvers<string>();
    const stale = usage(slow);
    const renewed = f.nextLogin({}, 3);
    await signIn(accountId);
    answer('accepted');
    await stale;
    assert.equal(await asksFor(), 'token_revoked', 'an answer for the previous login says nothing about the new one');
    await usage();
    assert.equal(await asksFor(), null);

    await cancelled(accountId);
    await cancelled(SECOND);
    assert.equal(await asksFor(), null);
    await f.runTask('main-task', 'openai');
    assert.equal(f.calls('launch').at(-1)!.token, renewed);
  });
}

async function talking(t: TestContext) {
  const f = await fixture(t);
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  const chat = await f.chat('task', 'openai');
  assert.equal(await chat.say('the first question'), null);
  const pause = (...ids: string[]) => updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: ids.includes(account.id) })) }));
  const turns = () => f.calls('turn').map(call => [f.accountOf(call.token), call.text!] as const);
  return { ...f, chat, pause, turns };
}

for (const [name, block] of [
  ['is paused', async f => { await f.pause(SECOND); }],
  ['is removed', async f => { await f.config.subscriptionAccounts.change({ action: 'remove', providerId: 'openai', accountId: SECOND }); }],
  ['is out of quota', async f => {
    f.setUsed(SECOND, 100);
    await activeHostSubscriptionAccounts()!.facts.facts('openai', SECOND, () => {}, { fresh: true });
  }],
  ['reaches its limit during a reply', async f => {
    f.setUsed(SECOND, 100, true);
    assert.match(await f.chat.say('hello?') ?? '', /usage limit/);
  }],
] satisfies [string, (f: Awaited<ReturnType<typeof talking>>) => Promise<unknown>][]) {
  test(`when the ChatGPT account of an open conversation ${name}, the next message goes once to another account of the same connection, with the conversation`, unix, async t => {
    const f = await talking(t);
    await block(f);
    f.published.length = 0;

    assert.equal(await f.chat.say('the second question'), null);

    assert.ok(f.published.includes(SUBSCRIPTION_ACCOUNTS_CHANGED), 'open windows show the new account');
    const sent = f.turns().filter(([, text]) => text.includes('the second question'));
    assert.deepEqual(sent.map(([account]) => account), [MAIN]);
    assert.match(sent[0]![1], /the first question/);
    assert.equal(readAccountBinding('task:task', 'openai')?.accountId, 'default');
    assert.deepEqual(f.launchedAs(), [SECOND, MAIN]);
    if (name !== 'is removed') await f.config.subscriptionAccounts.change({ action: 'remove', providerId: 'openai', accountId: SECOND });
  });
}

test('a paused ChatGPT account with no other account on its connection stops the message, and unpausing it sends that message once', unix, async t => {
  const f = await talking(t);
  await f.pause(SECOND, THIRD, 'default');

  assert.match(await f.chat.say('the second question') ?? '', /account/i);
  assert.deepEqual([f.turns().length, readAccountBinding('task:task', 'openai')?.accountId], [1, SECOND]);

  await f.pause('default', THIRD);
  assert.equal(await f.chat.retry(), null);
  assert.deepEqual(f.turns().map(([account]) => account), [SECOND, SECOND]);
  assert.match(f.turns()[1]![1], /the second question/);
});

async function ownLoginConnection(t: TestContext, usedPercent: FakeAccount['usedPercent']) {
  const f = await fixture(t);
  await createCustomProvider({ id: OLDER, name: 'Older', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: MODEL, name: MODEL }] } } } as never);
  await f.config.list();
  const signIn = async (id: string, used: FakeAccount['usedPercent']) => {
    f.nextLogin({ usedPercent: used }, 1, id);
    assert.equal((await f.config.codexAccounts.loginCodexAccount(OLDER, () => true)).ok, true);
  };
  await signIn(SECOND, usedPercent);
  f.remoteOpen.add(OLDER);
  f.editStore('remote-model-access.json', allowOnly(MODEL));
  const hosting = createHostBuiltinRemoteHosting({
    getMaker: () => f.graph.maker, readProviders: async () => [], isRemoteProviderInvocationAllowed: () => true, piAgentHome: () => f.home,
    modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null }) }),
    readInheritedReserve: () => 0, readBoundSubscriptionBelowReserve: readHostBoundSubscriptionReserveHold, readBoundPluginEngineBelowReserve: async () => undefined,
  });
  const beforeSend = (reserve = RESERVE, providerId = OLDER) => hosting.checkHostedReserve!({ controller: 'other', trust: 'owner', kind: 'codex', providerId,
    hostSessionId: 'hosted', model: MODEL, controllerReservePercent: reserve });
  const passTime = (ms: number) => { const now = Date.now; t.mock.method(Date, 'now', () => now() + ms); };
  const authFile = path.join(f.config.codexAccounts.codexAccountHome(OLDER), 'auth.json');
  return { ...f, signIn, beforeSend, passTime, authFile };
}

test('another computer is stopped on a separate ChatGPT login outside the account list once a running task takes it below the reserve', unix, async t => {
  const f = await ownLoginConnection(t, 50);
  assert.equal(await f.beforeSend(), 'ok');

  f.setUsed(SECOND, 95);
  f.passTime(60_000);

  assert.equal(await f.beforeSend(), 'below-reserve');
  assert.equal(await f.beforeSend(0), 'ok');
});

test('another computer is stopped on a separate ChatGPT login outside the account list while its quota cannot be read', unix, async t => {
  const f = await ownLoginConnection(t, 'unreadable');

  assert.equal(await f.beforeSend(), 'quota-unreadable');
});

test('another computer is stopped on a separate ChatGPT login outside the account list while its login file is damaged', unix, async t => {
  const f = await ownLoginConnection(t, 50);
  fs.writeFileSync(f.authFile, fs.readFileSync(f.authFile, 'utf8').slice(0, 20));

  assert.equal(await f.beforeSend(), 'quota-unreadable');
});

test('a separate ChatGPT login outside the account list is checked against the account signed in now', unix, async t => {
  const f = await ownLoginConnection(t, 50);
  assert.equal(await f.beforeSend(), 'ok');

  await f.signIn(THIRD, 95);
  assert.equal(await f.beforeSend(), 'below-reserve');

  await f.signIn(SECOND, 50);
  assert.equal(await f.beforeSend(), 'ok');
});

for (const [name, account] of [['an added account', SECOND], ['the main account kept in the Codex app', 'default']] as const) {
  test(`after somebody else signs in to ${name}, another computer is checked against that login, and open tasks and separate connections on other accounts carry on`, unix, async t => {
    t.after(() => setDiscoveredCodexModels([]));
    const f = await ownLoginConnection(t, 50);
    assert.equal(await f.graph.maker.refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer' }), true);
    await writeAccountBindings(['task:open-task'], 'openai', THIRD);
    const open = await f.runTask('open-task', 'openai');
    await writeAccountBindings(['task:hosted'], 'openai', account);
    const signIn = async (id: string, usedPercent: number) => {
      f.nextLogin({ usedPercent }, 2, id);
      await f.config.subscriptionAccounts.change({ action: 'login', providerId: 'openai', accountId: account, loginKey: 'one' });
    };
    assert.deepEqual([await f.beforeSend(RESERVE, 'openai'), await f.beforeSend()], ['ok', 'ok']);

    await signIn(SOMEBODY_ELSE, 95);
    assert.deepEqual([await f.beforeSend(RESERVE, 'openai'), await f.beforeSend()], ['below-reserve', 'ok']);

    await signIn(account, 50);
    assert.deepEqual([await f.beforeSend(RESERVE, 'openai'), await f.beforeSend()], ['ok', 'ok']);
    const answered = new Promise<void>(resolve => { open.onEvent((event: { type: string }) => { if (event.type === 'done') resolve(); }); });
    await open.send('next');
    await answered;
    assert.deepEqual([f.launchedAs(), f.calls('turn').length], [[THIRD], 2]);
  });
}

test('a separate ChatGPT connection is checked against its old login while a new sign-in is open and after that is cancelled', unix, async t => {
  const f = await ownLoginConnection(t, 50);
  f.nextLogin({ usedPercent: 95 }, 1, THIRD);
  f.waitForLogin();
  const signingIn = f.config.codexAccounts.loginCodexAccount(OLDER, () => true);
  await f.loginStarted();
  assert.equal(await f.beforeSend(), 'ok');

  f.config.codexAccounts.cancelCodexAccountLogin(OLDER);
  assert.equal((await signingIn).ok, false);
  f.passTime(60_000);

  assert.equal(await f.beforeSend(), 'ok');
});

test('a separate ChatGPT connection outside the account list that is signed out is left to the engine', unix, async t => {
  const f = await ownLoginConnection(t, 95);
  await f.config.codexAccounts.logoutCodexAccount(OLDER);

  assert.equal(await f.beforeSend(), 'ok');
});

test('a connection that uses its own OpenAI key is left to the engine', unix, async t => {
  const f = await ownLoginConnection(t, 95);
  await createCustomProvider({ id: 'own-key', name: 'Own key', auth: { method: 'api_key' },
    runtimes: { codex: { baseUrl: 'https://fixture.invalid', models: [{ id: MODEL, name: MODEL }] } } } as never);
  await f.config.list();

  assert.equal(await f.beforeSend(RESERVE, 'own-key'), 'ok');
});

const handOver = (f: { hold(value: boolean): void }, change: () => void) => { f.hold(true); change(); f.hold(false); };
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function putLogin(f: Awaited<ReturnType<typeof fixture>>, file: string, id: string, usedPercent: number, { serial = 1, identified = true, replace = false } = {}) {
  f.nextLogin({ usedPercent }, serial, id);
  const login = JSON.parse(fs.readFileSync(path.join(f.home, 'next-login.json'), 'utf8'));
  if (!identified) delete login.tokens.id_token;
  if (replace) fs.rmSync(file);
  fs.writeFileSync(file, JSON.stringify(login), { mode: 0o600 });
}

for (const [name, account, options] of [
  ['an extra ChatGPT account', SECOND, {}],
  ['the main ChatGPT account', 'default', { replace: true }],
  ['an extra ChatGPT account whose login does not say who it is', SECOND, { identified: false }],
] as const) {
  test(`once the desktop app signs ${name} in as someone else and hands the profile back, the account list shows the new login's quota`, unix, async t => {
    const f = await fixture(t);
    const file = path.join(f.directoryOf(account), 'auth.json');
    const status = async () => (await readDefaultSubscriptionPoolView('openai')).accounts.find(item => item.id === account)?.status;
    putLogin(f, file, account, 50, options);
    assert.equal(await status(), 'ready');

    handOver(f, () => putLogin(f, file, THIRD, 100, options));

    assert.equal(await status(), 'limited');
  });
}

test('once the desktop app signs a separate ChatGPT login in as someone else and hands the profile back, another computer is checked against the new login', unix, async t => {
  const f = await ownLoginConnection(t, 50);
  const signInOnDesktop = (id: string, usedPercent: number) => handOver(f, () => {
    putLogin(f, f.authFile, id, usedPercent);
    fs.writeFileSync(path.join(path.dirname(f.authFile), 'account.json'), JSON.stringify(parseCodexAccountIdentity(fs.readFileSync(f.authFile, 'utf8'))));
  });
  assert.equal(await f.beforeSend(), 'ok');

  signInOnDesktop(THIRD, 95);
  assert.equal(await f.beforeSend(), 'below-reserve');

  signInOnDesktop(SECOND, 50);
  assert.equal(await f.beforeSend(), 'ok');
});

test('reading the new login\'s quota after a handover leaves a running task alone', unix, async t => {
  const f = await fixture(t);
  const readQuota = () => f.graph.maker.readAgentAccountRateLimits('codex', `openai-account:${SECOND}`);
  await writeAccountBindings(['task:task'], 'openai', SECOND);
  await f.runTask('task', 'openai');
  const task = f.calls('launch')[0]!.pid;
  await readQuota();
  const quotaProcesses = f.calls('server').filter(call => call.home === f.directoryOf(SECOND) && call.pid !== task && running(call.pid));
  assert.equal(quotaProcesses.length, 1);
  const before = quotaProcesses[0]!.pid;

  handOver(f, () => putLogin(f, path.join(f.directoryOf(SECOND), 'auth.json'), THIRD, 95));

  assert.equal((await readQuota()).rateLimits.primary?.usedPercent, 95);
  assert.deepEqual([running(task), running(before)], [true, false]);
});

test('a handover that leaves the same ChatGPT account signed in keeps its quota process, even with a renewed token', unix, async t => {
  const f = await fixture(t);
  const readQuota = () => f.graph.maker.readAgentAccountRateLimits('codex', `openai-account:${SECOND}`);
  await readQuota();
  const started = f.calls('server').length;

  handOver(f, () => putLogin(f, path.join(f.directoryOf(SECOND), 'auth.json'), SECOND, 10, { serial: 2 }));
  await readQuota();

  assert.equal(f.calls('server').length, started);
});

for (const [state, damage] of [
  ['cannot be read', (file: string) => { fs.rmSync(file); fs.mkdirSync(file); }],
  ['is empty', (file: string) => fs.writeFileSync(file, '')],
  ['is only half written', (file: string) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 40))],
] as const) {
  test(`while a ChatGPT login file ${state}, its quota process keeps running, and a later account change is still noticed`, unix, async t => {
    const f = await fixture(t);
    const file = path.join(f.directoryOf(SECOND), 'auth.json');
    const readQuota = async () => (await f.graph.maker.readAgentAccountRateLimits('codex', `openai-account:${SECOND}`)).rateLimits.primary?.usedPercent;
    const saved = fs.readFileSync(file, 'utf8');
    const restore = () => { fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, saved, { mode: 0o600 }); };
    assert.equal(await readQuota(), 10);
    const started = f.calls('server').length;

    damage(file);
    assert.equal(await readQuota(), 10);
    restore();
    assert.equal(await readQuota(), 10);
    assert.equal(f.calls('server').length, started);

    putLogin(f, file, THIRD, 95);
    assert.equal(await readQuota(), 95);
    assert.equal(f.calls('server').length, started + 1);
  });
}

test('the main ChatGPT account\'s quota follows a hard-linked Codex login file that was replaced during a handover', unix, async t => {
  const f = await fixture(t, {}, false);
  const readQuota = async () => (await f.graph.maker.readAgentAccountRateLimits('codex', 'openai')).rateLimits.primary?.usedPercent;
  const shared = path.join(f.home, '.codex', 'auth.json');
  const linked = path.join(f.profile, 'codex-home', 'auth.json');
  assert.equal(await readQuota(), 10);
  fs.rmSync(linked);
  fs.linkSync(shared, linked);

  handOver(f, () => putLogin(f, shared, THIRD, 95, { replace: true }));

  assert.equal(await readQuota(), 95);
});

test('a plugin question right after Host starts does not start Codex', unix, async t => {
  const f = await fixture(t);
  bindHostProviderInfo(() => ({ deviceId: () => 'self', listProviders: () => f.config.publicViewsReadOnly(), organizationQuota: () => null }));
  t.after(() => bindHostProviderInfo(() => null));
  await hostProviderInfo()!({ providerId: 'openai' });
  assert.deepEqual(['launch', 'models', 'other'].flatMap(f.calls), []);
});
