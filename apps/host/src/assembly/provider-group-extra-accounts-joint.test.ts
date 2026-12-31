import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';

import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { markSessionTurnEndedDurable, markSessionTurnStartedDurable } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { setAnthropicDiscoveredModels, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { closeCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.ts';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.ts';
import { createCustomProvider, deleteCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { autoRouteIdForProviderReserve } from '../../../desktop/src/main/device-link/providerShareReserveCore.ts';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.ts';
import { getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { apiKeyMemberForConnection, apiKeyPoolMember, saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import { createSubscriptionProvider, detachRemovedProviders, placeSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { accountDirectory, readAccountBinding, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.ts';
import { parseScheduledModelBaseline } from '../../../desktop/src/shared/scheduledModelBaseline.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostClaudeProxyRuntime } from '../agent/claude-proxy-runtime.ts';
import { createHostCodexRuntime } from '../agent/codex-runtime.ts';
import { HOST_TEST_SYSTEM_CODEX_AUTH_ENV } from '../agent/codex-system-login.ts';
import { createHostContextRecoveryRollover } from '../agent/context-recovery-assembly.ts';
import { createHostAgentHandoffPending } from '../agent/handoff-pending.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostMcpRuntime } from '../agent/mcp-runtime.ts';
import { createHostModelAccess } from '../agent/model-access.ts';
import { createProfileHoldNotifier } from '../agent/profile-hold.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createHostRuntimeSelection } from '../agent/runtime-selection.ts';
import { createHostAgentGraph } from '../agent/runtime.ts';
import { isMixedOpenAiPoolRoute } from '../agent/send-preflight.ts';
import { activeHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.ts';
import { createTurnProviderCheck } from '../agent/turnProviderCore.ts';
import { createHostUsageService } from '../agent/usage-service.ts';
import { createGroupAccountAllocation } from '../agent/wave4/providerGroup/accountAllocationCore.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.ts';
import { hostOutbound } from '../outbound.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.ts';
import type { DomainAdmissionLease } from './domain-admission.ts';
import {
  createHostProviderGroupExecutionAdmission,
  createHostProviderGroupHost,
  createHostProviderGroupRuntimeSelectionPorts,
} from './provider-group/provider-group-host.ts';
import { createHostProviderGroupAccountPorts } from './provider-group-account-ports.ts';
import { createHostProviderGroupStore, wireHostProviderGroupOwner, type HostProviderGroupOwnerServices } from './provider-group-owner.ts';

const OWNER = 'owner-d7-group-extra-accounts';
const CLAUDE_MODEL = 'claude-sonnet-4-6';
const CLAUDE_MODEL_ALT = 'claude-haiku-4-5';
const CODEX_MODEL = 'gpt-5.4';
const CODEX_MODEL_ALT = 'gpt-5.4-mini';
const PREFIX = createHash('sha256').update(OWNER).digest('hex').slice(0, 12);
const SECOND = `cindy-${PREFIX}-22222222-2222-4222-8222-222222222222`;
const THIRD = `cindy-${PREFIX}-33333333-3333-4333-8333-333333333333`;
const MAIN = 'main';
const unix = { timeout: 120_000, skip: process.platform === 'win32' ? 'Fixture uses POSIX executable scripts' : false };

const openOnly = (kind: 'anthropic' | 'openai', ...ids: string[]) => updatePool(kind, pool => ({ ...pool,
  accounts: pool.accounts.map(account => ({ ...account, paused: !ids.includes(account.id) })) }));

const encodedJwt = (claims: object) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');

const fakeClaudeScript = (logPath: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const configDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const args = process.argv.slice(2);
const accountFile = path.join(configDir || path.join(process.env.HOME, '.claude'), 'fake-account.json');
const account = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
const record = (kind, extra = {}) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  kind,
  ...extra,
  pid: process.pid,
  configDir,
  resume: args.find(arg => arg.startsWith('--resume='))?.slice('--resume='.length) ?? null,
}) + '\\n');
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
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response: subtype === 'get_usage'
            ? { subscription_type: 'max', rate_limits: account.rateLimits }
            : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] },
        },
      });
    } else if (message.type === 'user') {
      const base = { session_id: sessionId, uuid: '11111111-2222-4333-8444-555555555555' };
      const latest = fs.existsSync(accountFile) ? JSON.parse(fs.readFileSync(accountFile, 'utf8')) : account;
      if (!latest.signedIn) {
        send({
          type: 'assistant', ...base, parent_tool_use_id: null, error: 'authentication_failed',
          message: { id: 'msg', type: 'message', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in · Please run /login' }], stop_reason: 'stop_sequence', stop_sequence: '', usage: { input_tokens: 0, output_tokens: 0 } },
        });
        send({
          type: 'result', subtype: 'success', ...base, is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1,
          result: 'Not logged in · Please run /login', stop_reason: 'end_turn', total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [],
        });
        return;
      }
      record('message', { content: JSON.stringify(message.message.content) });
      send({
        type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: '${CLAUDE_MODEL}',
        permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.0.0',
      });
      send({
        type: 'assistant', ...base, parent_tool_use_id: null,
        message: { id: 'msg', type: 'message', role: 'assistant', model: '${CLAUDE_MODEL}', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
      });
      send({
        type: 'result', subtype: 'success', ...base, is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'ok',
        stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [],
      });
    }
  });
}
`;

const fakeCodexScript = (logPath: string) => `#!${process.execPath}
/*
{
  "models": [
    { "slug": "${CODEX_MODEL}", "display_name": "${CODEX_MODEL}", "context_window": 272000 },
    { "slug": "${CODEX_MODEL_ALT}", "display_name": "${CODEX_MODEL_ALT}", "context_window": 272000 }
  ]
}
*/
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME ?? '';
const record = (kind, extra = {}) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  kind,
  pid: process.pid,
  home,
  ...extra,
}) + '\\n');
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const args = process.argv.slice(2);
if (!args.includes('app-server')) { record('other', { args }); process.exit(0); }
const ephemeral = args.some(arg => arg.includes('cli_auth_credentials_store="ephemeral"'));
const login = path.join(home, 'auth.json');
let token = ephemeral || !fs.existsSync(login) ? null : JSON.parse(fs.readFileSync(login, 'utf8')).tokens.access_token;
const account = () => token ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).fake : {};
let threads = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  const threadId = params?.threadId ?? '01990000-0000-7000-8000-' + String(process.pid * 100 + (++threads)).padStart(12, '0');
  if (method === 'account/login/start') token = params.accessToken;
  if (method === 'thread/start' || method === 'thread/resume') {
    record('launch', { token, method, resumed: params?.threadId ?? null });
  }
  if (method === 'turn/start' && !token) {
    const turn = { id: 'turn-' + process.pid + '-' + id, status: 'inProgress' };
    const error = { message: 'unexpected status 401 Unauthorized', codexErrorInfo: 'unauthorized', additionalDetails: null };
    send({ id, result: { turn } });
    send({ method: 'turn/started', params: { threadId, turn } });
    send({ method: 'error', params: { threadId, turnId: turn.id, error, willRetry: false } });
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error } } });
    return;
  }
  if (method === 'turn/start') {
    record('message', { token, content: JSON.stringify(params.input) });
    const turn = { id: 'turn-' + process.pid + '-' + id, status: 'inProgress' };
    send({ id, result: { turn } });
    send({ method: 'turn/started', params: { threadId, turn } });
    send({ method: 'item/completed', params: { threadId, turnId: turn.id, item: { id: 'reply', type: 'agentMessage', text: 'ok' } } });
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    return;
  }
  const modelIds = account().models ?? ['${CODEX_MODEL}', '${CODEX_MODEL_ALT}'];
  const thread = { thread: { id: threadId }, model: '${CODEX_MODEL}', modelProvider: 'openai', cwd: process.cwd() };
  const window = usedPercent => ({ usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 });
  if (method === 'account/rateLimits/read' && account().usedPercent === null) {
    send({ id, error: { code: -32603, message: 'failed to fetch codex rate limits' } });
    return;
  }
  send({ id, result: {
    initialize: { userAgent: 'fixture/0.156.0', codexHome: home, platformOs: process.platform },
    'account/login/start': { type: 'chatgptAuthTokens' },
    'config/read': { config: { cli_auth_credentials_store: ephemeral ? 'ephemeral' : 'file', features: { memories: false } } },
    'account/read': { account: token ? { type: 'chatgpt', email: account().id + '@example.com', planType: 'plus' } : null, requiresOpenaiAuth: true },
    'account/rateLimits/read': { rateLimits: { limitId: 'codex', limitName: 'codex', primary: window(account().usedPercent ?? 10), secondary: null, planType: 'plus' } },
    'model/list': { data: modelIds.map(model => ({ id: model, model, displayName: model, hidden: false, isDefault: model === modelIds[0], supportedReasoningEfforts: [] })), nextCursor: null },
    'mcpServerStatus/list': { data: [], nextCursor: null },
    'skills/list': { data: [] },
    'thread/start': thread,
    'thread/resume': thread,
    'thread/read': thread,
    'thread/unsubscribe': { status: 'unsubscribed' },
  }[method] ?? {} });
}).on('close', () => process.exit(0));
`;

interface FakeClaudeAccount { signedIn?: boolean; broken?: boolean; usedPercent?: number | null }
interface FakeCodexAccount { signedIn?: boolean; usedPercent?: number | null; models?: string[] }

async function createJointFixture(
  context: TestContext,
  options: {
    claude?: Record<string, FakeClaudeAccount>;
    codex?: Record<string, FakeCodexAccount>;
    bindDefault?: { anthropic?: boolean; openai?: boolean };
  } = {},
) {
  const t = lifoCleanup(context) as TestContext;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-d7-group-extra-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const savedEnv = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  for (const dir of [path.join(home, '.claude'), path.join(home, '.codex'), path.join(profile, 'codex-home'), project]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  process.env.HOME = process.env.USERPROFILE = home;
  for (const key of [
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_CODEX_API_KEY',
    'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'XDT_OFFICIAL_SHARED_PROFILE',
  ]) delete process.env[key];
  process.env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV] = path.join(home, '.codex', 'auth.json');

  t.mock.method(hostOutbound, 'outboundFetch', async () => new Response('', { status: 200 }));

  configureAppDataDir(root);
  configureUserDataDir(profile);
  const previousSession = getActiveAppSession();
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });

  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose().catch(() => undefined); });

  resetClaudeCliLoginStatusForTest();
  t.after(() => resetClaudeCliLoginStatusForTest());
  if (options.bindDefault?.anthropic !== false) bindNativeProviderAuth('anthropic', { sharedSystem: true });
  if (options.bindDefault?.openai !== false) bindNativeProviderAuth('openai', { sharedSystem: true });

  const ids = ['default', SECOND, THIRD] as const;
  const claudeDirOf = (id: string) => (id === 'default' ? path.join(home, '.claude') : accountDirectory('anthropic', id));
  const codexDirOf = (id: string) => (id === 'default' ? path.join(home, '.codex') : accountDirectory('openai', id));

  const setClaudeAccount = (id: string, { signedIn = true, broken = false, usedPercent = 10 }: FakeClaudeAccount = {}) => {
    fs.mkdirSync(claudeDirOf(id), { recursive: true });
    fs.writeFileSync(path.join(claudeDirOf(id), 'fake-account.json'), JSON.stringify({
      signedIn, broken, email: `${id}@example.com`,
      rateLimits: usedPercent === null ? null : { five_hour: { utilization: usedPercent, resets_at: new Date(Date.now() + 3_600_000).toISOString() } },
    }));
  };

  const setCodexAccount = (id: string, account: FakeCodexAccount = {}, serial = 1) => {
    fs.mkdirSync(codexDirOf(id), { recursive: true });
    const token = encodedJwt({ exp: Math.floor(Date.now() / 1000) + 86_400, serial, fake: { id, ...account } });
    const file = path.join(codexDirOf(id), 'auth.json');
    if (account.signedIn === false) fs.rmSync(file, { force: true });
    else {
      fs.writeFileSync(file, JSON.stringify({
        tokens: {
          access_token: token,
          refresh_token: `refresh-${id}`,
          account_id: `workspace-${id}`,
          id_token: encodedJwt({
            email: `${id}@example.com`,
            sub: id,
            'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${id}` },
          }),
        },
      }), { mode: 0o600 });
    }
    return token;
  };

  for (const id of ids) {
    setClaudeAccount(id, options.claude?.[id]);
    setCodexAccount(id, options.codex?.[id]);
  }
  await updatePool('anthropic', pool => ({ ...pool, accounts: ids.map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));
  await updatePool('openai', pool => ({ ...pool, accounts: ids.map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));

  const claudeLog = path.join(root, 'claude-calls.jsonl');
  const codexLog = path.join(root, 'codex-calls.jsonl');
  const claudeBinary = path.join(root, 'claude');
  const codexBinary = path.join(root, 'codex');
  fs.writeFileSync(claudeBinary, fakeClaudeScript(claudeLog), { mode: 0o755 });
  fs.writeFileSync(codexBinary, fakeCodexScript(codexLog), { mode: 0o755 });

  const credentials = await createCredentialStore({
    userDataDir: profile,
    codec: { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() },
  });

  let held = false;
  let holds = 0;
  let authorityLost = false;
  const eventHub = createEventHub();
  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const config = createHostProviderConfig({
    profileDir: profile, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => held, profileHoldGeneration: () => holds,
    getClaudeBinary: () => claudeBinary, getCodexBinary: () => codexBinary,
    publish: () => {},
  });
  t.after(async () => { await config.close().catch(() => undefined); });
  setAnthropicDiscoveredModels([
    { id: CLAUDE_MODEL, name: CLAUDE_MODEL, contextWindow: 200_000, supportsFastMode: false, supportsUltrafastMode: false, efforts: [], defaultEffort: null },
    { id: CLAUDE_MODEL_ALT, name: CLAUDE_MODEL_ALT, contextWindow: 200_000, supportsFastMode: false, supportsUltrafastMode: false, efforts: [], defaultEffort: null },
  ] as never);
  setDiscoveredCodexModels([
    { id: CODEX_MODEL, name: CODEX_MODEL, contextWindow: 272_000, supportsFastMode: false, supportsUltrafastMode: false, efforts: [], defaultEffort: null },
    { id: CODEX_MODEL_ALT, name: CODEX_MODEL_ALT, contextWindow: 272_000, supportsFastMode: false, supportsUltrafastMode: false, efforts: [], defaultEffort: null },
  ] as never);
  t.after(() => {
    setAnthropicDiscoveredModels([]);
    setDiscoveredCodexModels([]);
  });
  await config.list();

  const modelAccess = createHostModelAccess({
    ownerId: OWNER, region: 'global', readKey: () => null, writeKey: () => false,
    request: async () => { throw new Error('this fixture has no gateway'); },
    onKeyChanged: () => {}, publish: () => {}, isProfileHeld: () => held, profileHoldGeneration: () => holds,
  });
  t.after(() => modelAccess.close());

  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });

  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());

  let graph!: ReturnType<typeof createHostAgentGraph>;
  const groupStore = createHostProviderGroupStore();
  const { isProviderGroupTask, assertProviderExecutionSupported } = createHostProviderGroupExecutionAdmission(groupStore);

  const codexRuntime = createHostCodexRuntime({
    profileDir: profile, binaryPath: () => codexBinary, config, modelAccess, mcp: mcpRuntime,
    groupStorage: groupStore.storage, publish: () => {}, isProfileHeld: () => held,
  });
  t.after(() => codexRuntime.close());

  const claudeProxy = createHostClaudeProxyRuntime({
    profileDir: profile, gateway: () => modelAccess.gateway, fastRequestPolicy: codexRuntime.fastRequestPolicy,
    isOpenAiSubscriptionProviderId: (id: string) => config.codexAccounts.isOpenAiSubscriptionProviderId(id),
    subscriptions: codexRuntime.subscriptions,
    resolveTaskId: (sdkSessionId: string) => graph.maker.listActiveSessions().find(session => session.requestSessionId === sdkSessionId)?.id ?? null,
  } as never);
  t.after(() => claudeProxy.close());
  await claudeProxy.ready();

  graph = createHostAgentGraph({
    userDataDir: profile, harnessRoot, gateway: null, getManagedSkills: () => [],
    binaryPath: () => claudeBinary, codexBinaryPath: () => codexBinary,
    codexRuntime, fastPolicies: codexRuntime.fastPolicies, claudeProxy, mcpRuntime, mcpProviders: [],
    storage: new OwnerSessionStorage({ db: () => client }),
    isProfileHeld: () => held, providerConfig: config,
    isProviderGroupTask,
    readProviderGroupBinding: (sessionId: string) => groupStore.storage.bindings.readProviderGroupBinding(sessionId),
  } as never);
  t.after(() => graph.maker.shutdown?.());
  t.after(closeCliProxyBridge);

  const admissionLease: DomainAdmissionLease = {
    profile: fs.realpathSync.native(profile),
    assertCurrent() {
      if (held) throw new Error('[PRECONDITION_FAILED] Profile is held for desktop');
      if (authorityLost) throw new Error('[PRECONDITION_FAILED] Host session admission revoked');
    },
  };
  const taskWriteAdmission = {
    readOwnerStamp: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    isOwnerBoundaryPending: () => authorityLost,
    profileHoldGeneration: () => holds,
    assertWritable() {
      if (held) throw new Error('[PRECONDITION_FAILED] Profile is held for desktop');
      if (authorityLost) throw new Error('[PRECONDITION_FAILED] Host write authority lost');
    },
  };

  const events: Array<Record<string, unknown>> = [];
  const eventWaiters = new Set<() => void>();
  const notifyEventWaiters = () => {
    for (const wake of [...eventWaiters]) wake();
  };
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const quiet = {
    debug() {},
    info() {},
    warn(message: string, meta?: unknown) { clearWarnings.push({ message, meta }); },
    error() {},
  };
  const pendingHandoff = createHostAgentHandoffPending({
    getOwner: getCurrentDbClientSnapshot,
    publish: () => {},
    log: quiet,
  });
  const recovery = {
    getMaker: () => graph.maker, publish() {}, codexHistory: codexRuntime.codexHistory, log: quiet,
    resolveVerifiedWindow: () => 200_000, resolveHandoffWindow: async () => 200_000,
  };
  const queue = createInputQueue({
    getMaker: () => graph.maker,
    pendingHandoff,
    isContextRecoveryOpen: () => true,
    createContextRecoveryRollover: (runtime: Parameters<typeof createHostContextRecoveryRollover>[1]) =>
      createHostContextRecoveryRollover({ ...recovery, persistMessage, pendingHandoff } as never, runtime),
    hub: {
      publish: (event: Record<string, unknown>) => {
        events.push(event);
        notifyEventWaiters();
      },
    },
    getOwner: getCurrentDbClientSnapshot,
    readSession: (id: string) => getSessionRowSnapshotStrict(id),
    admitLocalRoute: async (opts: { id?: string; agentKind?: string; model?: string }) => {
      if (opts.id && (opts.agentKind === 'codex' || opts.agentKind === 'claude-code')) {
        await graph.checkTurnProvider({
          id: opts.id,
          agentKind: opts.agentKind,
          model: opts.model ?? '',
          agentDeviceId: null,
          remoteHostId: null,
          sdkSessionId: '',
        } as never);
      }
    },
    sent() {},
    checkTurnProvider: (session: Parameters<typeof graph.checkTurnProvider>[0]) => graph.checkTurnProvider(session),
    assertProviderExecutionSupported,
    providerGroupSend: groupStore.execution.send,
    markStarted: (...args: Parameters<typeof markSessionTurnStartedDurable>) => markSessionTurnStartedDurable(...args),
    markEnded: (...args: Parameters<typeof markSessionTurnEndedDurable>) => markSessionTurnEndedDurable(...args),
    persistMessage,
  });
  t.after(async () => { await queue.dispose(); });

  const usageService = createHostUsageService({
    current: () => activeOwnerScopeKey() === OWNER,
    assertCurrent: () => {},
    refuseWhileHeld: () => {},
    isProfileHeld: () => held,
    emitScoped: () => {},
    usage: {
      claude: config.claudeNative,
      codexRateLimits: {
        readRateLimits: (providerId?: string) => graph.maker.readAgentAccountRateLimits('codex', providerId),
      },
    } as never,
  });

  const ownerServices = {
    profileDir: profile,
    serverApi: {} as never,
    sessionControlAdmission: {
      current: () => (authorityLost ? null : admissionLease),
      issue: () => admissionLease,
      assertCurrent() { admissionLease.assertCurrent(); },
    } as never,
    taskWriteAdmission,
    profileHolds,
    profileWritableListeners,
    hostLog: { warn() {}, info() {}, error() {} } as never,
    inputQueue: {
      isHeldForDesktop: () => held,
      isTurnRunning: (id: string) => queue.isTurnRunning(id),
      isTurnRecovering: () => false,
      orcaCoordinator: () => queue.orcaCoordinator(),
    },
    eventHub,
    agentGraph: graph as never,
    account: { authenticated: true, realm: 'cloud' },
    ownerConfirmations: null as never,
    captureOwnerCredentials: () => null,
    listProviders: async () => ({ providers: await config.publicViews() }),
    currentGateway: () => null as never,
    runtime: { owner: OWNER } as never,
    layout: { version: '1' },
    currentDeviceId: 'here',
    providerConfig: config as never,
  } as unknown as HostProviderGroupOwnerServices;

  const accountPorts = createHostProviderGroupAccountPorts({
    services: ownerServices,
    remoteProviderAccess: () => ({ isRemoteProviderInvocationAllowed: () => false }),
    remoteModelAccess: () => ({ allows: () => false }),
  });

  const groupOwner = wireHostProviderGroupOwner(ownerServices, groupStore, {
    ...accountPorts,
    codexRuntime: () => codexRuntime as never,
    fastPolicies: () => codexRuntime.fastPolicies,
    nativeHistoryLink: () => null,
    deviceLink: () => null,
    isProfileHeld: () => held,
    isMakerTurnRunning: (sessionId: string) => graph.maker.getSession(sessionId)?.isTurnRunning?.() === true,
    isRemoteProviderInvocationAllowed: () => false,
    hostUsageService: () => usageService,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    executionGate: OPEN_EXECUTION_GATE,
  });
  t.after(async () => { await groupOwner.close(); });

  const runtimeSelectionPorts = createHostProviderGroupRuntimeSelectionPorts(groupStore, {
    owner: () => groupOwner,
    isProfileHeld: () => held,
    assertWritable: () => taskWriteAdmission.assertWritable(),
  });
  let beforeClearBinding: ((sessionId: string) => void | Promise<void>) | null = null;
  const clearWarnings: Array<{ message: string; meta?: unknown }> = [];

  const runtimeSelection = createHostRuntimeSelection({
    userDataDir: profile,
    ...runtimeSelectionPorts,
    clearProviderGroupBinding: async (sessionId, options) => {
      const hook = beforeClearBinding;
      beforeClearBinding = null;
      if (hook) await hook(sessionId);
      await runtimeSelectionPorts.clearProviderGroupBinding(sessionId, options);
    },
    getMaker: () => graph.maker,
    getMakerIfReady: () => graph.maker,
    publish: event => {
      events.push(event);
      notifyEventWaiters();
    },
    readOwnerStamp: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    createDbMessage: (sessionId, body) => persistMessage(sessionId, body as never),
    pendingHandoff,
    listProviderViews: () => config.currentViews(),
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: queue as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });
  const rollover = createHostContextRecoveryRollover({ ...recovery, persistMessage: async () => {}, pendingHandoff: { set() {}, readGeneration: () => 0 } } as never, {
    assertCurrent() {}, drainHistories: async () => {}, coordinator: { clearError() {} }, resetWireNotes() {}, noteRebuilt() {},
    behindDurableWrites: async (_id: string, _label: string, write: () => Promise<void>) => write(),
  } as never);

  assert.ok(groupOwner.providerGroup(), 'provider group owner bundle must open');

  const registerGroup = async (providerId: string) => {
    await groupStore.storage.groups.writeProviderGroup(providerId, {
      strategy: 'order',
      autoSwitch: false,
      members: [{ key: 'local', kind: 'local', providerId, agentDeviceId: null, limit: 4, weight: 1, paused: false }],
    });
  };

  const createSessionRow = async (id: string, agentKind: 'claude-code' | 'codex', providerId: string, model: string) => {
    await client.drizzle.insert(sessions).values({
      id,
      source: 'desktop',
      status: 'active',
      agentKind: agentKind === 'codex' ? 'codex' : 'cc',
      model,
      providerId,
      workingDir: project,
      agentDeviceId: null,
      createdAt: 1,
      updatedAt: 1,
    });
    setSessionProvider(id, providerId);
    t.after(() => clearSessionProvider(id));
  };

  const waitForTurnEnd = async (sessionId: string, beforeEvents: number) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const slice = events.slice(beforeEvents).filter(event => event.sessionId === sessionId);
      const terminal = slice.find(event => event.type === 'done' || event.type === 'error');
      const emptied = slice.find(event => event.type === 'queue_emptied');
      const failedReceipt = slice.find(event => event.type === 'input_receipt' && event.status === 'failed');
      const surfaced = slice.find(event => event.type === 'auto_resume_error_surfaced');
      const latestProj = [...slice].reverse().find(event => event.type === 'input_projection')?.projection as {
        turnInProgress?: boolean;
        error?: unknown;
        queueSnapshot?: { dispatchClientId?: string | null };
      } | undefined;
      const projErr = latestProj?.turnInProgress === false && Boolean(latestProj.error);
      const doneOrErr = Boolean(terminal || failedReceipt || surfaced || projErr);
      const settledEmpty = Boolean(emptied)
        && latestProj?.turnInProgress !== true
        && !latestProj?.queueSnapshot?.dispatchClientId;
      if ((doneOrErr || settledEmpty) && !queue.isTurnRunning(sessionId)) {
        await queue.drainHistories();
        const latest = events.slice(beforeEvents).filter(event => event.sessionId === sessionId);
        const done = latest.find(event => event.type === 'done');
        if (done) return done;
        const err = latest.find(event => event.type === 'error' || event.type === 'auto_resume_error_surfaced'
          || (event.type === 'input_receipt' && event.status === 'failed'));
        if (err) return { ...err, type: 'error' };
        const proj = [...latest].reverse().find(event => event.type === 'input_projection');
        const projError = (proj?.projection as { lastError?: unknown; error?: unknown } | undefined)?.error
          ?? (proj?.projection as { lastError?: unknown } | undefined)?.lastError;
        const errMsg = latest.find(event => event.type === 'message_created'
          && ((event.message as { role?: unknown } | undefined)?.role === 'error'));
        return { type: projError || errMsg ? 'error' : 'emptied', detail: projError ?? errMsg ?? latest };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for turn end on ${sessionId}: ${JSON.stringify(slice)}`);
      }
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          eventWaiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(remaining, 250));
        eventWaiters.add(finish);
      });
    }
  };

  const sendGroupTurn = async (sessionId: string, agentKind: 'claude-code' | 'codex', providerId: string, model: string, text = 'hello') => {
    const before = events.length;
    const row = (await client.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)))[0]!;
    const submitted = await queue.enqueue(sessionId, {
      clientId: `${sessionId}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      text,
      persistedContent: text,
      chatMessage: { role: 'user', content: text },
      workingDir: project,
      model,
      effort: 'low',
      permissionMode: 'default',
      hostAcceptedAtMs: Date.now(),
      createOpts: {
        agentKind,
        workingDir: project,
        model,
        providerId,
        ...(row.sdkSessionId ? { resumeSessionId: row.sdkSessionId } : {}),
      },
    });
    if (submitted && typeof submitted === 'object' && 'accepted' in submitted && submitted.accepted === false) {
      return { submitted, terminal: null as Record<string, unknown> | null };
    }
    const terminal = await waitForTurnEnd(sessionId, before);
    return { submitted, terminal };
  };

  const writeClaudeHistory = (accountId: string, sdkSessionId: string) => {
    const dir = path.join(claudeDirOf(accountId), 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sdkSessionId}.jsonl`), [
      { type: 'user', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', parentUuid: null, message: { role: 'user', content: 'hello' } },
      { type: 'assistant', uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', parentUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    ].map(row => JSON.stringify({ ...row, sessionId: sdkSessionId, isSidechain: false, cwd: project, timestamp: '2026-01-01T00:00:00.000Z' })).join('\n') + '\n');
  };

  const writeCodexRollout = (homeDir: string, threadId: string) => {
    const dir = path.join(homeDir, 'sessions', '2026', '12', '27');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-12-27T00-00-00-${threadId}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', timestamp: '2026-12-27T00:00:00Z', payload: { id: threadId, source: 'cli', cwd: project } })}\n`);
  };

  const recordPersistedHistory = async (sessionId: string, sdkSessionId: string) => {
    await client.drizzle.update(sessions).set({ sdkSessionId, contextTokens: 4_000 }).where(eq(sessions.id, sessionId));
    await client.drizzle.insert(messages).values((['user', 'assistant'] as const).map((role, index) => ({
      id: `${sessionId}-${role}-${index}-${Date.now()}`,
      clientId: `${sessionId}-${role}-${index}-${Date.now()}`,
      sessionId,
      role,
      content: JSON.stringify(`First ${role} message`),
      createdAt: index + 1,
    })));
  };

  const readLog = (file: string, kind: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    .filter((entry: { kind: string }) => entry.kind === kind);
  const claudeLaunches = (): Array<{ pid: number; configDir: string; resume: string | null }> => readLog(claudeLog, 'launch');

  const claudeAccountOf = (entry: { configDir: string }): string => (entry.configDir === ''
    ? MAIN
    : ids.find(id => id !== 'default' && claudeDirOf(id) === entry.configDir) ?? entry.configDir);
  const claudeLaunchedAccounts = () => claudeLaunches().map(claudeAccountOf);

  const codexLaunches = (): Array<{ pid: number; home: string; token: string | null; method: string; resumed: string | null }> => readLog(codexLog, 'launch');

  const codexAccountOf = (token: string | null) => {
    const payload = token ? JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) : { fake: { id: 'none' } };
    return payload.fake.id === 'default' ? MAIN : payload.fake.id as string;
  };
  const codexLaunchedAccounts = () => codexLaunches().map(entry => codexAccountOf(entry.token));
  const receivedBy = (text: string, earlier = 'First user message') => [
    ...readLog(claudeLog, 'message').map((entry: { configDir: string; content: string }) => ({ account: claudeAccountOf(entry), content: entry.content })),
    ...readLog(codexLog, 'message').map((entry: { token: string | null; content: string }) => ({ account: codexAccountOf(entry.token), content: entry.content })),
  ].filter(entry => entry.content.replace(/["}\]]+$/, '').endsWith(text))
    .map(entry => [entry.account, entry.content.includes(earlier) ? 'with the conversation' : 'message only']);

  const readBindingsDisk = () => {
    const localPath = ownerScopedUserDataPath('provider-group-bindings.json');
    const remotePath = ownerScopedUserDataPath('provider-group-remote-bindings.json');
    return {
      local: fs.existsSync(localPath) ? fs.readFileSync(localPath, 'utf8') : null,
      remote: fs.existsSync(remotePath) ? fs.readFileSync(remotePath, 'utf8') : null,
    };
  };

  const setHeld = (next: boolean) => {
    held = next;
    if (next) {
      holds += 1;
      queue.holdForDesktop('Profile held for desktop');
    } else {
      queue.releaseDesktopHold();
    }
    profileHolds.notify();
  };

  const releaseHeld = async () => {
    assert.equal(await profileHolds.mayRelease(), true);
    assert.equal(await queue.releaseDesktopHold(), true);
    held = false;
    for (const listener of [...profileWritableListeners]) listener();
    groupOwner.sync();
  };

  const setAuthorityLost = (next: boolean) => {
    authorityLost = next;
    profileHolds.notify();
  };

  const writeRemoteBindingResidue = (sessionId: string, providerId: string, groupDeviceId = 'peer-residue') => {
    const remotePath = ownerScopedUserDataPath('provider-group-remote-bindings.json');
    const existing = fs.existsSync(remotePath) ? JSON.parse(fs.readFileSync(remotePath, 'utf8')) : { version: 1, sessions: {} };
    existing.sessions ??= {};
    existing.sessions[sessionId] = {
      providerId,
      memberKey: `device:${groupDeviceId}:${providerId}`,
      groupDeviceId,
      at: Date.now(),
    };
    fs.mkdirSync(path.dirname(remotePath), { recursive: true });
    fs.writeFileSync(remotePath, JSON.stringify(existing, null, 2));
  };

  return {
    root, home, profile, project, client, config, credentials, graph, groupStore, groupOwner, profileHolds,
    isProviderGroupTask, assertProviderExecutionSupported, runtimeSelectionPorts,
    queue, rollover, runtimeSelection, clearWarnings,
    registerGroup, createSessionRow, sendGroupTurn, setClaudeAccount, setCodexAccount,
    claudeDirOf, codexDirOf, claudeLaunches, claudeLaunchedAccounts, codexLaunches, codexLaunchedAccounts, receivedBy,
    writeClaudeHistory, writeCodexRollout, recordPersistedHistory,
    readBindingsDisk, setHeld, releaseHeld, setAuthorityLost,
    setBeforeClearBinding(fn: ((sessionId: string) => void | Promise<void>) | null) { beforeClearBinding = fn; },
    writeRemoteBindingResidue,
  };
}

test('1. provider group selects extra Claude account (pool & standalone) and passes exact CLAUDE_CONFIG_DIR to process', unix, async t => {
  const f = await createJointFixture(t);
  await f.registerGroup('anthropic');
  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: account.id === 'default' })),
  }));
  await f.createSessionRow('grp-claude-pool', 'claude-code', 'anthropic', CLAUDE_MODEL);

  const first = await f.sendGroupTurn('grp-claude-pool', 'claude-code', 'anthropic', CLAUDE_MODEL);
  assert.equal(first.terminal?.type, 'done', `unexpected first terminal: ${JSON.stringify(first.terminal)}`);
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-claude-pool')?.memberKey, 'local');
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
  assert.equal(f.claudeLaunches()[0]!.configDir, f.claudeDirOf(SECOND));
  assert.equal(readAccountBinding('task:grp-claude-pool', 'anthropic')?.accountId, SECOND);

  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: false })),
  }));
  const standaloneId = await createSubscriptionProvider('anthropic', THIRD, 'Claude Third', () => 'aaaaaaaa');
  await f.registerGroup(standaloneId);
  await f.createSessionRow('grp-claude-standalone', 'claude-code', standaloneId, CLAUDE_MODEL);

  const second = await f.sendGroupTurn('grp-claude-standalone', 'claude-code', standaloneId, CLAUDE_MODEL);
  assert.equal(second.terminal?.type, 'done');
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-claude-standalone')?.memberKey, 'local');
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND, THIRD]);
  assert.equal(f.claudeLaunches()[1]!.configDir, f.claudeDirOf(THIRD));
  assert.equal(readAccountBinding('task:grp-claude-standalone', 'anthropic')?.accountId, THIRD);
});

