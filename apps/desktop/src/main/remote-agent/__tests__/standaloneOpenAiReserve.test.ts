import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { providerShareGuestPeer } from '@cindy/device-link';
import { AgentNotAuthenticatedError, AgentStartupStoppedError, Maker, TurnDispatchRejectedError, type AgentEvent, type AgentSessionHandle, type BaseAgent, type Session, type SessionMeta, type SessionStorage, type StartSessionOptions } from '@cindy/maker-core';
import { BUNDLED_CATALOG, buildRegistry, buildUserProvider, type Catalog } from '@cindy/model-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  root: '',
  owner: 'owner-0',
  catalog: { providers: [] } as unknown as Catalog,
  readUsage: vi.fn(),
  warn: vi.fn(),
  pluginLeft: {} as Record<string, number | null>,
}));

vi.mock('electron', () => ({
  app: { getPath: () => env.root, getAppPath: () => env.root, isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn(), getSystemIdleState: () => 'active' },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock(import('../../appSessionState.js'), async original => ({
  ...await original(),
  activeOwnerScopeKey: () => env.owner,
  getActiveAppSession: () => ({ dataOwnerId: env.owner, generation: 1 }) as never,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(env.root, 'owners', env.owner, ...parts),
}));
vi.mock(import('../../ownerContext.js'), async original => ({
  ...await original(), ownerScopedPath: (...parts: string[]) => path.join(env.root, 'owners', env.owner, ...parts),
}));
vi.mock(import('../../maker-host/active-catalog.js'), async original => ({
  ...await original(), getActiveCatalog: () => env.catalog,
}));
vi.mock(import('../../subscription-accounts/nativeCli.js'), async original => ({
  ...await original(), readNativeAccountUsage: env.readUsage,
  readNativeAccount: async () => ({ authenticated: true, authSource: 'oauth' }) as never,
}));
vi.mock(import('../../logger.js'), async original => {
  const actual = await original();
  return { ...actual, createLogger: (...args: Parameters<typeof actual.createLogger>) => {
    const logger = actual.createLogger(...args);
    return args[0] === 'remote-agent:host' ? Object.assign(Object.create(logger), { warn: env.warn }) : logger;
  } };
});
vi.mock(import('../../subscription-accounts/placement.js'), async original => {
  const actual = await original();
  return { ...actual, resolveSubscriptionPoolProvider: vi.fn(actual.resolveSubscriptionPoolProvider) };
});
vi.mock(import('../../plugin-engine-accounts/runtime.js'), async original => {
  const actual = await original();
  return { ...actual, readBoundPluginEngineReserveHold: vi.fn(actual.readBoundPluginEngineReserveHold) };
});
vi.mock(import('../../cindy-brain/pluginHarnesses.js'), async original => {
  const left = (dir?: string) => env.pluginLeft[dir ? path.basename(dir) : 'default'];
  return { ...await original(),
    getPluginHarnessRegistry: () => ({ list: () => [{ key: 'acme:engine', ghostId: 'acme', harnessId: 'engine', name: 'Acme', protocol: 'acp',
      availability: { state: 'available' }, reportsUsage: true, accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } }],
    onChange: () => () => {} }) as never,
    readPluginHarnessAccountStatus: async (_key, dir) => ({ state: left(dir) === undefined ? 'signed-out' : 'signed-in' }) as never,
    readPluginHarnessUsage: async (_key, dir, options) => {
      const remainingPercent = left(dir);
      if (remainingPercent == null) { options?.onWorkerFailure?.(); return null; }
      const usage = { updatedAt: Date.now(), windows: [{ label: '5h', remainingPercent, windowMinutes: 300, resetsAt: Date.now() + 86_400_000 }] };
      options?.onProbeResult?.(usage as never, Date.now());
      return usage as never;
    } };
});
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'self', remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({}));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../../cindy-evaluate/remoteDecisionHost.js', () => ({}));
vi.mock('../../device-link/providerShareUsageStore.js', () => ({ installProviderShareUsageStore: () => ({}) }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: vi.fn(), requestUtilityText: vi.fn() }));

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.js';
import { createMakerSendTransaction, type MakerSendTransactionDeps } from '../../maker-ipc/makerSendTransaction.js';
import { classifySteerFailure } from '../../maker-ipc/steerDeliveryCore.js';
import { legacyCodexAccountHome } from '../../maker-host/codex-account-path.js';
import { parseCodexAccountIdentity } from '../../maker-host/codex-auth-identity.js';
import { readModelGroupsConfig, setModelGroupSourceCatalog, writeModelGroupsConfig } from '../../model-groups/store.js';
import { requireInheritedAutoReservePercent } from '../../device-link/providerShareReserveRuntime.js';
import { autoRouteIdForProviderReserve } from '../../device-link/providerShareReserveCore.js';
import { createSubscriptionProvider, placeSubscriptionAccount, resolveSubscriptionPoolProvider } from '../../subscription-accounts/placement.js';
import { accountDirectory, accountOwnerPrefix, readAccountBinding, updatePool, writeAccountBindings } from '../../subscription-accounts/store.js';
import { readBoundPluginEngineReserveHold, resetPluginEngineAccountsRuntimeForTests } from '../../plugin-engine-accounts/runtime.js';
import { updatePluginEnginePool, writePluginEngineBindings } from '../../plugin-engine-accounts/store.js';
import { withSubscriptionAccounts } from '../../subscription-accounts/agent.js';
import { createSubscriptionAccountAgents } from '../../subscription-accounts/agentCore.js';
import { pluginEngineProviderId } from '../../../shared/pluginEngines.js';
import { RemoteAgentPoller, RemoteAgentRunClient } from '../controller/runClient.js';
import { hostedStartOptions } from '../host/hostedStartOptions';
import * as runHost from '../host/runHost';
import { GROUP_SWITCH_STATE_KEY } from '../host/groupRelay.js';
import { setProviderConnectionIcon } from '../../maker-host/provider-presentation-store.js';
import { installRemoteAgentHost } from '../host/service';

const MODEL = 'gpt-5.5';
const EXTRA = 'openai-extra';
const PLUGIN = pluginEngineProviderId('acme:engine');
const RESERVE = 20;
const RESERVED = 'the shared provider has reached its owner quota reserve';
const MINUTE = 60_000;
const hosts: ReturnType<typeof runHost.createRemoteAgentHost>[] = [];
const clients: RemoteAgentRunClient[] = [];
let sequence = 0;

const home = () => legacyCodexAccountHome(env.root, env.owner, EXTRA);
const jwt = (payload: object) => ['{"alg":"none"}', JSON.stringify(payload), 'sig']
  .map(part => Buffer.from(part).toString('base64url')).join('.');

