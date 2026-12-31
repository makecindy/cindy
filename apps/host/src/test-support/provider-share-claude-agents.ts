import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setAnthropicDiscoveredModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { closeCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { accountDirectory, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { createHostClaudeProxyRuntime } from '../agent/claude-proxy-runtime.js';
import { createHostSubscriptionFastPolicies } from '../agent/codex-runtime.js';
import { HOST_TEST_SYSTEM_CODEX_AUTH_ENV } from '../agent/codex-system-login.js';
import { createHostMcpRuntime } from '../agent/mcp-runtime.js';
import { createHostProviderConfig } from '../agent/provider-config.js';
import { createHostAgentGraph, type HostAgentGraphOptions } from '../agent/runtime.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { codec } from './provider-share-world.js';

export interface ClaudeAccountState { readonly signedIn?: boolean; readonly usedPercent?: number }

const claudeProgram = (log: string, model: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const configDir = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? '';
const args = process.argv.slice(2);
const file = path.join(configDir || path.join(process.env.HOME, '.claude'), 'fake-account.json');
const account = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const record = kind => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, configDir }) + '\\n');
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (args.includes('status')) {
  send(account().signedIn ? { loggedIn: true, authMethod: 'claude.ai', email: account().email, subscriptionType: 'max' } : { loggedIn: false });
} else if (args.includes('stream-json')) {
  const base = { session_id: '11111111-2222-4333-8444-' + String(process.pid).padStart(12, '0'), uuid: '11111111-2222-4333-8444-555555555555' };
  const ended = { ...base, duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: 'end_turn', total_cost_usd: 0, modelUsage: {}, permission_denials: [] };
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      const { subtype } = message.request;
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: subtype === 'get_usage'
        ? { subscription_type: 'max', rate_limits: account().rateLimits }
        : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
    } else if (message.type === 'user') {
      record('turn');
      if (!account().signedIn) {
        send({ type: 'result', subtype: 'error_during_execution', ...ended, is_error: true, result: 'Not logged in · Please run /login', usage: { input_tokens: 0, output_tokens: 0 } });
        return;
      }
      send({ type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: ${JSON.stringify(model)},
        permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.0.0' });
      send({ type: 'assistant', ...base, parent_tool_use_id: null, message: { id: 'msg', type: 'message', role: 'assistant', model: ${JSON.stringify(model)},
        content: [{ type: 'text', text: 'reply:1' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      send({ type: 'result', subtype: 'success', ...ended, is_error: false, result: 'reply:1', usage: { input_tokens: 1, output_tokens: 1 } });
    }
  });
}
`;

export async function createShareClaudeAgents(t: Pick<TestContext, 'after'>, input: {
  readonly profile: string; readonly owner: string; readonly model: string;
  readonly accounts: { readonly main: ClaudeAccountState; readonly second: ClaudeAccountState };
  held(): boolean; holdGeneration(): number;
  readonly graph?: Partial<HostAgentGraphOptions>;
}) {
  const home = path.join(input.profile, 'agent-home');
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  for (const dir of ['.claude', '.codex']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  process.env.HOME = process.env.USERPROFILE = home;
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_OFFICIAL_SHARED_PROFILE']) delete process.env[key];
  process.env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV] = path.join(home, '.codex', 'auth.json');

  const second = `cindy-${createHash('sha256').update(input.owner).digest('hex').slice(0, 12)}-22222222-2222-4222-8222-222222222222`;
  const directory = { main: () => path.join(home, '.claude'), second: () => accountDirectory('anthropic', second) };
  const setAccount = (name: 'main' | 'second', { signedIn = true, usedPercent = 10 }: ClaudeAccountState) => {
    fs.mkdirSync(directory[name](), { recursive: true });
    fs.writeFileSync(path.join(directory[name](), 'fake-account.json'), JSON.stringify({ signedIn, email: `${name}@example.invalid`,
      rateLimits: Object.fromEntries((['five_hour', 'seven_day'] as const).map(window =>
        [window, { utilization: usedPercent, resets_at: new Date(Date.now() + 3_600_000).toISOString() }])) }));
  };
  setAccount('main', input.accounts.main);
  setAccount('second', input.accounts.second);
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: input.profile, ownerId: input.owner, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, input.owner);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  resetClaudeCliLoginStatusForTest();
  t.after(() => resetClaudeCliLoginStatusForTest());
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  await updatePool('anthropic', pool => ({ ...pool, strategy: 'order', accounts: ['default', second].map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));

  const log = path.join(input.profile, 'claude-calls.jsonl');
  const binary = path.join(input.profile, 'claude');
  fs.writeFileSync(binary, claudeProgram(log, input.model), { mode: 0o755 });
  const harnessRoot = path.join(input.profile, 'harnesses');
  const ripgrep = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(ripgrep, { recursive: true });
  fs.writeFileSync(path.join(ripgrep, 'rg'), '', { mode: 0o755 });

  const signIn = async () => {
    const config = createHostProviderConfig({
      profileDir: input.profile, ownerId: input.owner, credentials: await createCredentialStore({ userDataDir: input.profile, codec }),
      openExternal: async () => { throw new Error('this fixture never opens a browser'); },
      isProfileHeld: input.held, profileHoldGeneration: input.holdGeneration, getClaudeBinary: () => binary, getCodexBinary: () => null, publish: () => {},
    });
    setAnthropicDiscoveredModels([{ id: input.model, name: input.model, contextWindow: 200_000,
      supportsFastMode: false, supportsUltrafastMode: false, efforts: [], defaultEffort: null }] as never);
    await config.list();
    return config;
  };
  t.after(() => setAnthropicDiscoveredModels([]));
  let config: Awaited<ReturnType<typeof signIn>>;
  let graph: ReturnType<typeof createHostAgentGraph>;
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  const claudeProxy = createHostClaudeProxyRuntime({
    profileDir: input.profile, gateway: () => null,
    fastRequestPolicy: createHostSubscriptionFastPolicies({ groups: { readProviderGroup: () => null }, bindings: { readProviderGroupBinding: () => null } } as never).requestPolicy,
    isOpenAiSubscriptionProviderId: () => false, subscriptions: null, resolveTaskId: () => null,
  } as never);
  await claudeProxy.ready();
  async function start() {
    config = await signIn();
    graph = createHostAgentGraph({
      userDataDir: input.profile, harnessRoot, gateway: null, getManagedSkills: () => [], binaryPath: () => binary, claudeProxy, mcpRuntime, mcpProviders: [],
      storage: new OwnerSessionStorage({ db: () => getDbClient() }), isProfileHeld: input.held, providerConfig: config, ...input.graph,
    } as never);
  }
  async function stop() {
    await graph.maker.shutdown?.();
    await config.close();
  }
  await start();
  t.after(async () => {
    await stop().catch(() => undefined);
    await claudeProxy.close();
    await mcpRuntime.close();
    await closeCliProxyBridge();
  });

  return {
    get maker() { return graph.maker; }, second, setAccount, config: () => config,
    signOut: stop, signIn: start,
    turns(): Array<'main' | 'second'> {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => (JSON.parse(line) as { configDir: string }).configDir)
        .map(dir => dir === directory.second() ? 'second' : 'main');
    },
  };
}