test('2. provider group selects extra ChatGPT account (pool & standalone) and passes exact CODEX_HOME and token to process', unix, async t => {
  const f = await createJointFixture(t);
  await f.registerGroup('openai');
  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: account.id === 'default' })),
  }));
  await f.createSessionRow('grp-codex-pool', 'codex', 'openai', CODEX_MODEL);

  const first = await f.sendGroupTurn('grp-codex-pool', 'codex', 'openai', CODEX_MODEL);
  assert.equal(first.terminal?.type, 'done', `test2 first=${JSON.stringify(first.terminal)}`);
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-codex-pool')?.memberKey, 'local');
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND]);
  assert.equal(f.codexLaunches()[0]!.home, f.codexDirOf(SECOND));
  assert.equal(readAccountBinding('task:grp-codex-pool', 'openai')?.accountId, SECOND);

  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: false })),
  }));
  const standaloneId = await createSubscriptionProvider('openai', THIRD, 'ChatGPT Third', () => 'bbbbbbbb');
  await f.registerGroup(standaloneId);
  await f.createSessionRow('grp-codex-standalone', 'codex', standaloneId, CODEX_MODEL);

  const second = await f.sendGroupTurn('grp-codex-standalone', 'codex', standaloneId, CODEX_MODEL);
  assert.equal(second.terminal?.type, 'done');
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-codex-standalone')?.memberKey, 'local');
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND, THIRD]);
  assert.equal(f.codexLaunches()[1]!.home, f.codexDirOf(THIRD));
  assert.equal(readAccountBinding('task:grp-codex-standalone', 'openai')?.accountId, THIRD);
});