function signIn(login: string) {
  fs.mkdirSync(home(), { recursive: true });
  const auth = JSON.stringify({ tokens: {
    access_token: `token-${login}-${sequence += 1}`,
    id_token: jwt({ sub: login, email: `${login}@example.com`,
      'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${login}` } }),
  } });
  fs.writeFileSync(path.join(home(), 'auth.json'), auth);
  fs.writeFileSync(path.join(home(), 'account.json'), JSON.stringify(parseCodexAccountIdentity(auth)));
}
const authFile = () => path.join(home(), 'auth.json');
const cutShort = (file: string) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 20));
const damage = {
  'is cut short': () => cutShort(authFile()),
  'cannot be read': () => { fs.rmSync(authFile()); fs.mkdirSync(authFile()); },
  'belongs to another account': () => {
    const saved = fs.readFileSync(path.join(home(), 'account.json'));
    signIn('second');
    fs.writeFileSync(path.join(home(), 'account.json'), saved);
  },
};
const damaged = Object.keys(damage) as (keyof typeof damage)[];
const signOut = () => fs.rmSync(path.join(home(), 'auth.json'));
const signedInAs = () => parseCodexAccountIdentity(fs.readFileSync(path.join(home(), 'auth.json'), 'utf8'))!.label.split('@')[0];

const quota = (usedPercent: number) => ({ codexUsage: { webSnapshot: null, appServerBuckets: { codex: {
  limitId: 'codex', limitName: null, updatedAt: Date.now(), secondary: null,
  primary: { usedPercent, windowMinutes: 10_080, resetsAt: Math.floor(Date.now() / 1000) + 86_400 },
} } } });
const unreadable = async () => { throw new Error('usage endpoint unavailable'); };

function desktopHostDeps(refreshModelCatalog?: () => Promise<unknown>) {
  const capture = vi.spyOn(runHost, 'createRemoteAgentHost').mockImplementationOnce(() => { throw new Error('captured'); });
  try {
    expect(() => installRemoteAgentHost({ userDataDir: env.root, settleContextWindowBudget: () => null, refreshModelCatalog,
      getMaker: () => { throw new Error('unexpected'); } })).toThrow('captured');
    return capture.mock.calls[0][0];
  } finally { capture.mockRestore(); }
}

async function connectStartupTools(tunnel: { url: string; token: string }) {
  for (const [id, method] of [[1, 'initialize'], [2, 'tools/list']] as const) {
    const response = await fetch(`${tunnel.url}/mcp/cindy_exec`, {
      method: 'POST', headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }),
    });
    await response.arrayBuffer();
  }
}

async function chat({ kind = 'codex', guest = true, reserve = RESERVE, providerId = EXTRA, refresh, check, steer }: {
  kind?: 'codex' | 'claude-code' | 'pi' | 'acp'; guest?: boolean; reserve?: number; providerId?: string;
  refresh?: () => Promise<unknown>; check?: runHost.RemoteAgentHostDeps['checkHostedReserve'];
  steer?: () => Promise<void>;
} = {}) {
  const desktop = desktopHostDeps(refresh);
  const offers: unknown[] = [];
  const reached: string[] = [];
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const handle = {
    id: 'native', agentKind: kind, model: MODEL, setInteractionResolver() {},
    send: async () => { reached.push('send'); },
    steer: async () => { reached.push('steer'); await steer?.(); },
    compactSession: async () => { reached.push('compactSession'); },
    abort: async () => {}, close: async () => finish(),
    events: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> { await closed; } }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
  } as unknown as AgentSessionHandle;
  const engine = { kind, startSession: async () => handle } as unknown as BaseAgent;
  const agent = readAccountBinding('native:native', 'openai') ? engine : withSubscriptionAccounts(engine);
  const host = runHost.createRemoteAgentHost({
    checkHostedReserve: check ?? desktop.checkHostedReserve, canSwitchLocalAccount: desktop.canSwitchLocalAccount, isAgentAvailable: () => true, log: { info() {}, warn: env.warn } as never,
    pluginEngines: { canUse: () => true, isOffered: () => true, start: async input => { await connectStartupTools(input.tunnel); return handle; } },
    startHosted: input => agent.startSession(hostedStartOptions(input)),
    runsRoot: path.join(env.root, 'runs'), captureOwner: () => env.owner, isOwnerCurrent: () => true,
    isControllerAuthorized: () => true, controllerTrust: () => guest ? 'guest' : 'owner',
    providerAccess: { resolve: async () => providerId, isAllowed: () => true },
    bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: [MODEL], release() {} }),
  });
  hosts.push(host);
  const peer = guest ? providerShareGuestPeer('share', 'member', 'guest-device') : 'my-other-computer';
  const poller = new RemoteAgentPoller(async args =>
    JSON.parse(JSON.stringify(await host.handle(peer, JSON.parse(JSON.stringify(args[0]))) ?? null)));
  const client = new RemoteAgentRunClient(randomUUID(), poller, {
    onEvent() {}, onState: state => { if (GROUP_SWITCH_STATE_KEY in state) offers.push(state); }, onRequest: async request => request.type === 'http'
      ? { type: 'http', status: 200, headers: [['content-type', 'application/json']], body: Buffer.from('{}').toString('base64') }
      : { type: 'callback', value: undefined }, onWs() {}, onClosed() {},
  }, randomUUID);
  clients.push(client);
  await client.open(kind, { sessionId: 'task', virtualWorkspace: true, acceptsGroupSwitch: true,
    options: { model: MODEL, providerId, ...(guest ? {} : { subscriptionReservePercent: reserve }) },
    workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' },
    projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [] });
  const call = (method: 'send' | 'steer' | 'compactSession', message: unknown = { content: 'hello', attachments: [] }) =>
    client.call(method, method === 'compactSession' ? [] : [message]);
  return { reached, offers, call };
}

const withImage = { content: [{ type: 'image', attachment: 0 }], attachments: [{ data: 'AAAA', ext: 'png' }] };
function whileSavingAttachment(change: () => void) {
  const write = fs.promises.writeFile;
  return vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
    change();
    return write(...args);
  });
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  env.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-standalone-reserve-'));
  env.owner = `owner-${sequence += 1}`;
  env.catalog = { providers: [buildUserProvider({ id: EXTRA, name: 'Extra', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses', models: [{ id: MODEL, name: MODEL }] } },
  } as never, { modelRegistry: BUNDLED_CATALOG.modelRegistry })] } as unknown as Catalog;
  fs.mkdirSync(path.join(env.root, 'owners', env.owner), { recursive: true });
  setModelGroupSourceCatalog({ views: buildRegistry(env.catalog, {} as never), agents: ['codex'], available: () => true });
  writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: { 'auto:openai': RESERVE } });
  env.readUsage.mockReset();
  env.warn.mockReset();
  signIn('first');
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.abandon('test-finished');
  await Promise.all(hosts.splice(0).map(host => host.dispose()));
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(env.root, { recursive: true, force: true });
});

function localTask({ kind = 'codex', options }: {
  kind?: 'codex' | 'claude-code' | 'pi'; options?: Partial<StartSessionOptions>;
} = {}) {
  const reached: string[] = [];
  const engineStarted = vi.fn(async () => ({
    id: 'native', agentKind: kind, model: MODEL,
    send: async () => { reached.push('send'); },
    compactSession: async () => { reached.push('compactSession'); },
    setModel: async () => {}, abort: async () => {}, close: async () => {},
  } as unknown as AgentSessionHandle));
  const agent = withSubscriptionAccounts({ kind, startSession: engineStarted } as unknown as BaseAgent, {
    getState: async () => ({ authenticated: true, authSource: 'oauth' }),
  });
  const start = () => agent.startSession({ sessionId: 'local-task', providerId: EXTRA, model: MODEL, workingDir: env.root, ...options } as StartSessionOptions);
  return { reached, engineStarted, start };
}