test('3. switching a group Claude task to another extra account closes the old process and restarts with the new CLAUDE_CONFIG_DIR', unix, async t => {
  const f = await createJointFixture(t);
  const work2 = await createSubscriptionProvider('anthropic', SECOND, 'Work 2', () => '11111111');
  const work3 = await createSubscriptionProvider('anthropic', THIRD, 'Work 3', () => '22222222');
  await f.registerGroup(work2);
  await f.registerGroup(work3);
  await f.createSessionRow('grp-claude-switch', 'claude-code', work2, CLAUDE_MODEL);

  const turn1 = await f.sendGroupTurn('grp-claude-switch', 'claude-code', work2, CLAUDE_MODEL, 'turn 1');
  assert.equal(turn1.terminal?.type, 'done');
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
  const live1 = f.graph.maker.getSession('grp-claude-switch');
  assert.ok(live1?.sdkSessionId, 'live Claude session should exist after turn 1');
  const pid1 = f.claudeLaunches()[0]!.pid;
  f.writeClaudeHistory(SECOND, live1.sdkSessionId);
  await f.recordPersistedHistory('grp-claude-switch', live1.sdkSessionId);

  await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-claude-switch', null);
  await f.client.drizzle.update(sessions).set({ providerId: work3 }).where(eq(sessions.id, 'grp-claude-switch'));
  setSessionProvider('grp-claude-switch', work3);
  await f.rollover.prepareUnhealthySession('grp-claude-switch', 'switch-claude-account');

  const turn2 = await f.sendGroupTurn('grp-claude-switch', 'claude-code', work3, CLAUDE_MODEL, 'turn 2');
  assert.equal(turn2.terminal?.type, 'done', `test3 turn2=${JSON.stringify(turn2.terminal)}`);
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND, THIRD]);
  assert.equal(f.claudeLaunches()[1]!.configDir, f.claudeDirOf(THIRD));
  assert.notEqual(f.claudeLaunches()[1]!.pid, pid1, 'account switch must start a new Claude process');
  assert.equal(readAccountBinding('task:grp-claude-switch', 'anthropic')?.accountId, THIRD);
});

test('4. switching a group ChatGPT task to another extra account closes the old process and restarts with the new CODEX_HOME and token', unix, async t => {
  const f = await createJointFixture(t);
  const work2 = await createSubscriptionProvider('openai', SECOND, 'Codex 2', () => '33333333');
  const work3 = await createSubscriptionProvider('openai', THIRD, 'Codex 3', () => '44444444');
  await f.registerGroup(work2);
  await f.registerGroup(work3);
  await f.createSessionRow('grp-codex-switch', 'codex', work2, CODEX_MODEL);

  const turn1 = await f.sendGroupTurn('grp-codex-switch', 'codex', work2, CODEX_MODEL, 'turn 1');
  assert.equal(turn1.terminal?.type, 'done');
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND]);
  const live1 = f.graph.maker.getSession('grp-codex-switch');
  assert.ok(live1?.sdkSessionId, 'live Codex session should exist after turn 1');
  const pid1 = f.codexLaunches()[0]!.pid;
  f.writeCodexRollout(f.codexDirOf(SECOND), live1.sdkSessionId);
  await f.recordPersistedHistory('grp-codex-switch', live1.sdkSessionId);

  await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-codex-switch', null);
  await f.client.drizzle.update(sessions).set({ providerId: work3 }).where(eq(sessions.id, 'grp-codex-switch'));
  setSessionProvider('grp-codex-switch', work3);
  await f.rollover.prepareUnhealthySession('grp-codex-switch', 'switch-codex-account');

  const turn2 = await f.sendGroupTurn('grp-codex-switch', 'codex', work3, CODEX_MODEL, 'turn 2');
  assert.equal(turn2.terminal?.type, 'done');
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND, THIRD]);
  assert.equal(f.codexLaunches()[1]!.home, f.codexDirOf(THIRD));
  assert.notEqual(f.codexLaunches()[1]!.pid, pid1, 'account switch must start a new Codex process');
  assert.equal(readAccountBinding('task:grp-codex-switch', 'openai')?.accountId, THIRD);
});

test('5. a paused, signed-out or removed extra account is explicitly refused while its connection has no other account open', unix, async t => {
  const f = await createJointFixture(t, { claude: { [THIRD]: { signedIn: false } } });
  await f.registerGroup('anthropic');
  await f.registerGroup('openai');

  await writeAccountBindings(['task:grp-claude-inv'], 'anthropic', SECOND);
  await f.createSessionRow('grp-claude-inv', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const c1 = await f.sendGroupTurn('grp-claude-inv', 'claude-code', 'anthropic', CLAUDE_MODEL, 'turn 1');
  assert.equal(c1.terminal?.type, 'done');
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);

  await openOnly('anthropic');
  const c2Live = await f.sendGroupTurn('grp-claude-inv', 'claude-code', 'anthropic', CLAUDE_MODEL, 'turn 2 live');
  assert.equal(c2Live.terminal?.type ?? 'rejected', c2Live.terminal ? 'error' : 'rejected', `test5 c2Live=${JSON.stringify(c2Live.terminal)}`);
  if (c2Live.terminal) assert.match(JSON.stringify(c2Live.terminal), /No subscription account is available/);

  await f.graph.maker.closeSession('grp-claude-inv');
  f.queue.orcaCoordinator().clearSession('grp-claude-inv');
  const c3Restart = await f.sendGroupTurn('grp-claude-inv', 'claude-code', 'anthropic', CLAUDE_MODEL, 'turn 3 restart');
  assert.equal(c3Restart.terminal?.type ?? 'rejected', c3Restart.terminal ? 'error' : 'rejected', `test5 c3Restart=${JSON.stringify(c3Restart.terminal)}`);
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND], 'paused extra Claude account must never fall back to primary');

  await openOnly('anthropic', THIRD);
  await writeAccountBindings(['task:grp-claude-signedout'], 'anthropic', THIRD);
  await f.createSessionRow('grp-claude-signedout', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const c4SignedOut = await f.sendGroupTurn('grp-claude-signedout', 'claude-code', 'anthropic', CLAUDE_MODEL, 'signed out');
  assert.equal(c4SignedOut.terminal?.type ?? 'rejected', c4SignedOut.terminal ? 'error' : 'rejected', `test5 c4SignedOut=${JSON.stringify(c4SignedOut.terminal)}`);
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND], 'signed-out extra Claude account must never fall back to primary');

  await writeAccountBindings(['task:grp-codex-inv'], 'openai', SECOND);
  await f.createSessionRow('grp-codex-inv', 'codex', 'openai', CODEX_MODEL);
  const o1 = await f.sendGroupTurn('grp-codex-inv', 'codex', 'openai', CODEX_MODEL, 'turn 1');
  assert.equal(o1.terminal?.type, 'done', `test5 o1=${JSON.stringify(o1.terminal)}`);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND]);

  await openOnly('openai');
  await f.graph.maker.closeSession('grp-codex-inv');
  f.queue.orcaCoordinator().clearSession('grp-codex-inv');
  const o2Paused = await f.sendGroupTurn('grp-codex-inv', 'codex', 'openai', CODEX_MODEL, 'turn 2 paused');
  assert.equal(o2Paused.terminal?.type ?? 'rejected', o2Paused.terminal ? 'error' : 'rejected', `test5 o2Paused=${JSON.stringify(o2Paused.terminal)}`);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND], 'paused extra ChatGPT account must never fall back to primary');

  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.filter(account => account.id !== SECOND),
  }));
  f.queue.orcaCoordinator().clearSession('grp-codex-inv');
  const o3Removed = await f.sendGroupTurn('grp-codex-inv', 'codex', 'openai', CODEX_MODEL, 'turn 3 removed');
  assert.equal(o3Removed.terminal?.type ?? 'rejected', o3Removed.terminal ? 'error' : 'rejected', `test5 o3Removed=${JSON.stringify(o3Removed.terminal)}`);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND], 'removed extra ChatGPT account must never fall back to primary');
});

test('5b. a group task whose extra account is paused, signed out or removed goes on with its conversation on another account of the same connection', unix, async t => {
  for (const [kind, agentKind, model] of [['anthropic', 'claude-code', CLAUDE_MODEL], ['openai', 'codex', CODEX_MODEL]] as const) {
    for (const reason of ['paused', 'signed out', 'removed'] as const) {
      await t.test(`${agentKind}: ${reason}`, async st => {
        const f = await createJointFixture(st);
        const id = `grp-moves-${agentKind}`;
        await f.registerGroup(kind);
        await updatePool(kind, pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: account.id === THIRD })) }));
        await writeAccountBindings([`task:${id}`], kind, SECOND);
        await f.createSessionRow(id, agentKind, kind, model);
        const before = await f.sendGroupTurn(id, agentKind, kind, model, 'before the change');
        assert.equal(before.terminal?.type, 'done', JSON.stringify(before.terminal));
        await f.recordPersistedHistory(id, f.graph.maker.getSession(id)!.sdkSessionId!);

        if (reason === 'signed out') {
          (kind === 'anthropic' ? f.setClaudeAccount : f.setCodexAccount)(SECOND, { signedIn: false });
          await f.graph.maker.closeSession(id);
          const noticed = await f.sendGroupTurn(id, agentKind, kind, model, 'the login is gone');
          assert.match(JSON.stringify(noticed.terminal), /"error".*(Not logged in|401 Unauthorized)/);
          assert.deepEqual(f.receivedBy('the login is gone'), []);
        } else {
          await updatePool(kind, pool => ({ ...pool, accounts: reason === 'removed' ? pool.accounts.filter(account => account.id !== SECOND)
            : pool.accounts.map(account => ({ ...account, paused: account.id !== 'default' })) }));
        }
        const after = await f.sendGroupTurn(id, agentKind, kind, model, 'after the change');
        assert.equal(after.terminal?.type, 'done', JSON.stringify(after.terminal));
        assert.deepEqual([f.receivedBy('before the change'), f.receivedBy('after the change')],
          [[[SECOND, 'message only']], [[MAIN, 'with the conversation']]]);
        assert.equal(readAccountBinding(`task:${id}`, kind)?.accountId, 'default');
      });
    }
  }
});

test('5c. a task whose account is down to the kept-back quota, or cannot show its quota, sends nothing until another account has enough, then goes on there with its conversation', unix, async t => {
  for (const [kind, agentKind, model, refusals] of [
    ['anthropic', 'claude-code', CLAUDE_MODEL, [/belowReserve|REMOTE_AGENT_GROUP_UNAVAILABLE/, /quotaUnreadable/]],
    ['openai', 'codex', CODEX_MODEL, [/belowReserve|REMOTE_AGENT_GROUP_UNAVAILABLE/, /belowReserve|quotaUnreadable|REMOTE_AGENT_GROUP_UNAVAILABLE/]],
  ] as const) for (const [index, usedPercent] of [96, null].entries()) for (const chosenByUser of [false, true]) {
    await t.test(`${agentKind}: ${usedPercent === null ? 'quota unreadable' : 'at the reserve'}, account chosen by ${chosenByUser ? 'the user' : 'Cindy'}`, async st => {
      const refusal = refusals[index]!;
      const f = await createJointFixture(st, { [kind === 'openai' ? 'codex' : 'claude']: {
        default: { usedPercent: 10 }, [SECOND]: { usedPercent }, [THIRD]: { usedPercent: 97 } } });
      const id = `grp-reserve-${agentKind}`;
      const send = (text: string) => f.sendGroupTurn(id, agentKind, kind, model, text);
      await f.registerGroup(kind);
      await openOnly(kind, SECOND, THIRD);
      await writeAccountBindings([`task:${id}`], kind, SECOND);
      await f.createSessionRow(id, agentKind, kind, model);
      assert.equal((await send('before the reserve')).terminal?.type, 'done');
      await f.recordPersistedHistory(id, f.graph.maker.getSession(id)!.sdkSessionId!);

      const candidate = { agentKind: agentKind === 'codex' ? 'codex' as const : 'cc' as const, providerId: kind, model, accountId: SECOND };
      writeModelGroupsConfig({ autoReservePercent: { [autoRouteIdForProviderReserve(kind)!]: 5 },
        routes: chosenByUser ? [{ id: 'mine', name: 'Mine', strategy: 'order', reservePercent: 5, candidates: [candidate] }] : [] });
      if (chosenByUser) assert.equal(bindModelGroupSession(id, { type: 'route', id: 'mine' }, modelGroupCandidateKey(candidate)), true);
      const refused = await send('nowhere to go');
      assert.match(JSON.stringify(refused), refusal);
      assert.deepEqual([f.receivedBy('nowhere to go'), readAccountBinding(`task:${id}`, kind)?.accountId], [[], SECOND]);

      await openOnly(kind, 'default', SECOND, THIRD);
      const after = await send('one has enough');
      if (chosenByUser) assert.match(JSON.stringify(after), refusal);
      else assert.equal(after.terminal?.type, 'done', JSON.stringify(after.terminal));
      assert.deepEqual([f.receivedBy('one has enough'), readAccountBinding(`task:${id}`, kind)?.accountId],
        chosenByUser ? [[], SECOND] : [[[MAIN, 'with the conversation']], 'default']);
    });
  }
});