async function localChat(input: Parameters<typeof localTask>[0] = {}) {
  const { reached, start } = localTask(input);
  const task = await start();
  return { reached, task, compact: () => task.compactSession!(),
    send: (options?: Parameters<AgentSessionHandle['send']>[1]) => task.send({ type: 'user', content: 'hello' }, options) };
}

describe('chats on this computer with an OpenAI connection outside the account pool', () => {
  const saveReserve = (percent: number) => writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: { 'auto:openai': percent } });

  const lowAfterStart = async (input?: Parameters<typeof localTask>[0]) => {
    env.readUsage.mockImplementation(async () => quota(10));
    const chat = await localChat(input);
    signIn('second');
    env.readUsage.mockReset();
    env.readUsage.mockImplementation(async () => quota(85));
    return chat;
  };

  it.each(['codex', 'claude-code', 'pi'] as const)('does not start %s below the smart routing reserve', async kind => {
    env.readUsage.mockImplementation(async () => quota(85));
    const task = localTask({ kind });

    const failure = await task.start().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AgentStartupStoppedError);
    expect(String(failure)).toMatch(/belowReserve/);
    expect(task.engineStarted).not.toHaveBeenCalled();
    expect(env.readUsage).toHaveBeenCalledWith('openai', home());
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('stops a running task at the smart routing reserve on %s', async kind => {
    const chat = await lowAfterStart({ kind });

    await expect(chat.send()).rejects.toThrow(/belowReserve/);
    await expect(chat.compact()).rejects.toThrow(/belowReserve/);

    expect(chat.reached).toEqual([]);
  });

  it('sends above the reserve and without one', async () => {
    env.readUsage.mockImplementation(async () => quota(79));
    const chat = await localChat();
    await chat.send();
    expect(env.readUsage).toHaveBeenCalledTimes(1);

    saveReserve(0);
    signIn('second');
    env.readUsage.mockImplementation(async () => quota(100));
    await chat.send();

    expect(chat.reached).toEqual(['send', 'send']);
    expect(env.readUsage).toHaveBeenCalledTimes(1);
  });

  it('holds the message while the quota cannot be read', async () => {
    const chat = await lowAfterStart();
    env.readUsage.mockImplementation(unreadable);

    await expect(chat.send()).rejects.toThrow(/quotaUnreadable/);

    expect(chat.reached).toEqual([]);
    expect(env.readUsage).toHaveBeenCalledTimes(2);
  });

  it('leaves a signed-out connection to the engine', async () => {
    signOut();
    const chat = await localChat();

    await chat.send();

    expect(chat.reached).toEqual(['send']);
  });

  it('checks an older task that resumes on the connection without a saved account', async () => {
    const id = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-00000000000c`;
    await updatePool('openai', pool => ({ ...pool, legacyCodexAccounts: { [EXTRA]: id },
      accounts: [...pool.accounts, { id, paused: false, limit: 4, weight: 1 }] }));
    await placeSubscriptionAccount('openai', id, EXTRA);
    const chat = await lowAfterStart({ options: { resumeSessionId: 'older-thread' } });

    await expect(chat.send()).rejects.toThrow(/belowReserve/);

    expect(readAccountBinding('native:older-thread', 'openai')).toBeUndefined();
    expect(chat.reached).toEqual([]);
  });

  it.each(['stop', 'close', 'cancel'] as const)('does not wait for the quota or send after the user picks %s', async action => {
    const chat = await lowAfterStart();
    const reading = Promise.withResolvers<ReturnType<typeof quota>>();
    env.readUsage.mockImplementation(() => reading.promise);
    const cancel = new AbortController();
    const refused = expect(chat.send({ signal: cancel.signal })).rejects.toThrow(TurnDispatchRejectedError);
    await vi.waitFor(() => expect(env.readUsage).toHaveBeenCalled());

    if (action === 'stop') await chat.task.abort();
    else if (action === 'close') await chat.task.close();
    else cancel.abort();
    await refused;

    reading.resolve(quota(10));
    await reading.promise;
    expect(chat.reached).toEqual([]);
    if (action === 'close') return;
    await chat.send();
    expect(chat.reached).toEqual(['send']);
  });

  it('follows the connection picked while the quota is being read', async () => {
    const chat = await lowAfterStart({ kind: 'pi' });
    const reading = Promise.withResolvers<ReturnType<typeof quota>>();
    env.readUsage.mockImplementation(() => reading.promise);
    const sending = chat.send();
    await vi.waitFor(() => expect(env.readUsage).toHaveBeenCalled());

    await chat.task.setModel!('other-model', { providerId: 'own-key' });
    reading.resolve(quota(85));
    await sending;

    expect(chat.reached).toEqual(['send']);
  });

  it('leaves the check for another computer\'s message to the remote host', async () => {
    env.readUsage.mockImplementation(async () => quota(85));
    const chat = await localChat({ options: { deviceHosted: { workingDir: '/controller' } } as Partial<StartSessionOptions> });

    await chat.send();

    expect(chat.reached).toEqual(['send']);
    expect(env.readUsage).not.toHaveBeenCalled();
  });
});

const saveReserves = (percent: number) => writeModelGroupsConfig({ ...readModelGroupsConfig(),
  autoReservePercent: { 'auto:openai': percent, 'auto:anthropic': percent } });
const claudeQuota = (usedPercent: number) => ({ claudeUsage: { updatedAt: Date.now(), sevenDay: null, scoped: [],
  fiveHour: { utilization: usedPercent, resetsAt: new Date(Date.now() + 86_400_000).toISOString() } } });
const logins = {
  'a separate login': { kind: 'codex', providerId: EXTRA, quota, pool: async () => {} },
  'the main login': { kind: 'claude-code', providerId: 'anthropic', quota: claudeQuota, pool: async () => {} },
  'an account pool': { kind: 'claude-code', providerId: 'anthropic', quota: claudeQuota,
    pool: () => updatePool('anthropic', pool => pool) },
} as const;
const everyLogin = Object.keys(logins) as (keyof typeof logins)[];

async function queuedTask(login: keyof typeof logins, nativeId = 'native') {
  const { kind, providerId, quota: reading, pool } = logins[login];
  await pool();
  saveReserves(RESERVE);
  const model = kind === 'codex' ? MODEL : 'claude-sonnet-5-6';
  const id = 'queued-task';
  const delivered: string[] = [];
  const launched: Session[] = [];
  const closed = vi.fn();
  const starting = vi.fn();
  const started = vi.fn(async () => {
    let wake = Promise.withResolvers<void>();
    const events: AgentEvent[] = [];
    let open = true;
    return {
      id: nativeId, agentKind: kind, model, setInteractionResolver() {}, isTurnRunning: () => false, abort: async () => {},
      send: async (message: { content: unknown }) => {
        delivered.push(typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
        await outcome.reply;
        events.push(outcome.fails ? { type: 'error', source: kind, data: { message: 'the model stopped', isTerminal: true } } : { type: 'done', source: kind, data: {} });
        if (outcome.fails) events.push({ type: 'done', source: kind, data: {} });
        wake.resolve();
      },
      close: async () => { closed(); open = false; wake.resolve(); },
      async *events() {
        while (open || events.length) {
          if (!events.length) { await wake.promise; wake = Promise.withResolvers<void>(); }
          yield* events.splice(0);
        }
      },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    } as unknown as AgentSessionHandle;
  });
  const outcome = { fails: false, reply: Promise.resolve() };
  const rows = new Map<string, SessionMeta>();
  const storage = {
    create: async (row: SessionMeta) => { rows.set(row.id, { ...row, createdAt: new Date() } as never); return rows.get(row.id)!; },
    get: async (sid: string) => rows.get(sid) ?? null,
    update: async (sid: string, patch: Partial<SessionMeta>) => { rows.set(sid, { ...rows.get(sid)!, ...patch }); return rows.get(sid)!; },
    compareAndClearSdkSessionId: async () => false,
    list: async () => [...rows.values()], delete: async () => {},
  } as unknown as SessionStorage;
  const quiet = { info() {}, warn() {}, debug() {}, error() {}, child: () => quiet } as never;
  const maker = new Maker({ storage, logger: quiet, agents: { [kind]: withSubscriptionAccounts({ kind, startSession: started, capabilities: {} } as unknown as BaseAgent, {
    getState: async () => ({ authenticated: true, authSource: 'oauth' }),
  }) } });
  const attempts: string[] = [];
  const transaction = createMakerSendTransaction({
    planOrcaRosterNote: async () => null, getMainClassicalStyle: () => false, getResolvedMainLocale: () => 'en', readMcpAppModelContext: () => undefined,
    statDirectory: async () => ({ isDirectory: () => true }), getSession: () => maker.getSession(id),
    closeSession: async () => { await maker.closeSession(id); }, closeSessionIfCurrent: async () => { await maker.closeSession(id); },
    preflightBotRuntimeResources: async () => {}, getSessionMeta: async () => ({}), ensureRemoteReadyForSessionStart: async () => {},
    checkWorkDirExists: async () => true, isOrcaMcpHydrated: () => true, buildCreateOptsWithStderr: (options: object) => options,
    synthesizeOrcaVendorOptionsFromDb: async () => false, readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => env.root,
    withRehydrateCloseSuppressed: async (_id: string, run: () => Promise<unknown>) => run(),
    bootstrapSession: async (options: never) => {
      starting();
      const session = await maker.createSession(options);
      if (!launched.includes(session)) {
        launched.push(session);
        session.onEvent(event => {
          if (event.type !== 'done' && event.type !== 'error') return;
          const message = (event.data as { message?: string } | undefined)?.message;
          coordinator.onTurnEvent(id, event.type, message, undefined, event);
        });
      }
      return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
    },
    markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated() {}, prepareSendUserMessage: async (_id: string, message: unknown) => message,
    createDbMessage: async () => {},
    isSessionRunningError: (error: unknown) => (error as { code?: string })?.code === 'SESSION_RUNNING', log: { info() {}, warn() {} },
  } as unknown as MakerSendTransactionDeps);
  const uncertain = vi.fn();
  const failed: string[] = [];
  const coordinator = new AgentInputCoordinator({
    isTurnRunning: () => maker.getSession(id)?.isTurnRunning() === true, hasPendingInteraction: () => false, getAgentKind: () => kind,
    getSdkSessionId: async () => nativeId, getTurnSessionIdentity: () => maker.getSession(id) ?? null, getTurnGeneration: () => maker.getSession(id)?.getTurnGeneration() ?? null,
    createUserMessage: async () => ({ id: 'row', createdAt: new Date().toISOString() }) as never, touchUserSend: async () => undefined,
    sendToAgent: async (...args) => {
      attempts.push(JSON.stringify(args[1]));
      return (await transaction.sendToAgentAccepted(...args)).outcome as never;
    },
    steerToAgent: async () => undefined, abortSession: async () => { await maker.getSession(id)?.abort(); }, closeSessionForRebuild: async () => undefined,
    reconcileTurnIdle: () => maker.getSession(id)?.isTurnRunning() !== true, emitProjection() {}, onPeerDeliveryUncertain: uncertain,
    onRejectedUserTurn: (_id, rejected) => { failed.push(rejected.clientId); },
    loadQueueSnapshot: async () => ({ items: [], orcaReportsStopped: false, queuePausedByUser: false }),
  });
  await coordinator.ensureQueueRestored(id);
  const item = (text: string, extra: Partial<AgentInputQueuedMessage> = {}): AgentInputQueuedMessage => ({
    clientId: text, text, persistedContent: text, model, effort: 'medium', permissionMode: 'default', workingDir: env.root,
    chatMessage: { clientId: text, role: 'user', content: text },
    createOpts: { agentKind: kind, workingDir: env.root, model, providerId } as never, ...extra,
  });
  const view = () => coordinator.getProjection(id);
  const say = (text: string, extra?: Partial<AgentInputQueuedMessage>) => { coordinator.enqueue(id, item(text, extra)); };
  const idle = () => vi.waitFor(() => {
    expect(view().turnInProgress).toBe(false);
    expect(view().pendingQueue).toEqual([]);
  });
  return { delivered, started, starting, closed, attempts, uncertain, failed, outcome, launched, view, say, idle, item, reading,
    stop: () => coordinator.stop(id), retry: () => coordinator.retryLastError(id),
    live: () => maker.getSession(id), held: () => vi.waitFor(() => expect(view().error).toMatch(/belowReserve/)),
    left: (usedPercent: number) => {
      if (kind === 'codex') signIn(`login-${sequence}`);
      later(20 * MINUTE);
      env.readUsage.mockReset();
      env.readUsage.mockImplementation(async () => reading(usedPercent));
    } };
}

describe.each(everyLogin)('messages sent to your own task on %s', login => {
  const open = async (nativeId?: string) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    env.readUsage.mockImplementation(async () => logins[login].quota(10));
    const task = await queuedTask(login, nativeId);
    task.say('first');
    await vi.waitFor(() => expect([task.view().error, task.delivered]).toEqual([null, ['first']]));
    await task.idle();
    return task;
  };

  it('keeps the task open when the reserve holds a message and sends it once after the quota recovers', async () => {
    const task = await open();
    const session = task.live();
    task.left(95);

    task.say('second');
    await task.held();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(task.live() === session).toBe(true);
    expect(session!.getStatus()).toBe('active');
    expect(task.closed).not.toHaveBeenCalled();

    task.left(10);
    await task.retry();
    await vi.waitFor(() => expect(task.delivered).toHaveLength(2));
    await task.idle();
    expect(task.delivered.at(-1)).toContain('second');
    expect(task.started).toHaveBeenCalledTimes(1);
  });

  it('keeps the task open after a reply that failed earlier', async () => {
    const task = await open();
    task.outcome.fails = true;
    task.say('failing');
    await vi.waitFor(() => expect(task.view().error).toBe('the model stopped'));
    await vi.advanceTimersByTimeAsync(1_000);
    task.outcome.fails = false;
    const session = task.live();
    task.left(95);

    task.say('second');
    await task.held();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(session).toBeDefined();
    expect(task.live() === session).toBe(true);
    expect(task.closed).not.toHaveBeenCalled();
  });

  it('can retry both messages that were combined when the reserve held them, and sends each once', async () => {
    const task = await open();
    const answered = Promise.withResolvers<void>();
    task.outcome.reply = answered.promise;
    task.say('working');
    await vi.waitFor(() => expect(task.delivered).toHaveLength(2));
    task.left(95);
    const origin = { kind: 'session', senderSessionId: 'other-task', displayText: 'from another task' } as const;
    task.say('one', { origin });
    task.say('two', { origin });
    answered.resolve();
    await task.held();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task.attempts.at(-1)).toMatch(/one.*two/);
    expect(task.uncertain).not.toHaveBeenCalled();
    expect(task.failed).toEqual(['one']);

    task.left(10);
    await task.retry();
    await task.idle();

    const sent = task.delivered.slice(2).join('\n');
    expect(sent.match(/one/g)).toHaveLength(1);
    expect(sent.match(/two/g)).toHaveLength(1);
    expect(task.started).toHaveBeenCalledTimes(1);
  });

  it('starts again on the next message if the task had no native session when the reserve held it', async () => {
    const task = await open('<pending>');
    task.left(95);

    task.say('second');
    await task.held();
    expect(task.uncertain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task.closed).toHaveBeenCalledTimes(1);
  });

  it.each(['starting', 'running'] as const)('stops waiting for a quota that never answers while the task is %s, and sends the next message right away', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const task = phase === 'running' ? await open() : await queuedTask(login);
    const before = task.delivered.length;
    if (phase === 'running') task.left(10);
    else env.readUsage.mockReset();
    const answer = Promise.withResolvers<ReturnType<typeof task.reading>>();
    env.readUsage.mockImplementation(() => answer.promise);
    task.say('stopped');
    await vi.waitFor(() => expect(env.readUsage).toHaveBeenCalled());
    const reads = env.readUsage.mock.calls.length;

    task.stop();
    saveReserves(0);
    task.say('next');
    if (phase === 'starting') await vi.waitFor(() => expect(task.starting).toHaveBeenCalledTimes(2));
    if (phase === 'starting' && login === 'an account pool') answer.resolve(task.reading(10));
    await vi.waitFor(() => expect([task.view().error, task.delivered.length]).toEqual([null, before + 1]));
    await task.idle();

    expect(task.delivered.at(-1)).toContain('next');
    expect(env.readUsage).toHaveBeenCalledTimes(reads);
    answer.resolve(task.reading(10));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task.delivered.join()).not.toContain('stopped');
    expect(task.started).toHaveBeenCalledTimes(1);
  });
});

describe('stopping a local task while the account pool chooses an account', () => {
  async function choosing() {
    await updatePool('anthropic', pool => pool);
    const lease = (accountId: string) => ({ accountId, pinned: false, assertDispatchable() {}, observeFailure: () => true, release: vi.fn(), running() {}, bind: async () => {} });
    const waiting = Promise.withResolvers<ReturnType<typeof lease>>();
    const acquireSubscriptionAccount = vi.fn(() => waiting.promise);
    const startSession = vi.fn(async () => { throw new AgentNotAuthenticatedError('claude-code', 'the first account failed'); });
    const { withSubscriptionAccounts: withAccounts } = createSubscriptionAccountAgents({ acquireSubscriptionAccount } as never);
    const stop = new AbortController();
    const start = () => withAccounts({ kind: 'claude-code', startSession } as unknown as BaseAgent).startSession({
      sessionId: 'task', providerId: 'anthropic', model: 'claude-sonnet-5-6', workingDir: env.root, startupSignal: stop.signal } as StartSessionOptions);
    return { lease, waiting, acquireSubscriptionAccount, startSession, stop, start };
  }
  const stopped = { name: 'AgentStartupStoppedError', cause: expect.objectContaining({ message: 'stopped by the user' }) };

  it('gives back an account that arrives after the stop, without starting the engine', async () => {
    const pool = await choosing();
    const started = expect(pool.start()).rejects.toMatchObject(stopped);
    await vi.waitFor(() => expect(pool.acquireSubscriptionAccount).toHaveBeenCalled());
    pool.stop.abort(new Error('stopped by the user'));
    await started;

    const late = pool.lease('default');
    pool.waiting.resolve(late);
    await vi.waitFor(() => expect(late.release).toHaveBeenCalledTimes(1));
    expect(pool.startSession).not.toHaveBeenCalled();
  });

  it('reports the stop, not the account that failed before it, and tries no further account', async () => {
    const pool = await choosing();
    const first = pool.lease('default');
    pool.acquireSubscriptionAccount.mockResolvedValueOnce(first);
    const started = expect(pool.start()).rejects.toMatchObject(stopped);
    await vi.waitFor(() => expect(pool.acquireSubscriptionAccount).toHaveBeenCalledTimes(2));
    pool.stop.abort(new Error('stopped by the user'));
    await started;

    expect(first.release).toHaveBeenCalled();
    expect(pool.startSession).toHaveBeenCalledTimes(1);
    expect(pool.acquireSubscriptionAccount).toHaveBeenCalledTimes(2);
  });

  it('does not ask for an account if the task was already stopped', async () => {
    const pool = await choosing();
    pool.stop.abort(new Error('stopped by the user'));
    await expect(pool.start()).rejects.toMatchObject(stopped);
    expect(pool.acquireSubscriptionAccount).not.toHaveBeenCalled();
  });
});

describe('remote chats on an OpenAI connection outside the account pool', () => {
  it.each(['send', 'steer', 'compactSession'] as const)('stops a guest %s at the reserve', async method => {
    env.readUsage.mockImplementation(async () => quota(85));
    const task = await chat();

    await expect(task.call(method)).rejects.toThrow(RESERVED);

    expect(task.reached).toEqual([]);
    expect(env.readUsage).toHaveBeenCalledWith('openai', home());
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('stops the owner\'s other computer at the reserve on %s', async kind => {
    env.readUsage.mockImplementation(async () => quota(85));
    const task = await chat({ kind, guest: false });

    await expect(task.call('send')).rejects.toThrow(/belowReserve/);

    expect(task.reached).toEqual([]);
  });

  describe('what the sender learns about a message added to a running turn', () => {
    const failureOf = (sending: Promise<unknown>) => sending.then(() => { throw new Error('was sent'); }, (error: unknown) => error);

    it.each([
      ['a guest', 'has reached the reserve', true, async () => quota(85), RESERVED],
      ['a guest', 'cannot be read', true, unreadable, RESERVED],
      ['the owner', 'has reached the reserve', false, async () => quota(85), 'belowReserve'],
      ['the owner', 'cannot be read', false, unreadable, 'quotaUnreadable'],
    ] as const)('tells %s it was not sent when the quota %s', async (_who, _state, guest, usage, reason) => {
      env.readUsage.mockImplementation(usage);
      const task = await chat({ guest });

      const failure = await failureOf(task.call('steer'));

      expect(task.reached).toEqual([]);
      expect(classifySteerFailure(failure)).toBe('not-inserted-queue-allowed');
      expect(String(failure)).toContain(reason);
      if (guest) expect(JSON.stringify((failure as { info?: unknown }).info)).not.toContain('MODEL_SELECTION_UNAVAILABLE');
    });

    it('tells the owner it was not sent when the check throws', async () => {
      const task = await chat({ guest: false, check: async () => { throw new Error('private detail'); } });

      const failure = await failureOf(task.call('steer'));

      expect(task.reached).toEqual([]);
      expect(classifySteerFailure(failure)).toBe('not-inserted-queue-allowed');
    });

    it('stays uncertain once the engine has been given the message', async () => {
      env.readUsage.mockImplementation(async () => quota(50));
      const task = await chat({ guest: false, steer: async () => { throw new Error('connection to the engine was lost'); } });

      const failure = await failureOf(task.call('steer'));

      expect(task.reached).toEqual(['steer']);
      expect(classifySteerFailure(failure)).toBe('uncertain');
    });
  });

  it('keeps sending above the reserve and notices when the balance drops to it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    env.readUsage.mockImplementation(async () => quota(50));
    const task = await chat();
    await task.call('send');
    await task.call('steer');
    expect(env.readUsage).toHaveBeenCalledTimes(1);

    env.readUsage.mockImplementation(async () => quota(85));
    later(MINUTE / 2);

    await expect(task.call('send')).rejects.toThrow(RESERVED);
    expect(task.reached).toEqual(['send', 'steer']);
  });

  it('reads an unreadable quota once more and holds the message if that fails too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    env.readUsage.mockImplementation(unreadable);
    const task = await chat({ guest: false });
    await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
    expect(env.readUsage).toHaveBeenCalledTimes(2);

    later(MINUTE);
    env.readUsage.mockImplementationOnce(unreadable).mockImplementation(async () => quota(50));
    await task.call('send');

    expect(env.readUsage).toHaveBeenCalledTimes(4);
    expect(task.reached).toEqual(['send']);
  });

  it('uses the last reading for ten minutes while new readings fail, then holds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    env.readUsage.mockImplementation(async () => quota(50));
    const task = await chat({ guest: false });
    await task.call('send');
    env.readUsage.mockImplementation(unreadable);

    later(9 * MINUTE);
    await task.call('send');
    later(2 * MINUTE);

    await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
    expect(task.reached).toEqual(['send', 'send']);
  });

  it('keeps sending for an account that reports no quota', async () => {
    env.readUsage.mockImplementation(async () => ({ codexUsage: null }));
    const task = await chat();

    await task.call('send');

    expect(task.reached).toEqual(['send']);
  });

  it('does not read the quota when no reserve is set', async () => {
    writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: {} });
    const task = await chat({ guest: false, reserve: 0 });

    await task.call('send');

    expect(task.reached).toEqual(['send']);
    expect(env.readUsage).not.toHaveBeenCalled();
  });

  describe('when the signed-in account changes', () => {
    beforeEach(() => {
      env.readUsage.mockImplementation(async () => quota(signedInAs() === 'first' ? 10 : 85));
    });

    it.each(['send', 'steer', 'compactSession'] as const)('checks the new account if it changes while %s is being checked', async method => {
      env.readUsage.mockImplementationOnce(async () => {
        const reading = quota(10);
        signIn('second');
        return reading;
      });
      const task = await chat();

      await expect(task.call(method)).rejects.toThrow(RESERVED);

      expect(task.reached).toEqual([]);
    });

    it.each(['send', 'steer'] as const)('checks the new account if it changes while a %s attachment is saved', async method => {
      const task = await chat();
      await task.call('send');
      const saving = whileSavingAttachment(() => signIn('second'));

      await expect(task.call(method, withImage)).rejects.toThrow(RESERVED);

      expect(saving).toHaveBeenCalled();
      expect(task.reached).toEqual(['send']);
    });

    it('does not reuse the previous account\'s reading for the next message', async () => {
      const task = await chat();
      await task.call('send');
      signIn('second');

      await expect(task.call('send')).rejects.toThrow(RESERVED);

      expect(task.reached).toEqual(['send']);
    });

    it('keeps the reading when only the token is renewed', async () => {
      const task = await chat();
      await task.call('send');
      signIn('first');
      await task.call('send');

      expect(task.reached).toEqual(['send', 'send']);
      expect(env.readUsage).toHaveBeenCalledTimes(1);
    });

    it('holds the message while the account keeps changing', async () => {
      env.readUsage.mockImplementation(async () => { signIn(`login-${sequence}`); return quota(10); });
      const task = await chat({ guest: false });

      await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);

      expect(task.reached).toEqual([]);
    });

    it('leaves a signed-out connection to the engine', async () => {
      signOut();
      const task = await chat();

      await task.call('send');

      expect(task.reached).toEqual(['send']);
      expect(env.readUsage).not.toHaveBeenCalled();
    });

    it.each(['send', 'steer'] as const)('checks the account that signs in while a %s attachment is saved', async method => {
      signOut();
      const task = await chat();
      await task.call('send');
      whileSavingAttachment(() => signIn('second'));

      await expect(task.call(method, withImage)).rejects.toThrow(RESERVED);

      expect(task.reached).toEqual(['send']);
    });
  });

  describe('when the saved login cannot be trusted', () => {
    beforeEach(() => { env.readUsage.mockImplementation(async () => quota(10)); });

    it.each(damaged.flatMap(state => (['send', 'steer'] as const).map(method => [state, method] as const)))(
      'holds the message if the login file %s (%s)', async (state, method) => {
        const task = await chat({ guest: false });
        damage[state]();

        await expect(task.call(method)).rejects.toThrow(/quotaUnreadable/);

        expect(task.reached).toEqual([]);
        expect(env.readUsage).not.toHaveBeenCalled();
      });

    it.each(damaged)('holds the message if the login file %s right after the quota is read', async state => {
      env.readUsage.mockImplementation(async () => {
        const reading = quota(10);
        damage[state]();
        return reading;
      });
      const task = await chat({ guest: false });

      await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);

      expect(task.reached).toEqual([]);
    });

    it('waits for a login file that is still being written', async () => {
      const task = await chat({ guest: false });
      const complete = fs.readFileSync(authFile());
      cutShort(authFile());
      const read = fs.readFileSync;
      const incomplete: boolean[] = [];
      const reads = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
        const content = read(...args);
        if (args[0] === authFile()) {
          incomplete.push(content.length < complete.length);
          fs.writeFileSync(authFile(), complete);
        }
        return content;
      }) as typeof read);
      syncBuiltinESMExports();
      try {
        await task.call('send');
      } finally {
        reads.mockRestore();
        syncBuiltinESMExports();
      }

      expect(incomplete.slice(0, 2)).toEqual([true, false]);
      expect(task.reached).toEqual(['send']);
      expect(env.readUsage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['disconnected', () => fs.writeFileSync(path.join(home(), 'disconnected'), '')],
      ['expired', () => fs.writeFileSync(path.join(home(), 'invalidated'), 'expired')],
      ['using an API key', () => fs.writeFileSync(authFile(), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'test-key', tokens: null }))],
    ] as const)('leaves a login that is %s to the engine', async (_state, change) => {
      const task = await chat({ guest: false });
      change();

      await task.call('send');

      expect(task.reached).toEqual(['send']);
      expect(env.readUsage).not.toHaveBeenCalled();
    });

    it('logs repeated failures once, without account details', async () => {
      const task = await chat({ guest: false });
      cutShort(authFile());

      await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
      await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);

      expect(env.warn.mock.calls).toEqual([
        ['hosted reserve check could not read the quota', { stage: 'sign-in', code: 'INCOMPLETE', suppressed: 0 }],
      ]);
    });

    it('holds the message if the account pool cannot be looked up', async () => {
      const task = await chat({ guest: false });
      const lookup = vi.mocked(resolveSubscriptionPoolProvider);
      const found = lookup.getMockImplementation()!;
      lookup.mockImplementation(() => { throw new Error('pool store is damaged'); });
      try {
        await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
      } finally { lookup.mockImplementation(found); }

      expect(task.reached).toEqual([]);
      expect(env.warn.mock.calls).toEqual([
        ['hosted reserve check could not read the quota', { stage: 'account-pool-lookup', code: 'FAILED', suppressed: 0 }],
      ]);
    });
  });

  describe('when the check itself fails', () => {
    const ownerFile = (name: string) => path.join(env.root, 'owners', env.owner, name);
    const routingFile = () => ownerFile('model-groups.json');
    const sharingFile = () => ownerFile('remote-model-access.json');
    const saveShareReserve = (value: unknown) => fs.writeFileSync(sharingFile(),
      JSON.stringify({ providers: { [EXTRA]: { members: {}, shareReservePercent: value } } }));
    const saveRoutingReserve = (autoReservePercent: unknown) => fs.writeFileSync(routingFile(), JSON.stringify({ autoReservePercent }));
    const spoil = {
      'smart routing settings are cut short': () => cutShort(routingFile()),
      'smart routing settings are not a table': () => fs.writeFileSync(routingFile(), '[]'),
      'smart routing settings cannot be opened': () => { fs.rmSync(routingFile()); fs.mkdirSync(routingFile()); },
      'sharing settings are cut short': () => { saveShareReserve(RESERVE); cutShort(sharingFile()); },
      'saved share reserve is not a valid number': () => saveShareReserve(150),
      'smart routing reserve is out of range': () => saveRoutingReserve({ 'auto:openai': 150 }),
      'smart routing reserve is not a number': () => saveRoutingReserve({ 'auto:openai': String(RESERVE) }),
      'smart routing reserves are not a table': () => saveRoutingReserve(RESERVE),
    };
    const spoiled = Object.keys(spoil) as (keyof typeof spoil)[];

    beforeEach(() => { env.readUsage.mockImplementation(async () => quota(10)); });

    it.each(['send', 'steer', 'compactSession'] as const)('holds a %s if the check throws', async method => {
      const check = vi.fn<runHost.RemoteAgentHostDeps['checkHostedReserve']>(async () => { throw new Error('private detail'); });
      const task = await chat({ guest: false, check });

      await expect(task.call(method)).rejects.toThrow(/quotaUnreadable/);
      await expect(task.call(method)).rejects.toThrow(/quotaUnreadable/);
      expect(task.reached).toEqual([]);
      expect(env.warn.mock.calls.filter(([message]) => /reserve/.test(message))).toHaveLength(1);
      expect(JSON.stringify(env.warn.mock.calls)).not.toContain('private detail');

      check.mockResolvedValue('ok');
      await task.call(method);
      expect(task.reached).toEqual([method]);
    });

    it.each(['send', 'steer'] as const)('holds a %s to a plugin engine whose account cannot be read', async method => {
      vi.mocked(readBoundPluginEngineReserveHold).mockRejectedValue(new Error('Plugin engine accounts are not ready'));
      const task = await chat({ kind: 'acp', guest: false, providerId: PLUGIN });

      await expect(task.call(method)).rejects.toThrow(/quotaUnreadable/);

      expect(task.reached).toEqual([]);
      expect(env.warn).toHaveBeenCalledWith('hosted reserve check could not read the quota',
        { stage: 'plugin-account', code: 'FAILED', suppressed: 0 });
    });

    it('keeps sending to a plugin engine that reports no quota', async () => {
      vi.mocked(readBoundPluginEngineReserveHold).mockResolvedValue(undefined);
      const task = await chat({ kind: 'acp', guest: false, providerId: PLUGIN });

      await task.call('send');

      expect(task.reached).toEqual(['send']);
    });

    it.each(spoiled.flatMap(state => (['send', 'steer'] as const).map(method => [state, method] as const)))(
      'holds the message if the %s (%s)', async (state, method) => {
        const task = await chat({ guest: false, reserve: 0 });
        spoil[state]();

        await expect(task.call(method)).rejects.toThrow(/quotaUnreadable/);

        expect(task.reached).toEqual([]);
        expect(env.warn).toHaveBeenCalledWith('hosted reserve check could not read the quota',
          { stage: 'reserve-setting', code: 'UNREADABLE', suppressed: 0 });
      });

    it('uses a saved share reserve without needing the smart routing settings', async () => {
      saveShareReserve(5);
      const task = await chat({ guest: false, reserve: 0 });
      cutShort(routingFile());

      await task.call('send');

      expect(task.reached).toEqual(['send']);
    });

    it('ignores a damaged smart routing reserve that belongs to another source', async () => {
      const task = await chat({ guest: false, reserve: 0 });
      saveRoutingReserve({ 'auto:anthropic': 150 });

      await task.call('send');

      expect(task.reached).toEqual(['send']);
    });

    it.each(spoiled)('leaves a connection without a quota to the engine if the %s', async state => {
      env.readUsage.mockImplementation(async () => ({ codexUsage: null }));
      const task = await chat({ guest: false, reserve: 0 });
      spoil[state]();

      await task.call('send');

      expect(task.reached).toEqual(['send']);
    });
  });

  describe('while the model list has not loaded', () => {
    const allSources = () => ({ views: buildRegistry(env.catalog, {} as never), agents: ['codex' as const], available: () => true });
    const saveReserves = (autoReservePercent: Record<string, number>) => writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent });
    const neverLoads = vi.fn(async () => {});

    beforeEach(() => {
      env.owner = `owner-${sequence += 1}`;
      fs.mkdirSync(path.join(env.root, 'owners', env.owner), { recursive: true });
      saveReserves({ 'auto:openai': RESERVE });
      signIn('first');
      neverLoads.mockClear();
    });

    async function splitPool(): Promise<string> {
      const id = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-00000000000a`;
      await updatePool('openai', pool => ({ ...pool, accounts: [...pool.accounts, { id, paused: false, limit: 4, weight: 1 }] }));
      fs.cpSync(home(), accountDirectory('openai', id), { recursive: true });
      const providerId = await createSubscriptionProvider('openai', id, 'Second', () => '0a1b2c3d');
      await writeAccountBindings(['native:native'], 'openai', id, providerId);
      return providerId;
    }

    const connectionKinds: [string, () => Promise<string>][] = [
      ['a separate connection', async () => EXTRA],
      ['a split account pool', splitPool],
    ];

    it.each(connectionKinds)(
      'applies the saved reserve to %s', async (_name, connect) => {
        const providerId = await connect();
        env.readUsage.mockImplementation(async () => quota(50));
        const task = await chat({ guest: false, reserve: 0, providerId, refresh: neverLoads });
        await task.call('send');
        expect(task.reached).toEqual(['send']);

        saveReserves({ 'auto:openai': 60 });
        await expect(task.call('send')).rejects.toThrow(/belowReserve/);

        expect(task.reached).toEqual(['send']);
        expect(neverLoads).not.toHaveBeenCalled();
      });

    it.each(connectionKinds)(
      'keeps sending to %s if only another source has a reserve', async (_name, connect) => {
        saveReserves({ 'auto:anthropic': RESERVE });
        env.readUsage.mockImplementation(async () => quota(95));
        const task = await chat({ guest: false, reserve: 0, providerId: await connect(), refresh: neverLoads });

        await task.call('send');

        expect(task.reached).toEqual(['send']);
      });

    it('follows the icon chosen for a connection, as the loaded model list does', async () => {
      await setProviderConnectionIcon(EXTRA, 'personal');
      env.readUsage.mockImplementation(async () => quota(85));
      const task = await chat({ guest: false, reserve: 0, refresh: neverLoads });

      await task.call('send');

      expect(task.reached).toEqual(['send']);
    });

    it('loads the model list for a connection it does not know yet', async () => {
      const connections = env.catalog;
      env.catalog = { providers: [] } as unknown as Catalog;
      env.readUsage.mockImplementation(async () => quota(85));
      const refresh = vi.fn(async () => { env.catalog = connections; setModelGroupSourceCatalog(allSources()); });
      const task = await chat({ guest: false, reserve: 0, refresh });

      await expect(task.call('send')).rejects.toThrow(/belowReserve/);

      expect(refresh).toHaveBeenCalledTimes(1);
      expect(task.reached).toEqual([]);
    });

    it.each([
      ['fails', async () => { throw new Error('offline'); }],
      ['never finishes', () => new Promise<never>(() => {})],
    ] as const)('stops waiting if loading the model list %s', async (_state, refresh) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const reserve = requireInheritedAutoReservePercent('unknown-connection', refresh);
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(reserve).resolves.toBe(0);
    });
  });

  describe('when the engine has another account to switch to', () => {
    const ENGINE = 'acme:engine';
    const account = (last: string) => `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-00000000000${last}`;
    const route = autoRouteIdForProviderReserve(PLUGIN)!;
    const saveReserve = () => writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: { [route]: RESERVE } });

    async function pluginChat(left: { current: number; other: number }) {
      const [current, other] = [account('a'), account('b')];
      env.pluginLeft = { [current]: left.current, [other]: left.other };
      resetPluginEngineAccountsRuntimeForTests();
      const { readBoundPluginEngineReserveHold: read } = await vi.importActual<typeof import('../../plugin-engine-accounts/runtime.js')>('../../plugin-engine-accounts/runtime.js');
      vi.mocked(readBoundPluginEngineReserveHold).mockImplementation(read);
      await updatePluginEnginePool(ENGINE, pool => ({ ...pool,
        accounts: [...pool.accounts, ...[current, other].map(id => ({ id, paused: false, limit: 4, weight: 1 }))] }));
      await writePluginEngineBindings(ENGINE, ['native:native'], current, PLUGIN);
      saveReserve();
      return { ...await chat({ kind: 'acp', providerId: PLUGIN }), current };
    }

    it.each([80, 5])('stays on the account with %i%% left if the reserve cannot be read', async current => {
      const task = await pluginChat({ current, other: current === 80 ? 5 : 80 });
      cutShort(path.join(env.root, 'owners', env.owner, 'model-groups.json'));

      await expect(task.call('send')).rejects.toThrow(RESERVED);

      expect(task.offers).toEqual([]);
      expect(task.reached).toEqual([]);
    });

    it.each([[80, 1], [5, 0]])('offers the other account only if its %i%% left is above the saved reserve', async (other, offers) => {
      const task = await pluginChat({ current: 10, other });

      await expect(task.call('send')).rejects.toThrow();

      expect(task.offers).toHaveLength(offers);
      expect(task.reached).toEqual([]);
    });

    it.each([[80, 1], [5, 0]])('does the same with %i%% left once the current account stops reporting its quota', async (other, offers) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const task = await pluginChat({ current: 80, other });
      await task.call('send');
      env.pluginLeft[task.current] = null;
      later(11 * MINUTE);

      await expect(task.call('send')).rejects.toThrow();

      expect(task.offers).toHaveLength(offers);
      expect(task.reached).toEqual(['send']);
    });
  });

  it.each([
    ['claude', { auth: { method: 'oauth', native: 'claude' }, runtimes: { 'claude-code': { baseUrl: 'https://example.invalid', wireProtocol: 'anthropic-messages', models: [{ id: MODEL, name: MODEL }] } } }],
    ['gemini', { auth: { method: 'api_key' }, runtimes: { pi: { baseUrl: 'https://example.invalid', wireProtocol: 'google-generative-ai', models: [{ id: MODEL, name: MODEL }] } } }],
    ['openai-key', { auth: { method: 'api_key' }, runtimes: { codex: { baseUrl: 'https://example.invalid', wireProtocol: 'openai-responses', models: [{ id: MODEL, name: MODEL }] } } }],
  ])('does not check a separate %s connection', async (providerId, config) => {
    env.catalog.providers.push(buildUserProvider({ id: providerId, name: providerId, ...config } as never, { modelRegistry: BUNDLED_CATALOG.modelRegistry }));
    const task = await chat({ guest: false, providerId });

    await task.call('send');

    expect(task.reached).toEqual(['send']);
    expect(env.readUsage).not.toHaveBeenCalled();
    expect(env.warn).not.toHaveBeenCalled();
  });

  it('reads the quota once for two messages sent together', async () => {
    let answer!: () => void;
    env.readUsage.mockImplementation(() => new Promise(resolve => { answer = () => resolve(quota(50)); }));
    const [one, two] = [await chat(), await chat()];

    const sending = [one.call('send'), two.call('send')];
    await vi.waitFor(() => expect(env.readUsage).toHaveBeenCalled());
    await new Promise(resolve => setImmediate(resolve));
    answer();
    await Promise.all(sending);

    expect(env.readUsage).toHaveBeenCalledTimes(1);
    expect([one.reached, two.reached]).toEqual([['send'], ['send']]);
  });

  it('stops waiting for a stuck reading and ignores it when it arrives late', async () => {
    const task = await chat({ guest: false });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    let arriveLate!: (reading: unknown) => void;
    env.readUsage.mockImplementationOnce(() => new Promise(resolve => { arriveLate = resolve; }));
    const held = expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
    await vi.advanceTimersByTimeAsync(2 * 30_150);
    expect(task.reached).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    await held;

    env.readUsage.mockImplementation(async () => quota(85));
    await vi.advanceTimersByTimeAsync(3_000);
    const reserved = expect(task.call('send')).rejects.toThrow(/belowReserve/);
    await vi.advanceTimersByTimeAsync(1_000);
    await reserved;
    arriveLate(quota(10));
    await vi.advanceTimersByTimeAsync(1_000);
    const stillReserved = expect(task.call('send')).rejects.toThrow(/belowReserve/);
    await vi.advanceTimersByTimeAsync(1_000);
    await stillReserved;

    expect(env.readUsage).toHaveBeenCalledTimes(2);
    expect(task.reached).toEqual([]);
  });
});