test('6. mixed OpenAI pool with an API key member never secretly falls back to the primary ChatGPT subscription account', unix, async t => {
  await t.test('all subscription accounts paused with API key member fails explicitly with REMOTE_AGENT_GROUP_UNAVAILABLE and restored primary still refuses mixed pool', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('openai');
    await createCustomProvider({
      id: 'work-key',
      name: 'Work API Key',
      auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } },
    } as never);
    f.config.mutationSecrets.writeKey('work-key', 'codex', 'fake-test-key-mixed-pool');
    await f.config.list();
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key' }], () => {});

    await updatePool('openai', pool => ({
      ...pool,
      accounts: pool.accounts.map(account => ({ ...account, paused: true })),
    }));
    await f.createSessionRow('grp-mixed-apikey-only', 'codex', 'openai', CODEX_MODEL);
    assert.equal(isMixedOpenAiPoolRoute('grp-mixed-apikey-only', 'openai', null), true);

    const apiKeyAttempt = await f.sendGroupTurn('grp-mixed-apikey-only', 'codex', 'openai', CODEX_MODEL, 'api key member');
    assert.equal(apiKeyAttempt.terminal?.type, 'error');
    assert.match(JSON.stringify(apiKeyAttempt.terminal), /REMOTE_AGENT_GROUP_UNAVAILABLE/i);
    assert.equal(readAccountBinding('task:grp-mixed-apikey-only', 'openai'), undefined,
      'paused subscription accounts must not bind the task to primary or any subscription account');
    assert.deepEqual(f.codexLaunchedAccounts(), [], 'paused subscription pool with API key member must never launch any Codex account');
    const pausedProjection = f.queue.projection('grp-mixed-apikey-only');
    assert.equal(pausedProjection.turnInProgress, false);
    assert.equal(pausedProjection.queueSnapshot?.dispatchClientId ?? null, null);
    assert.match(String(pausedProjection.error ?? ''), /REMOTE_AGENT_GROUP_UNAVAILABLE/i,
      `failed paused-pool turn must surface REMOTE_AGENT_GROUP_UNAVAILABLE on projection rather than staying stuck without a result: ${JSON.stringify(pausedProjection)}`);

    await updatePool('openai', pool => ({
      ...pool,
      accounts: pool.accounts.map(account => ({ ...account, paused: false })),
    }));
    await f.createSessionRow('grp-mixed-with-healthy-primary', 'codex', 'openai', CODEX_MODEL);
    assert.equal(isMixedOpenAiPoolRoute('grp-mixed-with-healthy-primary', 'openai', null), true);

    const mixedAttempt = await f.sendGroupTurn('grp-mixed-with-healthy-primary', 'codex', 'openai', CODEX_MODEL, 'mixed pool');
    assert.equal(mixedAttempt.terminal?.type ?? 'rejected', mixedAttempt.terminal ? 'error' : 'rejected');
    assert.match(JSON.stringify(mixedAttempt), /API key members|UNSUPPORTED_CAPABILITY/i);
    assert.deepEqual(f.codexLaunchedAccounts(), [], 'mixed pool must never secretly launch primary ChatGPT account');
  });

  await t.test('unpaused subscription accounts unavailable (quota exhausted) still keep model listed, pick work-key, and fail with UNSUPPORTED_CAPABILITY', async st => {
    const fLimited = await createJointFixture(st, {
      codex: {
        default: { usedPercent: 100 },
        [SECOND]: { usedPercent: 100 },
        [THIRD]: { usedPercent: 100 },
      },
    });
    await fLimited.registerGroup('openai');
    await createCustomProvider({
      id: 'work-key',
      name: 'Work API Key',
      auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } },
    } as never);
    fLimited.config.mutationSecrets.writeKey('work-key', 'codex', 'fake-test-key-mixed-pool-limited');
    await fLimited.config.list();
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key' }], () => {});

    await fLimited.createSessionRow('grp-mixed-apikey-limited', 'codex', 'openai', CODEX_MODEL);
    assert.equal(isMixedOpenAiPoolRoute('grp-mixed-apikey-limited', 'openai', null), true);

    const limitedAttempt = await fLimited.sendGroupTurn('grp-mixed-apikey-limited', 'codex', 'openai', CODEX_MODEL, 'api key member when subscriptions exhausted');
    assert.equal(limitedAttempt.terminal?.type ?? 'rejected', limitedAttempt.terminal ? 'error' : 'rejected');
    assert.match(JSON.stringify(limitedAttempt), /API key members|UNSUPPORTED_CAPABILITY/i);
    assert.equal(apiKeyPoolMember(readAccountBinding('task:grp-mixed-apikey-limited', 'openai')?.accountId ?? '')?.connectionId, 'work-key',
      'group mixed-pool allocator must select work-key API key member rather than falling back to a subscription account');
    assert.deepEqual(fLimited.codexLaunchedAccounts(), [], 'API key member in mixed pool must never launch primary ChatGPT account');
  });
});

test('7. unbound primary account (#26730) is never picked or launched as fallback and group skips it for a bound extra account', unix, async t => {
  const f = await createJointFixture(t, { bindDefault: { anthropic: false, openai: false } });
  await f.registerGroup('openai');
  await f.registerGroup('anthropic');

  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== 'default' })),
  }));
  await f.createSessionRow('grp-codex-unbound-only', 'codex', 'openai', CODEX_MODEL);
  const codexRefused = await f.sendGroupTurn('grp-codex-unbound-only', 'codex', 'openai', CODEX_MODEL, 'unbound default codex');
  assert.equal(codexRefused.terminal?.type ?? 'rejected', codexRefused.terminal ? 'error' : 'rejected',
    `test7 codexRefused=${JSON.stringify(codexRefused.terminal)}`);
  assert.equal(readAccountBinding('task:grp-codex-unbound-only', 'openai'), undefined,
    'unbound primary ChatGPT account must not be bound onto the task');
  assert.deepEqual(f.codexLaunchedAccounts(), [], 'unbound primary ChatGPT account must never be launched');

  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== 'default' })),
  }));
  await f.createSessionRow('grp-claude-unbound-only', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const claudeRefused = await f.sendGroupTurn('grp-claude-unbound-only', 'claude-code', 'anthropic', CLAUDE_MODEL, 'unbound default claude');
  assert.equal(claudeRefused.terminal?.type ?? 'rejected', claudeRefused.terminal ? 'error' : 'rejected',
    `test7 claudeRefused=${JSON.stringify(claudeRefused.terminal)}`);
  assert.equal(readAccountBinding('task:grp-claude-unbound-only', 'anthropic'), undefined,
    'unbound primary Claude account must not be bound onto the task');
  assert.deepEqual(f.claudeLaunchedAccounts(), [], 'unbound primary Claude account must never be launched');

  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: account.id === THIRD })),
  }));
  await f.createSessionRow('grp-codex-unbound-skip', 'codex', 'openai', CODEX_MODEL);
  const codexSkip = await f.sendGroupTurn('grp-codex-unbound-skip', 'codex', 'openai', CODEX_MODEL, 'skip unbound default codex');
  assert.equal(codexSkip.terminal?.type, 'done', `test7 codexSkip=${JSON.stringify(codexSkip.terminal)}`);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND], 'group must skip unbound primary ChatGPT account and launch bound extra account');
  assert.equal(f.codexLaunches()[0]!.home, f.codexDirOf(SECOND));
  assert.equal(readAccountBinding('task:grp-codex-unbound-skip', 'openai')?.accountId, SECOND);

  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => ({ ...account, paused: account.id === THIRD })),
  }));
  await f.createSessionRow('grp-claude-unbound-skip', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const claudeSkip = await f.sendGroupTurn('grp-claude-unbound-skip', 'claude-code', 'anthropic', CLAUDE_MODEL, 'skip unbound default claude');
  assert.equal(claudeSkip.terminal?.type, 'done', `test7 claudeSkip=${JSON.stringify(claudeSkip.terminal)}`);
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND], 'group must skip unbound primary Claude account and launch bound extra account');
  assert.equal(f.claudeLaunches()[0]!.configDir, f.claudeDirOf(SECOND));
  assert.equal(readAccountBinding('task:grp-claude-unbound-skip', 'anthropic')?.accountId, SECOND);
});

test('8. deleted API key connection (#26830) refuses bound tasks without primary fallback and succeeds after switching to a valid account', unix, async t => {
  const f = await createJointFixture(t);
  await createCustomProvider({
    id: 'merged-key',
    name: 'Merged API Key',
    auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } },
  } as never);
  f.config.mutationSecrets.writeKey('merged-key', 'codex', 'fake-test-key-deleted');
  await f.config.list();

  await placeSubscriptionAccount('openai', SECOND, 'merged-key');
  await saveApiKeyPoolMembers(
    'merged-key',
    [{ connectionId: 'merged-key' }, { connectionId: 'other-key' }],
    () => {},
    undefined,
    { 'grp-deleted-legacy-key': { source: 'openai', connectionId: 'merged-key' } },
  );
  const deletedKeyMemberId = apiKeyMemberForConnection('merged-key')!.id;
  await writeAccountBindings(['task:grp-deleted-apikey'], 'openai', deletedKeyMemberId, 'merged-key');

  await detachRemovedProviders(providerId => providerId === 'merged-key', () => {});
  await deleteCustomProvider('merged-key');
  await f.config.list();

  await f.registerGroup('openai');
  const work3 = await createSubscriptionProvider('openai', THIRD, 'Codex Recovery', () => '55555555');
  await f.config.list();
  await f.registerGroup(work3);

  await f.createSessionRow('grp-deleted-apikey', 'codex', 'openai', CODEX_MODEL);
  const directRefused = await f.sendGroupTurn('grp-deleted-apikey', 'codex', 'openai', CODEX_MODEL, 'deleted api key binding');
  assert.equal(directRefused.terminal?.type ?? 'rejected', directRefused.terminal ? 'error' : 'rejected',
    `test8 directRefused=${JSON.stringify(directRefused.terminal)}`);
  assert.match(JSON.stringify(directRefused), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/i);

  await f.createSessionRow('grp-deleted-legacy-key', 'codex', 'openai', CODEX_MODEL);
  const legacyRefused = await f.sendGroupTurn('grp-deleted-legacy-key', 'codex', 'openai', CODEX_MODEL, 'deleted legacy api key binding');
  assert.equal(legacyRefused.terminal?.type ?? 'rejected', legacyRefused.terminal ? 'error' : 'rejected',
    `test8 legacyRefused=${JSON.stringify(legacyRefused.terminal)}`);
  assert.match(JSON.stringify(legacyRefused), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/i);
  assert.deepEqual(f.codexLaunchedAccounts(), [], 'deleted API key bindings must never fall back to primary ChatGPT account');

  await writeAccountBindings(['task:grp-deleted-apikey'], 'openai', THIRD);
  await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-deleted-apikey', null);
  const directRecovered = await f.sendGroupTurn('grp-deleted-apikey', 'codex', 'openai', CODEX_MODEL, 'recovered on third account');
  assert.equal(directRecovered.terminal?.type, 'done', `test8 directRecovered=${JSON.stringify(directRecovered.terminal)}`);

  await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-deleted-legacy-key', null);
  await f.client.drizzle.update(sessions).set({ providerId: work3 }).where(eq(sessions.id, 'grp-deleted-legacy-key'));
  setSessionProvider('grp-deleted-legacy-key', work3);
  const legacyRecovered = await f.sendGroupTurn('grp-deleted-legacy-key', 'codex', work3, CODEX_MODEL, 'recovered on standalone group');
  assert.equal(legacyRecovered.terminal?.type, 'done', `test8 legacyRecovered=${JSON.stringify(legacyRecovered.terminal)}`);

  assert.deepEqual(f.codexLaunchedAccounts(), [THIRD, THIRD], 'recovered tasks must run on the selected extra account with zero primary launches');
  assert.equal(f.codexLaunches()[0]!.home, f.codexDirOf(THIRD));
  assert.equal(f.codexLaunches()[1]!.home, f.codexDirOf(THIRD));
});

test('8b. deleting the API key a task uses refuses its new and resumed turns while the pool still has another key and ChatGPT accounts', unix, async t => {
  const f = await createJointFixture(t);
  const keys = ['key-1', 'key-2'];
  for (const id of keys) {
    await createCustomProvider({ id, name: id, auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } } } as never);
    f.config.mutationSecrets.writeKey(id, 'codex', `fake-test-key-${id}`);
  }
  await saveApiKeyPoolMembers('openai', keys.map(connectionId => ({ connectionId })), () => {}, undefined,
    { 'older-task': { source: 'openai', connectionId: 'key-1' } });
  const used = apiKeyMemberForConnection('key-1')!.id;
  await writeAccountBindings(['task:new-task', 'task:resumed-task', 'native:resumed-thread'], 'openai', used);
  await detachRemovedProviders(providerId => providerId === 'key-1', () => {});
  await deleteCustomProvider('key-1');
  await f.config.list();

  for (const id of ['new-task', 'resumed-task', 'older-task']) {
    await f.createSessionRow(id, 'codex', 'openai', CODEX_MODEL);
    if (id === 'resumed-task') await f.recordPersistedHistory(id, 'resumed-thread');
    assert.equal(isMixedOpenAiPoolRoute(id, 'openai', null), true);
    for (const text of ['first try', 'second try'])
      assert.match(JSON.stringify(await f.sendGroupTurn(id, 'codex', 'openai', CODEX_MODEL, text)), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/, id);
    assert.equal(readAccountBinding(`task:${id}`, 'openai')?.accountId, id === 'older-task' ? undefined : used, id);
  }
  assert.deepEqual(f.codexLaunchedAccounts(), []);
});

test('9. #26606 production group-storage wiring refuses deleted custom providers, admits configured groups and active bindings, and routes mixed pools without primary fallback', unix, async t => {
  const f = await createJointFixture(t);
  const unwiredHost = createHostProviderGroupHost();
  const unwiredCheckTurnProvider = createTurnProviderCheck({
    listProviderViews: f.config.currentViews,
    isGroupTask: () => false,
  });

  await createCustomProvider({
    id: 'gone-custom-26606',
    name: 'Gone Custom Provider',
    auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } },
  } as never);
  f.config.mutationSecrets.writeKey('gone-custom-26606', 'codex', 'fake-test-key-gone-custom');
  await f.config.list();
  await f.createSessionRow('non-group-deleted-provider', 'codex', 'gone-custom-26606', CODEX_MODEL);
  await deleteCustomProvider('gone-custom-26606');
  await f.config.list();

  assert.equal(f.isProviderGroupTask('non-group-deleted-provider', 'gone-custom-26606', null), false);
  await assert.rejects(
    f.graph.checkTurnProvider({
      id: 'non-group-deleted-provider',
      agentKind: 'codex',
      model: CODEX_MODEL,
      agentDeviceId: null,
      remoteHostId: null,
      sdkSessionId: '',
    } as never),
    /MODEL_SELECTION_UNAVAILABLE/,
  );
  const deletedProviderAttempt = await f.sendGroupTurn(
    'non-group-deleted-provider',
    'codex',
    'gone-custom-26606',
    CODEX_MODEL,
    'send to deleted custom provider',
  );
  assert.equal(deletedProviderAttempt.terminal?.type ?? 'rejected', deletedProviderAttempt.terminal ? 'error' : 'rejected',
    `test9 deletedProviderAttempt=${JSON.stringify(deletedProviderAttempt.terminal)}`);
  assert.match(JSON.stringify(deletedProviderAttempt), /MODEL_SELECTION_UNAVAILABLE/);
  assert.deepEqual(f.codexLaunchedAccounts(), [], 'deleted custom provider must be refused before launching any CLI');

  const work2 = await createSubscriptionProvider('openai', SECOND, 'Codex Group 26606', () => '66666666');
  await f.config.list();
  await f.registerGroup(work2);
  assert.equal(f.isProviderGroupTask('grp-26606-ok', work2, null), true, 'production group storage must recognize configured groups');
  assert.doesNotThrow(() => f.assertProviderExecutionSupported('grp-26606-ok', work2, null),
    'live group owner reading production groupStore.storage must admit configured groups');
  assert.equal(unwiredHost.isProviderGroupTask('grp-26606-ok', work2, null), true,
    'dormant provider-group-host storage reader must also see configured groups');
  assert.throws(() => unwiredHost.assertProviderExecutionSupported('grp-26606-ok', work2, null), /UNSUPPORTED_CAPABILITY/,
    'unwired host with empty groupOwner must fail closed on group execution');

  await f.createSessionRow('grp-26606-ok', 'codex', work2, CODEX_MODEL);
  await f.graph.checkTurnProvider({
    id: 'grp-26606-ok',
    agentKind: 'codex',
    model: CODEX_MODEL,
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: '',
  } as never);
  const groupTurn = await f.sendGroupTurn('grp-26606-ok', 'codex', work2, CODEX_MODEL, 'group turn through 26606 wiring');
  assert.equal(groupTurn.terminal?.type, 'done', `test9 groupTurn=${JSON.stringify(groupTurn.terminal)}`);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND]);
  assert.equal(f.codexLaunches()[0]!.home, f.codexDirOf(SECOND));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-26606-ok')?.memberKey, 'local');

  await f.createSessionRow('grp-26606-active-binding', 'codex', 'removed-group-provider', CODEX_MODEL);
  await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-26606-active-binding', {
    providerId: 'removed-group-provider',
    memberKey: 'local',
  });
  assert.equal(f.isProviderGroupTask('grp-26606-active-binding', 'removed-group-provider', null), true,
    'production group storage must recognize active group bindings');
  assert.doesNotThrow(() => f.assertProviderExecutionSupported('grp-26606-active-binding', 'removed-group-provider', null),
    'live group owner must admit active group bindings');
  const beforeUnwiredClear = f.readBindingsDisk();
  await assert.rejects(unwiredHost.clearProviderGroupBinding('grp-26606-active-binding'), /PRECONDITION_FAILED/,
    'unwired host with empty groupOwner must refuse binding clears');
  assert.deepEqual(f.readBindingsDisk(), beforeUnwiredClear, 'unwired host refusal must write zero bytes');
  await assert.rejects(
    unwiredCheckTurnProvider({
      id: 'grp-26606-active-binding',
      agentKind: 'codex',
      model: CODEX_MODEL,
      agentDeviceId: null,
      remoteHostId: null,
      sdkSessionId: '',
    }),
    /MODEL_SELECTION_UNAVAILABLE/,
  );
  await f.graph.checkTurnProvider({
    id: 'grp-26606-active-binding',
    agentKind: 'codex',
    model: CODEX_MODEL,
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: '',
  } as never);

  await createCustomProvider({
    id: 'mixed-key-26606',
    name: 'Mixed Key 26606',
    auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } },
  } as never);
  f.config.mutationSecrets.writeKey('mixed-key-26606', 'codex', 'fake-test-key-mixed-26606');
  await f.config.list();
  await saveApiKeyPoolMembers('openai', [{ connectionId: 'mixed-key-26606' }], () => {});
  await f.registerGroup('openai');
  await f.createSessionRow('grp-26606-mixed', 'codex', 'openai', CODEX_MODEL);

  assert.equal(f.isProviderGroupTask('grp-26606-mixed', 'openai', null), true);
  await f.graph.checkTurnProvider({
    id: 'grp-26606-mixed',
    agentKind: 'codex',
    model: CODEX_MODEL,
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: '',
  } as never);
  const mixedTurn = await f.sendGroupTurn('grp-26606-mixed', 'codex', 'openai', CODEX_MODEL, 'mixed pool via 26606 wiring');
  assert.equal(mixedTurn.terminal?.type ?? 'rejected', mixedTurn.terminal ? 'error' : 'rejected',
    `test9 mixedTurn=${JSON.stringify(mixedTurn.terminal)}`);
  assert.match(JSON.stringify(mixedTurn), /API key members|UNSUPPORTED_CAPABILITY/i);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND], 'mixed pool routed through #26606 wiring must never launch primary ChatGPT account');
});

test('10. #26754 scheduled model override on a bound group task restores original extra Claude and ChatGPT accounts with real launch args', unix, async t => {
  const f = await createJointFixture(t);
  await f.registerGroup('anthropic');
  await f.registerGroup('openai');

  await writeAccountBindings(['task:grp-sched-claude'], 'anthropic', SECOND);
  await f.createSessionRow('grp-sched-claude', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const c1 = await f.sendGroupTurn('grp-sched-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude base turn');
  assert.equal(c1.terminal?.type, 'done', `test10 c1=${JSON.stringify(c1.terminal)}`);
  assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
  assert.equal(f.claudeLaunches()[0]!.configDir, f.claudeDirOf(SECOND));
  const cLive1 = f.graph.maker.getSession('grp-sched-claude');
  assert.ok(cLive1?.sdkSessionId, 'live Claude session must exist before scheduled override');
  f.writeClaudeHistory(SECOND, cLive1.sdkSessionId);
  await f.recordPersistedHistory('grp-sched-claude', cLive1.sdkSessionId);

  await f.runtimeSelection.useScheduledModel(
    'grp-sched-claude',
    { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
    { check() {} },
  );
  const cRowOverride = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-sched-claude')))[0]!;
  assert.equal(parseScheduledModelBaseline(cRowOverride.scheduledModelBaseline)?.priorTaskAccounts?.anthropic, SECOND);
  assert.equal(readAccountBinding('task:grp-sched-claude', 'anthropic')?.accountId, THIRD);

  const c2 = await f.sendGroupTurn('grp-sched-claude', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude scheduled turn');
  assert.equal(c2.terminal?.type, 'done', `test10 c2=${JSON.stringify(c2.terminal)}`);
  assert.equal(f.claudeLaunchedAccounts().at(-1), THIRD);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(THIRD));

  await f.runtimeSelection.restoreScheduledModel('grp-sched-claude');
  const cRowRestored = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-sched-claude')))[0]!;
  assert.equal(cRowRestored.scheduledModelBaseline, null);
  assert.equal(cRowRestored.model, CLAUDE_MODEL);
  assert.equal(readAccountBinding('task:grp-sched-claude', 'anthropic')?.accountId, SECOND);

  const c3 = await f.sendGroupTurn('grp-sched-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude restored user turn');
  assert.equal(c3.terminal?.type, 'done', `test10 c3=${JSON.stringify(c3.terminal)}`);
  assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
  assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false, 'Claude scheduled override/restore must never launch primary account');

  await writeAccountBindings(['task:grp-sched-codex'], 'openai', SECOND);
  await f.createSessionRow('grp-sched-codex', 'codex', 'openai', CODEX_MODEL);
  const o1 = await f.sendGroupTurn('grp-sched-codex', 'codex', 'openai', CODEX_MODEL, 'codex base turn');
  assert.equal(o1.terminal?.type, 'done', `test10 o1=${JSON.stringify(o1.terminal)}`);
  assert.deepEqual(f.codexLaunchedAccounts(), [SECOND]);
  assert.equal(f.codexLaunches()[0]!.home, f.codexDirOf(SECOND));
  const oLive1 = f.graph.maker.getSession('grp-sched-codex');
  assert.ok(oLive1?.sdkSessionId, 'live Codex session must exist before scheduled override');
  f.writeCodexRollout(f.codexDirOf(SECOND), oLive1.sdkSessionId);
  await f.recordPersistedHistory('grp-sched-codex', oLive1.sdkSessionId);

  await f.runtimeSelection.useScheduledModel(
    'grp-sched-codex',
    { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
    { check() {} },
  );
  const oRowOverride = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-sched-codex')))[0]!;
  assert.equal(parseScheduledModelBaseline(oRowOverride.scheduledModelBaseline)?.priorTaskAccounts?.openai, SECOND);
  assert.equal(readAccountBinding('task:grp-sched-codex', 'openai')?.accountId, THIRD);

  const o2 = await f.sendGroupTurn('grp-sched-codex', 'codex', 'openai', CODEX_MODEL_ALT, 'codex scheduled turn');
  assert.equal(o2.terminal?.type, 'done', `test10 o2=${JSON.stringify(o2.terminal)}`);
  assert.equal(f.codexLaunchedAccounts().at(-1), THIRD);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));

  await f.runtimeSelection.restoreScheduledModel('grp-sched-codex');
  const oRowRestored = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-sched-codex')))[0]!;
  assert.equal(oRowRestored.scheduledModelBaseline, null);
  assert.equal(oRowRestored.model, CODEX_MODEL);
  assert.equal(readAccountBinding('task:grp-sched-codex', 'openai')?.accountId, SECOND);

  const o3 = await f.sendGroupTurn('grp-sched-codex', 'codex', 'openai', CODEX_MODEL, 'codex restored user turn');
  assert.equal(o3.terminal?.type, 'done', `test10 o3=${JSON.stringify(o3.terminal)}`);
  assert.equal(f.codexLaunchedAccounts().at(-1), SECOND);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(SECOND));
  assert.equal(f.codexLaunchedAccounts().includes(MAIN), false, 'ChatGPT scheduled override/restore must never launch primary account');

  await writeAccountBindings(['task:grp-sched-cross-c2o'], 'anthropic', SECOND);
  await f.createSessionRow('grp-sched-cross-c2o', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const xc1 = await f.sendGroupTurn('grp-sched-cross-c2o', 'claude-code', 'anthropic', CLAUDE_MODEL, 'cross c2o base');
  assert.equal(xc1.terminal?.type, 'done');
  assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-c2o')?.providerId, 'anthropic');
  const xcLive = f.graph.maker.getSession('grp-sched-cross-c2o');
  assert.ok(xcLive?.sdkSessionId);
  f.writeClaudeHistory(SECOND, xcLive.sdkSessionId);
  await f.recordPersistedHistory('grp-sched-cross-c2o', xcLive.sdkSessionId);

  await f.runtimeSelection.useScheduledModel(
    'grp-sched-cross-c2o',
    { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
    { check() {} },
  );
  assert.equal(
    f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-c2o'),
    null,
    'wired clearProviderGroupBinding must clear stale anthropic binding on cross-provider scheduled override',
  );
  const xc2 = await f.sendGroupTurn('grp-sched-cross-c2o', 'codex', 'openai', CODEX_MODEL_ALT, 'cross c2o scheduled');
  assert.equal(xc2.terminal?.type, 'done', `test10 xc2=${JSON.stringify(xc2.terminal)}`);
  assert.equal(f.codexLaunchedAccounts().at(-1), THIRD);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-c2o')?.providerId, 'openai');

  await f.runtimeSelection.restoreScheduledModel('grp-sched-cross-c2o');
  assert.equal(
    f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-c2o'),
    null,
    'wired clearProviderGroupBinding must clear temporary openai binding on scheduled restore',
  );
  assert.equal(readAccountBinding('task:grp-sched-cross-c2o', 'anthropic')?.accountId, SECOND);
  assert.equal(readAccountBinding('task:grp-sched-cross-c2o', 'openai'), undefined);
  const xc3 = await f.sendGroupTurn('grp-sched-cross-c2o', 'claude-code', 'anthropic', CLAUDE_MODEL, 'cross c2o restored');
  assert.equal(xc3.terminal?.type, 'done', `test10 xc3=${JSON.stringify(xc3.terminal)}`);
  assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-c2o')?.providerId, 'anthropic');
  assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
  assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);

  await writeAccountBindings(['task:grp-sched-cross-o2c'], 'openai', SECOND);
  await f.createSessionRow('grp-sched-cross-o2c', 'codex', 'openai', CODEX_MODEL);
  const xo1 = await f.sendGroupTurn('grp-sched-cross-o2c', 'codex', 'openai', CODEX_MODEL, 'cross o2c base');
  assert.equal(xo1.terminal?.type, 'done', `test10 xo1=${JSON.stringify(xo1.terminal)}`);
  assert.equal(f.codexLaunchedAccounts().at(-1), SECOND);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(SECOND));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-o2c')?.providerId, 'openai');
  const xoLive = f.graph.maker.getSession('grp-sched-cross-o2c');
  assert.ok(xoLive?.sdkSessionId);
  f.writeCodexRollout(f.codexDirOf(SECOND), xoLive.sdkSessionId);
  await f.recordPersistedHistory('grp-sched-cross-o2c', xoLive.sdkSessionId);

  await f.runtimeSelection.useScheduledModel(
    'grp-sched-cross-o2c',
    { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
    { check() {} },
  );
  assert.equal(
    f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-o2c'),
    null,
    'wired clearProviderGroupBinding must clear stale openai binding on cross-provider scheduled override',
  );
  const xo2 = await f.sendGroupTurn('grp-sched-cross-o2c', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'cross o2c scheduled');
  assert.equal(xo2.terminal?.type, 'done', `test10 xo2=${JSON.stringify(xo2.terminal)}`);
  assert.equal(f.claudeLaunchedAccounts().at(-1), THIRD);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(THIRD));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-o2c')?.providerId, 'anthropic');

  await f.runtimeSelection.restoreScheduledModel('grp-sched-cross-o2c');
  assert.equal(
    f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-o2c'),
    null,
    'wired clearProviderGroupBinding must clear temporary anthropic binding on scheduled restore',
  );
  assert.equal(readAccountBinding('task:grp-sched-cross-o2c', 'openai')?.accountId, SECOND);
  assert.equal(readAccountBinding('task:grp-sched-cross-o2c', 'anthropic'), undefined);
  const xo3 = await f.sendGroupTurn('grp-sched-cross-o2c', 'codex', 'openai', CODEX_MODEL, 'cross o2c restored');
  assert.equal(xo3.terminal?.type, 'done', `test10 xo3=${JSON.stringify(xo3.terminal)}`);
  assert.equal(f.codexLaunchedAccounts().at(-1), SECOND);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(SECOND));
  assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-sched-cross-o2c')?.providerId, 'openai');
  assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
  assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
});

test('11. #26754 paused or signed-out extra account after scheduled override never falls back to a paused account, and moves with the conversation once another account is open (Claude and ChatGPT)', unix, async t => {
  await t.test('a paused original extra account and a paused scheduled target are refused while no account is open, and never launched', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-sched-claude-paused'], 'anthropic', SECOND);
    await f.createSessionRow('grp-sched-claude-paused', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const c1 = await f.sendGroupTurn('grp-sched-claude-paused', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude initial');
    assert.equal(c1.terminal?.type, 'done');
    const cLive = f.graph.maker.getSession('grp-sched-claude-paused');
    assert.ok(cLive?.sdkSessionId);
    f.writeClaudeHistory(SECOND, cLive.sdkSessionId);
    await f.recordPersistedHistory('grp-sched-claude-paused', cLive.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-sched-claude-paused',
      { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const c2 = await f.sendGroupTurn('grp-sched-claude-paused', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude scheduled');
    assert.equal(c2.terminal?.type, 'done');

    await openOnly('anthropic');
    await f.runtimeSelection.restoreScheduledModel('grp-sched-claude-paused');
    assert.equal(readAccountBinding('task:grp-sched-claude-paused', 'anthropic')?.accountId, SECOND);
    const cAfterRestore = f.claudeLaunchedAccounts().length;
    const c3 = await f.sendGroupTurn('grp-sched-claude-paused', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude after paused restore');
    assert.equal(c3.terminal?.type ?? 'rejected', c3.terminal ? 'error' : 'rejected',
      `test11 c3=${JSON.stringify(c3.terminal)}`);
    assert.equal(f.claudeLaunchedAccounts().length, cAfterRestore, 'paused restored Claude extra account must not launch any fallback process');
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false, 'paused restored Claude extra account must never fall back to primary');

    await writeAccountBindings(['task:grp-sched-codex-paused'], 'openai', SECOND);
    await f.createSessionRow('grp-sched-codex-paused', 'codex', 'openai', CODEX_MODEL);
    const o1 = await f.sendGroupTurn('grp-sched-codex-paused', 'codex', 'openai', CODEX_MODEL, 'codex initial');
    assert.equal(o1.terminal?.type, 'done');
    const oLive = f.graph.maker.getSession('grp-sched-codex-paused');
    assert.ok(oLive?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(SECOND), oLive.sdkSessionId);
    await f.recordPersistedHistory('grp-sched-codex-paused', oLive.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-sched-codex-paused',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const o2 = await f.sendGroupTurn('grp-sched-codex-paused', 'codex', 'openai', CODEX_MODEL_ALT, 'codex scheduled');
    assert.equal(o2.terminal?.type, 'done');

    await openOnly('openai');
    await f.runtimeSelection.restoreScheduledModel('grp-sched-codex-paused');
    assert.equal(readAccountBinding('task:grp-sched-codex-paused', 'openai')?.accountId, THIRD, 'the restore waits while no account can take the task');
    const oAfterRestore = f.codexLaunchedAccounts().length;
    const o3 = await f.sendGroupTurn('grp-sched-codex-paused', 'codex', 'openai', CODEX_MODEL, 'codex after paused restore');
    assert.equal(o3.terminal?.type ?? 'rejected', o3.terminal ? 'error' : 'rejected',
      `test11 o3=${JSON.stringify(o3.terminal)}`);
    assert.equal(f.codexLaunchedAccounts().length, oAfterRestore, 'paused restored ChatGPT extra account must not launch any fallback process');
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false, 'paused restored ChatGPT extra account must never fall back to primary');

    await writeAccountBindings(['task:grp-sched-claude-target-paused'], 'anthropic', SECOND);
    await f.createSessionRow('grp-sched-claude-target-paused', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const claudeTarget = () => f.runtimeSelection.useScheduledModel(
      'grp-sched-claude-target-paused',
      { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const claudeBefore = f.claudeLaunchedAccounts().length;
    await assert.rejects(claudeTarget(), /No subscription account is available/);
    assert.equal(f.claudeLaunchedAccounts().length, claudeBefore, 'a paused scheduled target must not launch anything while no account is open');
    await openOnly('anthropic', SECOND);
    await claudeTarget();
    const claudeScheduled = await f.sendGroupTurn('grp-sched-claude-target-paused', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude scheduled on a paused target');
    assert.equal(claudeScheduled.terminal?.type, 'done', JSON.stringify(claudeScheduled.terminal));
    await f.runtimeSelection.restoreScheduledModel('grp-sched-claude-target-paused');
    const claudeRestored = await f.sendGroupTurn('grp-sched-claude-target-paused', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude restored after paused target');
    assert.equal(claudeRestored.terminal?.type, 'done', JSON.stringify(claudeRestored.terminal));
    assert.deepEqual([...new Set(f.claudeLaunchedAccounts().slice(claudeBefore))], [SECOND], 'only the open account of the connection takes the task');

    await writeAccountBindings(['task:grp-sched-codex-target-paused'], 'openai', SECOND);
    await f.createSessionRow('grp-sched-codex-target-paused', 'codex', 'openai', CODEX_MODEL);
    const codexTarget = () => f.runtimeSelection.useScheduledModel(
      'grp-sched-codex-target-paused',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const codexBefore = f.codexLaunchedAccounts().length;
    await assert.rejects(codexTarget(), /MODEL_SELECTION_UNAVAILABLE/);
    assert.equal(f.codexLaunchedAccounts().length, codexBefore, 'a paused scheduled target must not launch anything while no account is open');
    await openOnly('openai', SECOND);
    await codexTarget();
    const codexScheduled = await f.sendGroupTurn('grp-sched-codex-target-paused', 'codex', 'openai', CODEX_MODEL_ALT, 'codex scheduled on a paused target');
    assert.equal(codexScheduled.terminal?.type, 'done', JSON.stringify(codexScheduled.terminal));
    await f.runtimeSelection.restoreScheduledModel('grp-sched-codex-target-paused');
    const codexRestored = await f.sendGroupTurn('grp-sched-codex-target-paused', 'codex', 'openai', CODEX_MODEL, 'codex restored after paused target');
    assert.equal(codexRestored.terminal?.type, 'done', JSON.stringify(codexRestored.terminal));
    assert.deepEqual([...new Set(f.codexLaunchedAccounts().slice(codexBefore))], [SECOND], 'only the open account of the connection takes the task');
  });

  await t.test('known signed-out original extra account refuses with zero fallback launches (Claude and ChatGPT)', async st => {
    const f = await createJointFixture(st, {
      claude: { [THIRD]: { signedIn: false } },
      codex: { [THIRD]: { signedIn: false } },
    });
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-sched-claude-known-so'], 'anthropic', THIRD);
    await f.createSessionRow('grp-sched-claude-known-so', 'claude-code', 'anthropic', CLAUDE_MODEL);
    await f.runtimeSelection.useScheduledModel(
      'grp-sched-claude-known-so',
      { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: SECOND, effort: null, fastMode: false },
      { check() {} },
    );
    const ck2 = await f.sendGroupTurn('grp-sched-claude-known-so', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude scheduled');
    assert.equal(ck2.terminal?.type, 'done');
    assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);

    await openOnly('anthropic', THIRD);
    await f.runtimeSelection.restoreScheduledModel('grp-sched-claude-known-so');
    assert.equal(readAccountBinding('task:grp-sched-claude-known-so', 'anthropic')?.accountId, THIRD);
    const ckBefore = f.claudeLaunchedAccounts().length;
    const ck3 = await f.sendGroupTurn('grp-sched-claude-known-so', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude known signed-out restore');
    assert.equal(ck3.terminal?.type ?? 'rejected', ck3.terminal ? 'error' : 'rejected',
      `test11 ck3=${JSON.stringify(ck3.terminal)}`);
    assert.equal(f.claudeLaunchedAccounts().length, ckBefore, 'known signed-out restored Claude account must not launch any fallback process');
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);

    await writeAccountBindings(['task:grp-sched-codex-known-so'], 'openai', THIRD);
    await f.createSessionRow('grp-sched-codex-known-so', 'codex', 'openai', CODEX_MODEL);
    await f.runtimeSelection.useScheduledModel(
      'grp-sched-codex-known-so',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: SECOND, effort: null, fastMode: false },
      { check() {} },
    );
    const ok2 = await f.sendGroupTurn('grp-sched-codex-known-so', 'codex', 'openai', CODEX_MODEL_ALT, 'codex scheduled');
    assert.equal(ok2.terminal?.type, 'done');
    assert.equal(f.codexLaunchedAccounts().at(-1), SECOND);

    await openOnly('openai', THIRD);
    await f.runtimeSelection.restoreScheduledModel('grp-sched-codex-known-so');
    assert.equal(readAccountBinding('task:grp-sched-codex-known-so', 'openai')?.accountId, SECOND, 'the restore waits while no account can take the task');
    const okBefore = f.codexLaunchedAccounts().length;
    const ok3 = await f.sendGroupTurn('grp-sched-codex-known-so', 'codex', 'openai', CODEX_MODEL, 'codex known signed-out restore');
    assert.equal(ok3.terminal?.type ?? 'rejected', ok3.terminal ? 'error' : 'rejected',
      `test11 ok3=${JSON.stringify(ok3.terminal)}`);
    assert.equal(f.codexLaunchedAccounts().length, okBefore, 'known signed-out restored ChatGPT account must not launch any fallback process');
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
  });

  await t.test('mid-session sign-out of original extra account refuses and never falls back to primary (Claude and ChatGPT)', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-sched-codex-mid-so'], 'openai', SECOND);
    await f.createSessionRow('grp-sched-codex-mid-so', 'codex', 'openai', CODEX_MODEL);
    const om1 = await f.sendGroupTurn('grp-sched-codex-mid-so', 'codex', 'openai', CODEX_MODEL, 'codex mid initial');
    assert.equal(om1.terminal?.type, 'done');
    const omLive = f.graph.maker.getSession('grp-sched-codex-mid-so');
    assert.ok(omLive?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(SECOND), omLive.sdkSessionId);
    await f.recordPersistedHistory('grp-sched-codex-mid-so', omLive.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-sched-codex-mid-so',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const om2 = await f.sendGroupTurn('grp-sched-codex-mid-so', 'codex', 'openai', CODEX_MODEL_ALT, 'codex mid scheduled');
    assert.equal(om2.terminal?.type, 'done');

    f.setCodexAccount(SECOND, { signedIn: false });
    await openOnly('openai', SECOND);
    await f.runtimeSelection.restoreScheduledModel('grp-sched-codex-mid-so');
    const omBefore = f.codexLaunchedAccounts().length;
    const om3 = await f.sendGroupTurn('grp-sched-codex-mid-so', 'codex', 'openai', CODEX_MODEL, 'codex mid signed-out restore');
    assert.equal(om3.terminal?.type ?? 'rejected', om3.terminal ? 'error' : 'rejected',
      `test11 om3=${JSON.stringify(om3.terminal)}`);
    assert.deepEqual(f.codexLaunchedAccounts().slice(omBefore).filter(account => account !== 'none'), [], 'mid-session signed-out ChatGPT extra account must not launch any other account');
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);

    await writeAccountBindings(['task:grp-sched-claude-mid-so'], 'anthropic', SECOND);
    await f.createSessionRow('grp-sched-claude-mid-so', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const cm1 = await f.sendGroupTurn('grp-sched-claude-mid-so', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude mid initial');
    assert.equal(cm1.terminal?.type, 'done');
    const cmLive = f.graph.maker.getSession('grp-sched-claude-mid-so');
    assert.ok(cmLive?.sdkSessionId);
    f.writeClaudeHistory(SECOND, cmLive.sdkSessionId);
    await f.recordPersistedHistory('grp-sched-claude-mid-so', cmLive.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-sched-claude-mid-so',
      { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const cm2 = await f.sendGroupTurn('grp-sched-claude-mid-so', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude mid scheduled');
    assert.equal(cm2.terminal?.type, 'done');

    f.setClaudeAccount(SECOND, { signedIn: false });
    await openOnly('anthropic', SECOND);
    await f.runtimeSelection.restoreScheduledModel('grp-sched-claude-mid-so');
    const cm3 = await f.sendGroupTurn('grp-sched-claude-mid-so', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude mid signed-out restore');
    assert.equal(cm3.terminal?.type ?? 'rejected', cm3.terminal ? 'error' : 'rejected',
      `test11 cm3=${JSON.stringify(cm3.terminal)}`);
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false, 'mid-session signed-out Claude extra account must never fall back to primary');
  });

  for (const [kind, agentKind, model, alternative] of [['anthropic', 'claude-code', CLAUDE_MODEL, CLAUDE_MODEL_ALT], ['openai', 'codex', CODEX_MODEL, CODEX_MODEL_ALT]] as const) {
    await t.test(`${agentKind}: a restored account that is paused gives way to another account of the same connection`, async st => {
      const f = await createJointFixture(st);
      const id = `grp-sched-moves-${agentKind}`;
      await f.registerGroup(kind);
      await writeAccountBindings([`task:${id}`], kind, SECOND);
      await f.createSessionRow(id, agentKind, kind, model);
      assert.equal((await f.sendGroupTurn(id, agentKind, kind, model, 'before the schedule')).terminal?.type, 'done');
      const live = f.graph.maker.getSession(id)!.sdkSessionId!;
      if (kind === 'anthropic') f.writeClaudeHistory(SECOND, live);
      else f.writeCodexRollout(f.codexDirOf(SECOND), live);
      await f.recordPersistedHistory(id, live);
      await f.runtimeSelection.useScheduledModel(id, { agentKind, providerId: kind, model: alternative, accountId: THIRD, effort: null, fastMode: false }, { check() {} });
      assert.equal((await f.sendGroupTurn(id, agentKind, kind, alternative, 'the scheduled message')).terminal?.type, 'done');

      await openOnly(kind, 'default');
      await f.runtimeSelection.restoreScheduledModel(id);
      const after = await f.sendGroupTurn(id, agentKind, kind, model, 'after the schedule');
      assert.equal(after.terminal?.type, 'done', JSON.stringify(after.terminal));
      assert.deepEqual([f.receivedBy('the scheduled message').map(([account]) => account), f.receivedBy('after the schedule')],
        [[THIRD], [[MAIN, 'with the conversation']]]);
      assert.equal(readAccountBinding(`task:${id}`, kind)?.accountId, 'default');
    });
  }
});

test('12. wired binding clear and group admission refuse profile hold and lost authority with zero binding writes and zero primary fallback', unix, async t => {
  await t.test('profile hold refuses binding clear, scheduled restore write, and group send with zero primary launches', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-hold-guard'], 'anthropic', SECOND);
    await f.createSessionRow('grp-hold-guard', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const baseTurn = await f.sendGroupTurn('grp-hold-guard', 'claude-code', 'anthropic', CLAUDE_MODEL, 'base before hold');
    assert.equal(baseTurn.terminal?.type, 'done', `test12 baseTurn=${JSON.stringify(baseTurn.terminal)}`);
    assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
    assert.equal(f.claudeLaunches()[0]!.configDir, f.claudeDirOf(SECOND));
    const live = f.graph.maker.getSession('grp-hold-guard');
    assert.ok(live?.sdkSessionId);
    f.writeClaudeHistory(SECOND, live.sdkSessionId);
    await f.recordPersistedHistory('grp-hold-guard', live.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-hold-guard',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-hold-guard'), null);
    const schedTurn = await f.sendGroupTurn('grp-hold-guard', 'codex', 'openai', CODEX_MODEL_ALT, 'scheduled before hold');
    assert.equal(schedTurn.terminal?.type, 'done', `test12 schedTurn=${JSON.stringify(schedTurn.terminal)}`);
    assert.ok(f.codexLaunchedAccounts().length >= 1);
    assert.equal(f.codexLaunchedAccounts().every(account => account === THIRD), true);
    assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-hold-guard')?.providerId, 'openai');

    const diskBeforeHold = f.readBindingsDisk();
    const claudeCountBefore = f.claudeLaunchedAccounts().length;
    const codexCountBefore = f.codexLaunchedAccounts().length;

    f.setHeld(true);
    f.groupOwner.sync();
    await f.groupStore.execution.drained();

    await assert.rejects(f.runtimeSelectionPorts.clearProviderGroupBinding('grp-hold-guard'), /PRECONDITION_FAILED/);
    assert.deepEqual(f.readBindingsDisk(), diskBeforeHold, 'held clearProviderGroupBinding must write zero bytes');

    await f.runtimeSelection.restoreScheduledModel('grp-hold-guard');
    assert.deepEqual(f.readBindingsDisk(), diskBeforeHold, 'held restoreScheduledModel must write zero binding bytes');

    assert.throws(() => f.assertProviderExecutionSupported('grp-hold-guard', 'openai', null), /UNSUPPORTED_CAPABILITY/,
      'held group owner must fail closed on group execution admission');
    await assert.rejects(
      f.sendGroupTurn('grp-hold-guard', 'codex', 'openai', CODEX_MODEL_ALT, 'send during profile hold'),
      /Profile held for desktop|PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/i,
    );
    assert.deepEqual(f.readBindingsDisk(), diskBeforeHold, 'held send must write zero binding bytes');
    assert.equal(f.claudeLaunchedAccounts().length, claudeCountBefore);
    assert.equal(f.codexLaunchedAccounts().length, codexCountBefore);
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
  });

  await t.test('lost authority and retired groupOwner refuse binding clear and group send with zero binding writes and zero primary launches', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-lost-auth'], 'openai', SECOND);
    await f.createSessionRow('grp-lost-auth', 'codex', 'openai', CODEX_MODEL);
    const baseTurn = await f.sendGroupTurn('grp-lost-auth', 'codex', 'openai', CODEX_MODEL, 'base before authority loss');
    assert.equal(baseTurn.terminal?.type, 'done', `test12 lost-auth baseTurn=${JSON.stringify(baseTurn.terminal)}`);
    assert.deepEqual(f.codexLaunchedAccounts(), [SECOND]);
    assert.equal(f.codexLaunches()[0]!.home, f.codexDirOf(SECOND));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-lost-auth')?.providerId, 'openai');

    const diskBeforeLoss = f.readBindingsDisk();
    const codexCountBefore = f.codexLaunchedAccounts().length;

    f.setAuthorityLost(true);
    await f.groupOwner.close();

    await assert.rejects(f.runtimeSelectionPorts.clearProviderGroupBinding('grp-lost-auth'), /PRECONDITION_FAILED/);
    assert.deepEqual(f.readBindingsDisk(), diskBeforeLoss, 'lost-authority clearProviderGroupBinding must write zero bytes');
    assert.throws(() => f.assertProviderExecutionSupported('grp-lost-auth', 'openai', null), /UNSUPPORTED_CAPABILITY/,
      'closed groupOwner must refuse group execution admission');

    const lostSend = await f.sendGroupTurn('grp-lost-auth', 'codex', 'openai', CODEX_MODEL, 'send after authority loss');
    assert.equal(lostSend.terminal?.type ?? 'rejected', lostSend.terminal ? 'error' : 'rejected',
      `test12 lostSend=${JSON.stringify(lostSend.terminal)}`);
    assert.match(JSON.stringify(lostSend), /UNSUPPORTED_CAPABILITY|PRECONDITION_FAILED/i);
    assert.deepEqual(f.readBindingsDisk(), diskBeforeLoss, 'lost-authority send must write zero binding bytes');
    assert.equal(f.codexLaunchedAccounts().length, codexCountBefore, 'lost authority must never launch any fallback CLI');
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
  });
});

test('13. stale binding left after post-commit clear failure (hold/authority loss or dual-file CONFLICT) recovers cleanly on next send without wrong-account or primary fallback', unix, async t => {
  await t.test('trigger 1a: post-commit authority loss swallowed by clearBindingAfterSwitch recovers on next send without re-selecting (override and restore)', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-post-commit-auth'], 'anthropic', SECOND);
    await f.createSessionRow('grp-post-commit-auth', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const t1 = await f.sendGroupTurn('grp-post-commit-auth', 'claude-code', 'anthropic', CLAUDE_MODEL, 'base anthropic turn');
    assert.equal(t1.terminal?.type, 'done', `t1=${JSON.stringify(t1.terminal)}`);
    assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-auth')?.providerId, 'anthropic');
    const live1 = f.graph.maker.getSession('grp-post-commit-auth');
    assert.ok(live1?.sdkSessionId);
    f.writeClaudeHistory(SECOND, live1.sdkSessionId);
    await f.recordPersistedHistory('grp-post-commit-auth', live1.sdkSessionId);

    const warnBeforeOverride = f.clearWarnings.length;
    f.setBeforeClearBinding(async () => {
      f.setAuthorityLost(true);
      f.groupOwner.sync();
      await f.groupStore.execution.drained();
    });
    await assert.rejects(
      f.runtimeSelection.useScheduledModel(
        'grp-post-commit-auth',
        { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
        { check() {} },
      ),
      /UNSUPPORTED_CAPABILITY|PRECONDITION_FAILED/i,
    );
    assert.ok(f.clearWarnings.length > warnBeforeOverride, 'clearBindingAfterSwitch swallowed PRECONDITION_FAILED as warning');
    const rowAfterOverride = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-post-commit-auth')))[0]!;
    assert.equal(rowAfterOverride.providerId, 'openai', 'DB switch committed before clear failure');
    assert.equal(readAccountBinding('task:grp-post-commit-auth', 'openai')?.accountId, THIRD);
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-auth')?.providerId, 'anthropic',
      'post-commit authority loss left stale anthropic binding on disk');

    const claudeBeforeLostSend = f.claudeLaunchedAccounts().length;
    const codexBeforeLostSend = f.codexLaunchedAccounts().length;
    const lostSend = await f.sendGroupTurn('grp-post-commit-auth', 'codex', 'openai', CODEX_MODEL_ALT, 'send while authority lost');
    assert.equal(lostSend.terminal?.type ?? 'rejected', lostSend.terminal ? 'error' : 'rejected');
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeLostSend, 'lost-authority send must not launch old anthropic account');
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeLostSend, 'lost-authority send must not launch any codex account');

    f.setAuthorityLost(false);
    f.groupOwner.sync();
    assert.ok(f.groupOwner.providerGroup(), 'group owner re-opens after authority recovery');

    const t2 = await f.sendGroupTurn('grp-post-commit-auth', 'codex', 'openai', CODEX_MODEL_ALT, 'send after authority recovery without re-selecting');
    assert.equal(t2.terminal?.type, 'done', `trigger1a override recovery t2=${JSON.stringify(t2.terminal)}`);
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeLostSend, 'override recovery must never launch old anthropic account');
    assert.ok(f.codexLaunchedAccounts().length > codexBeforeLostSend);
    assert.equal(f.codexLaunchedAccounts().at(-1), THIRD);
    assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-auth')?.providerId, 'openai');

    const live2 = f.graph.maker.getSession('grp-post-commit-auth');
    assert.ok(live2?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(THIRD), live2.sdkSessionId);
    await f.recordPersistedHistory('grp-post-commit-auth', live2.sdkSessionId);

    const warnBeforeRestore = f.clearWarnings.length;
    f.setBeforeClearBinding(async () => {
      f.setAuthorityLost(true);
      f.groupOwner.sync();
      await f.groupStore.execution.drained();
    });
    await f.runtimeSelection.restoreScheduledModel('grp-post-commit-auth');
    assert.ok(f.clearWarnings.length > warnBeforeRestore, 'restore clearBindingAfterSwitch swallowed PRECONDITION_FAILED as warning');
    const rowAfterRestore = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-post-commit-auth')))[0]!;
    assert.equal(rowAfterRestore.providerId, 'anthropic', 'restore DB commit succeeded before authority loss');
    assert.equal(readAccountBinding('task:grp-post-commit-auth', 'anthropic')?.accountId, SECOND);
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-auth')?.providerId, 'openai',
      'post-commit authority loss left stale openai binding on disk');

    const claudeBeforeRestore = f.claudeLaunchedAccounts().length;
    const codexBeforeRestore = f.codexLaunchedAccounts().length;
    f.setAuthorityLost(false);
    f.groupOwner.sync();
    assert.ok(f.groupOwner.providerGroup(), 'group owner re-opens after restore authority recovery');

    const t3 = await f.sendGroupTurn('grp-post-commit-auth', 'claude-code', 'anthropic', CLAUDE_MODEL, 'send after restore authority recovery');
    assert.equal(t3.terminal?.type, 'done', `trigger1a restore recovery t3=${JSON.stringify(t3.terminal)}`);
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeRestore, 'restore recovery must never launch old openai account');
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeRestore + 1);
    assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);
    assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-auth')?.providerId, 'anthropic');
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
  });

  await t.test('trigger 1b: real profile hold between DB commit and binding clear recovers after hold release without switching away', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-post-commit-hold'], 'anthropic', SECOND);
    await f.createSessionRow('grp-post-commit-hold', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const t1 = await f.sendGroupTurn('grp-post-commit-hold', 'claude-code', 'anthropic', CLAUDE_MODEL, 'base before real hold');
    assert.equal(t1.terminal?.type, 'done', `t1=${JSON.stringify(t1.terminal)}`);
    assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
    const live1 = f.graph.maker.getSession('grp-post-commit-hold');
    assert.ok(live1?.sdkSessionId);
    f.writeClaudeHistory(SECOND, live1.sdkSessionId);
    await f.recordPersistedHistory('grp-post-commit-hold', live1.sdkSessionId);

    f.setBeforeClearBinding(async () => {
      f.setHeld(true);
      f.groupOwner.sync();
      await f.groupStore.execution.drained();
    });
    await assert.rejects(
      f.runtimeSelection.useScheduledModel(
        'grp-post-commit-hold',
        { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
        { check() {} },
      ),
      /PRECONDITION_FAILED|Profile held/i,
    );
    const rowAfterHold = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-post-commit-hold')))[0]!;
    assert.equal(rowAfterHold.providerId, 'openai', 'DB switch already committed before profile hold');
    assert.equal(readAccountBinding('task:grp-post-commit-hold', 'openai')?.accountId, THIRD,
      '#27445 switchTo persisted THIRD in prepare() before DB commit so post-commit hold does not lose target account');
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold')?.providerId, 'anthropic',
      'post-commit profile hold left stale anthropic binding on disk');

    const claudeBeforeHeldSend = f.claudeLaunchedAccounts().length;
    const codexBeforeHeldSend = f.codexLaunchedAccounts().length;
    await assert.rejects(
      f.sendGroupTurn('grp-post-commit-hold', 'codex', 'openai', CODEX_MODEL_ALT, 'send while still held'),
      /Profile held for desktop|PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/i,
    );
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeHeldSend);
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeHeldSend);

    await f.releaseHeld();
    assert.ok(f.groupOwner.providerGroup(), 'group owner re-opens after hold release');
    const t2 = await f.sendGroupTurn('grp-post-commit-hold', 'codex', 'openai', CODEX_MODEL_ALT, 'direct send after hold release without re-calling useScheduledModel');
    assert.equal(t2.terminal?.type, 'done', `trigger1b override direct-send recovery t2=${JSON.stringify(t2.terminal)}`);
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeHeldSend, 'override direct-send recovery must not launch old anthropic account');
    assert.equal(f.codexLaunchedAccounts().at(-1), THIRD);
    assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));
    assert.equal(f.codexLaunches().at(-1)!.token, JSON.parse(fs.readFileSync(path.join(f.codexDirOf(THIRD), 'auth.json'), 'utf8')).tokens.access_token);
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold')?.providerId, 'openai');

    const live2 = f.graph.maker.getSession('grp-post-commit-hold');
    assert.ok(live2?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(THIRD), live2.sdkSessionId);
    await f.recordPersistedHistory('grp-post-commit-hold', live2.sdkSessionId);

    f.setBeforeClearBinding(async () => {
      f.setHeld(true);
      f.groupOwner.sync();
      await f.groupStore.execution.drained();
    });
    await assert.rejects(
      f.runtimeSelection.restoreScheduledModel('grp-post-commit-hold'),
      /PRECONDITION_FAILED|Profile held/i,
    );
    const rowAfterRestoreHold = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-post-commit-hold')))[0]!;
    assert.equal(rowAfterRestoreHold.providerId, 'anthropic', 'restore DB commit succeeded before profile hold');
    assert.ok(parseScheduledModelBaseline(rowAfterRestoreHold.scheduledModelBaseline)?.priorTaskAccounts,
      'post-commit restore hold kept scheduledModelBaseline with priorTaskAccounts pending cleanup');
    assert.equal(readAccountBinding('task:grp-post-commit-hold', 'openai')?.accountId, THIRD,
      'priorTaskAccounts cleanup did not run yet while restore was aborted by hold');
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold')?.providerId, 'openai',
      'post-commit restore profile hold left stale openai binding on disk');

    const claudeBeforeRestore = f.claudeLaunchedAccounts().length;
    const codexBeforeRestore = f.codexLaunchedAccounts().length;
    await assert.rejects(
      f.sendGroupTurn('grp-post-commit-hold', 'claude-code', 'anthropic', CLAUDE_MODEL, 'send restore while still held'),
      /Profile held for desktop|PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/i,
    );
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeRestore, 'held restore send must not launch old openai account');
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeRestore, 'held restore send must not launch any claude account');

    await f.releaseHeld();
    assert.ok(f.groupOwner.providerGroup());

    const t3 = await f.sendGroupTurn('grp-post-commit-hold', 'claude-code', 'anthropic', CLAUDE_MODEL, 'direct send after restore hold release without re-calling restore');
    assert.equal(t3.terminal?.type, 'done', `trigger1b restore direct-send recovery t3=${JSON.stringify(t3.terminal)}`);
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeRestore);
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeRestore + 1);
    assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);
    assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold')?.providerId, 'anthropic');

    await f.runtimeSelection.restoreScheduledModel('grp-post-commit-hold');
    const rowAfterRetryRestore = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-post-commit-hold')))[0]!;
    assert.equal(rowAfterRetryRestore.scheduledModelBaseline, null,
      'retrying restoreScheduledModel after hold release clears pending baseline instead of skipping via clearNoop');
    assert.equal(readAccountBinding('task:grp-post-commit-hold', 'openai'), undefined,
      'priorTaskAccounts restored temporary openai task binding back to unbound');
    assert.equal(readAccountBinding('task:grp-post-commit-hold', 'anthropic')?.accountId, SECOND);
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);

    const controlGen1 = getSessionRuntimeControlSnapshot('grp-post-commit-hold').generation;
    const controlStageRes = await f.runtimeSelection.setSessionRuntimeForControl({
      targetSessionId: 'grp-post-commit-hold',
      expectedGeneration: controlGen1,
      patch: {
        harness: 'codex',
        agentDeviceId: null,
        providerId: 'openai',
        model: CODEX_MODEL_ALT,
        effort: null,
        fastMode: false,
      },
    }, () => {});
    assert.equal(controlStageRes.ok, true, JSON.stringify(controlStageRes));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold')?.providerId, 'anthropic',
      'staged pending switch must not clear valid anthropic binding before DB commit');

    f.setBeforeClearBinding(async () => {
      f.setAuthorityLost(true);
      f.groupOwner.sync();
      await f.groupStore.execution.drained();
    });
    await f.runtimeSelection.applyPendingAgentSwitch('grp-post-commit-hold');
    const rowAfterAppliedStage = (await f.client.drizzle.select().from(sessions).where(eq(sessions.id, 'grp-post-commit-hold')))[0]!;
    assert.equal(rowAfterAppliedStage.providerId, 'openai', 'pending switch committed openai to DB before authority loss');
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold')?.providerId, 'anthropic',
      'post-commit authority loss left stale anthropic binding after applyPendingAgentSwitch');

    await writeAccountBindings(['task:grp-post-commit-hold'], 'openai', THIRD);
    f.setAuthorityLost(false);
    f.groupOwner.sync();
    const controlGen2 = getSessionRuntimeControlSnapshot('grp-post-commit-hold').generation;
    const controlReselectRes = await f.runtimeSelection.setSessionRuntimeForControl({
      targetSessionId: 'grp-post-commit-hold',
      expectedGeneration: controlGen2,
      patch: {
        harness: 'codex',
        agentDeviceId: null,
        providerId: 'openai',
        model: CODEX_MODEL_ALT,
        effort: null,
        fastMode: false,
      },
    }, () => {});
    assert.equal(controlReselectRes.ok, true, JSON.stringify(controlReselectRes));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-post-commit-hold'), null,
      're-selecting same account with providerChanged=false clears stale binding via setSessionRuntimeForControl');
    const codexBeforeControlSend = f.codexLaunchedAccounts().length;
    const t4 = await f.sendGroupTurn('grp-post-commit-hold', 'codex', 'openai', CODEX_MODEL_ALT, 'send after same-account control re-select');
    assert.equal(t4.terminal?.type, 'done', `trigger1b control reselect t4=${JSON.stringify(t4.terminal)}`);
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeControlSend + 1);
    assert.equal(f.codexLaunchedAccounts().at(-1), THIRD);
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
  });

  await t.test('trigger 2: dual-file local+remote binding residue CONFLICT clears and sends cleanly in both override and restore directions', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-dual-residue'], 'anthropic', SECOND);
    await f.createSessionRow('grp-dual-residue', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const t1 = await f.sendGroupTurn('grp-dual-residue', 'claude-code', 'anthropic', CLAUDE_MODEL, 'base before dual residue');
    assert.equal(t1.terminal?.type, 'done', `t1=${JSON.stringify(t1.terminal)}`);
    assert.deepEqual(f.claudeLaunchedAccounts(), [SECOND]);
    const live1 = f.graph.maker.getSession('grp-dual-residue');
    assert.ok(live1?.sdkSessionId);
    f.writeClaudeHistory(SECOND, live1.sdkSessionId);
    await f.recordPersistedHistory('grp-dual-residue', live1.sdkSessionId);

    f.writeRemoteBindingResidue('grp-dual-residue', 'anthropic');
    const claudeBeforeOverride = f.claudeLaunchedAccounts().length;
    await f.runtimeSelection.useScheduledModel(
      'grp-dual-residue',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );

    const t2 = await f.sendGroupTurn('grp-dual-residue', 'codex', 'openai', CODEX_MODEL_ALT, 'override after dual residue');
    assert.equal(t2.terminal?.type, 'done', `trigger2 override t2=${JSON.stringify(t2.terminal)}`);
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeOverride, 'override after dual residue must not launch old anthropic account');
    assert.equal(f.codexLaunchedAccounts().at(-1), THIRD);
    assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-dual-residue')?.providerId, 'openai');

    const live2 = f.graph.maker.getSession('grp-dual-residue');
    assert.ok(live2?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(THIRD), live2.sdkSessionId);
    await f.recordPersistedHistory('grp-dual-residue', live2.sdkSessionId);

    f.writeRemoteBindingResidue('grp-dual-residue', 'openai');
    const codexBeforeRestore = f.codexLaunchedAccounts().length;
    await f.runtimeSelection.restoreScheduledModel('grp-dual-residue');

    const t3 = await f.sendGroupTurn('grp-dual-residue', 'claude-code', 'anthropic', CLAUDE_MODEL, 'restore after dual residue');
    assert.equal(t3.terminal?.type, 'done', `trigger2 restore t3=${JSON.stringify(t3.terminal)}`);
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeRestore, 'restore after dual residue must not launch old openai account');
    assert.equal(f.claudeLaunchedAccounts().at(-1), SECOND);
    assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-dual-residue')?.providerId, 'anthropic');
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
  });

  await t.test('non-group target recovers on next applyPendingAgentSwitch after post-commit hold without touching valid group bindings', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await createCustomProvider({
      id: 'single-custom-recovery',
      name: 'Single Custom Recovery',
      auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', models: [{ id: CODEX_MODEL, name: CODEX_MODEL }] } },
    } as never);
    f.config.mutationSecrets.writeKey('single-custom-recovery', 'codex', 'fake-test-key-single-custom');
    await f.config.list();

    await f.createSessionRow('grp-to-non-group', 'codex', 'single-custom-recovery', CODEX_MODEL);
    await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-to-non-group', { providerId: 'anthropic', memberKey: 'local' });
    await f.createSessionRow('grp-still-valid', 'claude-code', 'anthropic', CLAUDE_MODEL);
    await f.groupStore.storage.bindings.writeProviderGroupBinding('grp-still-valid', { providerId: 'anthropic', memberKey: 'local' });

    assert.equal(f.isProviderGroupTask('grp-to-non-group', 'single-custom-recovery', null), true);
    await f.runtimeSelection.applyPendingAgentSwitch('grp-to-non-group');
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-to-non-group'), null,
      'stale local binding for non-group destination must be cleared before send');
    assert.equal(f.isProviderGroupTask('grp-to-non-group', 'single-custom-recovery', null), false);

    await f.runtimeSelection.applyPendingAgentSwitch('grp-still-valid');
    assert.equal(f.groupStore.storage.bindings.readProviderGroupBinding('grp-still-valid')?.providerId, 'anthropic',
      'valid binding matching task location must never be cleared');
  });
});

test('14. #27445 removed extra account during scheduled override or restore explicitly refuses with zero primary fallback (Claude and ChatGPT)', unix, async t => {
  await t.test('Q1a: original extra account removed before restoreScheduledModel refuses without falling back to primary (Claude and ChatGPT)', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await writeAccountBindings(['task:grp-q1a-claude'], 'anthropic', SECOND);
    await f.createSessionRow('grp-q1a-claude', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const c1 = await f.sendGroupTurn('grp-q1a-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude initial on SECOND');
    assert.equal(c1.terminal?.type, 'done', `q1a c1=${JSON.stringify(c1.terminal)}`);
    assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
    const cLive = f.graph.maker.getSession('grp-q1a-claude');
    assert.ok(cLive?.sdkSessionId);
    f.writeClaudeHistory(SECOND, cLive.sdkSessionId);
    await f.recordPersistedHistory('grp-q1a-claude', cLive.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-q1a-claude',
      { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const c2 = await f.sendGroupTurn('grp-q1a-claude', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude scheduled on THIRD');
    assert.equal(c2.terminal?.type, 'done', `q1a c2=${JSON.stringify(c2.terminal)}`);
    assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(THIRD));

    await updatePool('anthropic', pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== SECOND),
    }));
    const claudeBeforeRestore = f.claudeLaunchedAccounts().length;
    await assert.rejects(
      f.runtimeSelection.restoreScheduledModel('grp-q1a-claude'),
      /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/i,
    );
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeRestore, 'removed Claude account restore must launch zero fallback processes');
    assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false, 'removed Claude account restore must never fall back to primary');

    await writeAccountBindings(['task:grp-q1a-claude-default'], 'anthropic', THIRD);
    await f.createSessionRow('grp-q1a-claude-default', 'claude-code', 'anthropic', CLAUDE_MODEL);
    const cd1 = await f.sendGroupTurn('grp-q1a-claude-default', 'claude-code', 'anthropic', CLAUDE_MODEL, 'claude initial on THIRD before default override');
    assert.equal(cd1.terminal?.type, 'done');
    const cdLive = f.graph.maker.getSession('grp-q1a-claude-default');
    assert.ok(cdLive?.sdkSessionId);
    f.writeClaudeHistory(THIRD, cdLive.sdkSessionId);
    await f.recordPersistedHistory('grp-q1a-claude-default', cdLive.sdkSessionId);
    await f.runtimeSelection.useScheduledModel(
      'grp-q1a-claude-default',
      { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: 'default', effort: null, fastMode: false },
      { check() {} },
    );
    const cd2 = await f.sendGroupTurn('grp-q1a-claude-default', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'claude scheduled on default');
    assert.equal(cd2.terminal?.type, 'done');
    assert.equal(f.claudeLaunchedAccounts().at(-1), MAIN);
    await updatePool('anthropic', pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== THIRD),
    }));
    const claudeBeforeDefaultRestore = f.claudeLaunchedAccounts().length;
    await assert.rejects(
      f.runtimeSelection.restoreScheduledModel('grp-q1a-claude-default'),
      /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/i,
    );
    assert.equal(f.claudeLaunchedAccounts().length, claudeBeforeDefaultRestore, 'restore after default override must refuse without relaunching primary');

    await writeAccountBindings(['task:grp-q1a-codex'], 'openai', SECOND);
    await f.createSessionRow('grp-q1a-codex', 'codex', 'openai', CODEX_MODEL);
    const o1 = await f.sendGroupTurn('grp-q1a-codex', 'codex', 'openai', CODEX_MODEL, 'codex initial on SECOND');
    assert.equal(o1.terminal?.type, 'done', `q1a o1=${JSON.stringify(o1.terminal)}`);
    assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(SECOND));
    const oLive = f.graph.maker.getSession('grp-q1a-codex');
    assert.ok(oLive?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(SECOND), oLive.sdkSessionId);
    await f.recordPersistedHistory('grp-q1a-codex', oLive.sdkSessionId);

    await f.runtimeSelection.useScheduledModel(
      'grp-q1a-codex',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
      { check() {} },
    );
    const o2 = await f.sendGroupTurn('grp-q1a-codex', 'codex', 'openai', CODEX_MODEL_ALT, 'codex scheduled on THIRD');
    assert.equal(o2.terminal?.type, 'done', `q1a o2=${JSON.stringify(o2.terminal)}`);
    assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));

    await updatePool('openai', pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== SECOND),
    }));
    const codexBeforeRestore = f.codexLaunchedAccounts().length;
    await assert.rejects(
      f.runtimeSelection.restoreScheduledModel('grp-q1a-codex'),
      /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/i,
    );
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeRestore, 'removed ChatGPT account restore must launch zero fallback processes');
    assert.equal(f.codexLaunchedAccounts().includes(MAIN), false, 'removed ChatGPT account restore must never fall back to primary');

    await writeAccountBindings(['task:grp-q1a-codex-default'], 'openai', THIRD);
    await f.createSessionRow('grp-q1a-codex-default', 'codex', 'openai', CODEX_MODEL);
    const od1 = await f.sendGroupTurn('grp-q1a-codex-default', 'codex', 'openai', CODEX_MODEL, 'codex initial on THIRD before default override');
    assert.equal(od1.terminal?.type, 'done');
    const odLive = f.graph.maker.getSession('grp-q1a-codex-default');
    assert.ok(odLive?.sdkSessionId);
    f.writeCodexRollout(f.codexDirOf(THIRD), odLive.sdkSessionId);
    await f.recordPersistedHistory('grp-q1a-codex-default', odLive.sdkSessionId);
    await f.runtimeSelection.useScheduledModel(
      'grp-q1a-codex-default',
      { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: 'default', effort: null, fastMode: false },
      { check() {} },
    );
    const od2 = await f.sendGroupTurn('grp-q1a-codex-default', 'codex', 'openai', CODEX_MODEL_ALT, 'codex scheduled on default');
    assert.equal(od2.terminal?.type, 'done');
    assert.equal(f.codexLaunchedAccounts().at(-1), MAIN);
    await updatePool('openai', pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== THIRD),
    }));
    const codexBeforeDefaultRestore = f.codexLaunchedAccounts().length;
    await assert.rejects(
      f.runtimeSelection.restoreScheduledModel('grp-q1a-codex-default'),
      /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/i,
    );
    assert.equal(f.codexLaunchedAccounts().length, codexBeforeDefaultRestore, 'ChatGPT restore after default override must refuse without relaunching primary');
  });

  await t.test('Q1b: useScheduledModel targeting a removed extra account refuses with zero primary fallback (Claude and ChatGPT)', async st => {
    const f = await createJointFixture(st);
    await f.registerGroup('anthropic');
    await f.registerGroup('openai');

    await updatePool('anthropic', pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== THIRD),
    }));
    await updatePool('openai', pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== THIRD),
    }));

    await writeAccountBindings(['task:grp-q1b-claude'], 'anthropic', SECOND);
    await f.createSessionRow('grp-q1b-claude', 'claude-code', 'anthropic', CLAUDE_MODEL);
    await assert.rejects(
      f.runtimeSelection.useScheduledModel(
        'grp-q1b-claude',
        { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
        { check() {} },
      ),
      /SUBSCRIPTION_ACCOUNT_UNAVAILABLE|MODEL_SELECTION_UNAVAILABLE|unavailable|removed/i,
    );
    assert.equal(readAccountBinding('task:grp-q1b-claude', 'anthropic')?.accountId, SECOND);
    assert.equal(f.claudeLaunchedAccounts().length, 0);

    await writeAccountBindings(['task:grp-q1b-codex'], 'openai', SECOND);
    await f.createSessionRow('grp-q1b-codex', 'codex', 'openai', CODEX_MODEL);
    await assert.rejects(
      f.runtimeSelection.useScheduledModel(
        'grp-q1b-codex',
        { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
        { check() {} },
      ),
      /SUBSCRIPTION_ACCOUNT_UNAVAILABLE|MODEL_SELECTION_UNAVAILABLE|unavailable|removed/i,
    );
    assert.equal(readAccountBinding('task:grp-q1b-codex', 'openai')?.accountId, SECOND);
    assert.equal(f.codexLaunchedAccounts().length, 0);
  });
});

test('15. linked login replacement keeps provider-group Claude and ChatGPT tasks off the old identity before next send or scheduled restore', unix, async t => {
  const f = await createJointFixture(t);
  await f.registerGroup('anthropic');
  await f.registerGroup('openai');

  const linkedClaudeDir = path.join(f.home, 'linked-claude-second');
  fs.cpSync(f.claudeDirOf(SECOND), linkedClaudeDir, { recursive: true });
  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => (account.id !== SECOND
      ? account
      : { ...account, linkedLogin: { directory: linkedClaudeDir, identity: `${SECOND}@example.com` } })),
  }));

  const linkedCodexDir = path.join(f.home, 'linked-codex-second');
  fs.cpSync(f.codexDirOf(SECOND), linkedCodexDir, { recursive: true });
  const codexIdentity = `${SECOND}@example.com`;
  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.map(account => (account.id !== SECOND
      ? account
      : {
        ...account,
        linkedLogin: {
          directory: linkedCodexDir,
          identity: codexIdentity,
          accountKey: codexAccountDisplayKey(codexIdentity, `workspace-${SECOND}`)!,
        },
      })),
  }));

  const secondCodexToken = JSON.parse(fs.readFileSync(path.join(linkedCodexDir, 'auth.json'), 'utf8')).tokens.access_token;

  await writeAccountBindings(['task:grp-linked-claude'], 'anthropic', SECOND);
  await f.createSessionRow('grp-linked-claude', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const c1 = await f.sendGroupTurn('grp-linked-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'linked claude initial');
  assert.equal(c1.terminal?.type, 'done', `linked claude c1=${JSON.stringify(c1.terminal)}`);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, linkedClaudeDir);

  await writeAccountBindings(['task:grp-linked-codex'], 'openai', SECOND);
  await f.createSessionRow('grp-linked-codex', 'codex', 'openai', CODEX_MODEL);
  const o1 = await f.sendGroupTurn('grp-linked-codex', 'codex', 'openai', CODEX_MODEL, 'linked codex initial');
  assert.equal(o1.terminal?.type, 'done', `linked codex o1=${JSON.stringify(o1.terminal)}`);
  assert.ok(f.codexLaunches().at(-1)!.home.includes(`${path.sep}linked-`),
    `linked ChatGPT account should keep history in managed linked home, got ${f.codexLaunches().at(-1)!.home}`);
  assert.notEqual(f.codexLaunches().at(-1)!.home, f.codexDirOf('default'));
  assert.equal(f.codexLaunches().at(-1)!.token, secondCodexToken);

  fs.cpSync(path.join(f.claudeDirOf(THIRD), 'fake-account.json'), path.join(linkedClaudeDir, 'fake-account.json'));
  fs.cpSync(path.join(f.codexDirOf(THIRD), 'auth.json'), path.join(linkedCodexDir, 'auth.json'));

  const claudeBeforeReplaced = f.claudeLaunches().length;
  const c2 = await f.sendGroupTurn('grp-linked-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'linked claude after login replaced');
  assert.equal(c2.terminal?.type ?? 'rejected', c2.terminal ? 'error' : 'rejected',
    `replaced Claude linked login must stop: c2=${JSON.stringify(c2.terminal)}`);
  assert.equal(f.claudeLaunches().length, claudeBeforeReplaced, 'replaced Claude linked login must not launch old identity, THIRD, or primary');

  const codexBeforeReplaced = f.codexLaunches().length;
  const o2 = await f.sendGroupTurn('grp-linked-codex', 'codex', 'openai', CODEX_MODEL, 'linked codex after login replaced');
  assert.equal(o2.terminal?.type ?? 'rejected', o2.terminal ? 'error' : 'rejected',
    `replaced ChatGPT linked login must stop: o2=${JSON.stringify(o2.terminal)}`);
  assert.equal(f.codexLaunches().length, codexBeforeReplaced, 'replaced ChatGPT linked login must not launch old token, THIRD, or primary');

  const cLive = f.graph.maker.getSession('grp-linked-claude');
  if (cLive?.sdkSessionId) {
    f.writeClaudeHistory(SECOND, cLive.sdkSessionId);
    await f.recordPersistedHistory('grp-linked-claude', cLive.sdkSessionId);
  }
  await f.runtimeSelection.useScheduledModel(
    'grp-linked-claude',
    { agentKind: 'codex', providerId: 'openai', model: CODEX_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
    { check() {} },
  );
  const cOverride = await f.sendGroupTurn('grp-linked-claude', 'codex', 'openai', CODEX_MODEL_ALT, 'override to healthy THIRD while SECOND replaced');
  assert.equal(cOverride.terminal?.type, 'done', `override to healthy THIRD=${JSON.stringify(cOverride.terminal)}`);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));

  const claudeBeforeReplacedRestore = f.claudeLaunches().length;
  await openOnly('anthropic', SECOND);
  await f.runtimeSelection.restoreScheduledModel('grp-linked-claude');
  const cRestored = await f.sendGroupTurn('grp-linked-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'restore to replaced linked Claude');
  assert.equal(cRestored.terminal?.type ?? 'rejected', cRestored.terminal ? 'error' : 'rejected',
    `restore to replaced linked Claude must stop: cRestored=${JSON.stringify(cRestored.terminal)}`);
  assert.equal(f.claudeLaunches().length, claudeBeforeReplacedRestore);

  const oLive = f.graph.maker.getSession('grp-linked-codex');
  const oLinkedHome = f.codexLaunches().find(launch => launch.home.includes(`${path.sep}linked-`))?.home;
  if (oLive?.sdkSessionId && oLinkedHome) {
    f.writeCodexRollout(oLinkedHome, oLive.sdkSessionId);
    await f.recordPersistedHistory('grp-linked-codex', oLive.sdkSessionId);
  }
  await openOnly('anthropic', THIRD);
  await f.runtimeSelection.useScheduledModel(
    'grp-linked-codex',
    { agentKind: 'claude-code', providerId: 'anthropic', model: CLAUDE_MODEL_ALT, accountId: THIRD, effort: null, fastMode: false },
    { check() {} },
  );
  const oOverride = await f.sendGroupTurn('grp-linked-codex', 'claude-code', 'anthropic', CLAUDE_MODEL_ALT, 'override linked codex to healthy Claude THIRD');
  assert.equal(oOverride.terminal?.type, 'done', `override linked codex to healthy Claude THIRD=${JSON.stringify(oOverride.terminal)}`);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(THIRD));

  const codexBeforeReplacedRestore = f.codexLaunches().length;
  await openOnly('openai', SECOND, 'default');
  await f.runtimeSelection.restoreScheduledModel('grp-linked-codex');
  const oRestored = await f.sendGroupTurn('grp-linked-codex', 'codex', 'openai', CODEX_MODEL, 'restore to replaced linked ChatGPT');
  assert.equal(oRestored.terminal?.type, 'done', JSON.stringify(oRestored.terminal));
  assert.deepEqual([[...new Set(f.codexLaunchedAccounts().slice(codexBeforeReplacedRestore))], f.receivedBy('restore to replaced linked ChatGPT', 'linked codex initial')],
    [[MAIN], [[MAIN, 'with the conversation']]], 'the restored task goes on with another account, never the replaced login');
  assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);

  const seenFactsArgs: Array<{ provider: string; accountId: string; fresh?: boolean; reservePercent?: number }> = [];
  const alloc = createGroupAccountAllocation({
    owner: () => 'owner-check',
    create: () => ({
      acquire: (async () => assert.fail('unused')) as never,
      readSubscriptionPoolScheduling: (async () => assert.fail('unused')) as never,
      memoryCooling: () => undefined,
      close: async () => {},
    }),
  });
  const wrappedFacts = alloc.accountFacts(() => ({
    facts: async (provider, accountId, _check, options) => {
      seenFactsArgs.push({ provider, accountId, ...options });
      return null;
    },
    known: () => null,
    rejectCredential: () => false,
    invalidate: () => {},
    onAccountChange: () => () => {},
    close: () => {},
  }))({
    owner: () => 'owner-check',
    held: () => false,
    holdGeneration: () => 0,
  });
  await wrappedFacts.facts('openai', SECOND, () => {}, { fresh: true, reservePercent: 15 });
  assert.deepEqual(seenFactsArgs, [{ provider: 'openai', accountId: SECOND, fresh: true, reservePercent: 15 }]);
  await alloc.close();
});

test('16. wired provider-group reads and launches share activeHostSubscriptionAccounts().facts across hold and owner restart without closing shared instance', unix, async t => {
  const f = await createJointFixture(t);
  await f.registerGroup('anthropic');
  await f.registerGroup('openai');

  const shared = activeHostSubscriptionAccounts();
  assert.ok(shared, 'codexRuntime registers activeHostSubscriptionAccounts()');
  const poolFacts = f.groupOwner.pool?.accountFacts;
  assert.ok(poolFacts, 'wired groupOwner builds pool.accountFacts from shared adapter');
  assert.equal(typeof poolFacts.credentialOf, 'function', 'group facts adapter forwards credentialOf from shared facts');

  await writeAccountBindings(['task:grp-shared-claude'], 'anthropic', SECOND);
  await f.createSessionRow('grp-shared-claude', 'claude-code', 'anthropic', CLAUDE_MODEL);
  const c1 = await f.sendGroupTurn('grp-shared-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'shared facts claude initial');
  assert.equal(c1.terminal?.type, 'done', `test16 c1=${JSON.stringify(c1.terminal)}`);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
  assert.equal(poolFacts.known('anthropic', SECOND)?.identity, `${SECOND}@example.com`);
  assert.equal(shared.facts.known('anthropic', SECOND)?.identity, `${SECOND}@example.com`);

  await writeAccountBindings(['task:grp-shared-codex'], 'openai', THIRD);
  await f.createSessionRow('grp-shared-codex', 'codex', 'openai', CODEX_MODEL);
  const o1 = await f.sendGroupTurn('grp-shared-codex', 'codex', 'openai', CODEX_MODEL, 'shared facts codex initial');
  assert.equal(o1.terminal?.type, 'done', `test16 o1=${JSON.stringify(o1.terminal)}`);
  assert.equal(f.codexLaunches().at(-1)!.home, f.codexDirOf(THIRD));
  assert.equal(poolFacts.known('openai', THIRD)?.identity, `${THIRD}@example.com`);
  assert.equal(shared.facts.known('openai', THIRD)?.identity, `${THIRD}@example.com`);

  const observedPostHoldChanges: string[] = [];
  const offPostHold = poolFacts.onAccountChange(change => observedPostHoldChanges.push(change.reason));
  t.after(() => offPostHold());

  f.setHeld(true);
  assert.equal(poolFacts.known('anthropic', SECOND), null, 'group facts returns null during profile hold');
  await assert.rejects(poolFacts.facts('anthropic', SECOND, () => {}), /PRECONDITION_FAILED/);
  await f.releaseHeld();
  shared.loginChanged('anthropic', false);
  assert.deepEqual(observedPostHoldChanges, ['login'], 'release via profileWritableListeners re-subscribes immediately before any group read');
  assert.equal(poolFacts.known('anthropic', SECOND), null, 'hold generation bump dropped shared cache until next fresh read');
  const c2 = await f.sendGroupTurn('grp-shared-claude', 'claude-code', 'anthropic', CLAUDE_MODEL, 'shared facts claude after hold');
  assert.equal(c2.terminal?.type, 'done', `test16 c2=${JSON.stringify(c2.terminal)}`);
  assert.equal(f.claudeLaunches().at(-1)!.configDir, f.claudeDirOf(SECOND));
  assert.equal(poolFacts.known('anthropic', SECOND)?.identity, `${SECOND}@example.com`, 'group facts re-attaches cleanly after hold release');
  assert.equal(shared.facts.known('anthropic', SECOND)?.identity, `${SECOND}@example.com`);

  await f.groupOwner.close();
  await assert.rejects(poolFacts.facts('anthropic', SECOND, () => {}), /PRECONDITION_FAILED/);
  assert.equal(poolFacts.known('anthropic', SECOND), null);
  assert.equal(shared.facts.known('anthropic', SECOND)?.identity, `${SECOND}@example.com`,
    'closing groupOwner must not close shared activeHostSubscriptionAccounts().facts');
  const stillAlive = await shared.facts.facts('anthropic', SECOND, () => {});
  assert.equal(stillAlive?.authenticated, true);
  assert.equal(stillAlive?.identity, `${SECOND}@example.com`);
  assert.equal(f.claudeLaunchedAccounts().includes(MAIN), false);
  assert.equal(f.codexLaunchedAccounts().includes(MAIN), false);
});
