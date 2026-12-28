import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, DeviceHostedSession, StartSessionOptions } from '../../base-agent.js';
import { MAIN_OWNED_SEND_CONTEXT } from '../../base-agent.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import { AppServerClient, AppServerRequestTimeoutError, type RequestProgressDeadline } from '../app-server/client.js';
import { Method } from '../app-server/protocol.js';
import { createStdioTransport } from '../app-server/stdioTransport.js';
import type { CloseHandler, LineHandler, Transport } from '../app-server/transport.js';
import { withoutCodexSpawnModelOverrides } from '../device-hosted-guest.js';
import { CodexAgent } from '../index.js';

vi.mock('../app-server/stdioTransport.js', () => ({
  createStdioTransport: vi.fn(() => {
    throw new Error('tests must not spawn a real Codex app-server');
  }),
}));

const GHOST_ROSTER = 'HOST GHOST ROSTER';
const tempDirs: string[] = [];
const agents: CodexAgent[] = [];

function noopLogger(): Logger {
  const logger: Logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return logger; },
  };
  return logger;
}

class FakeAppServerTransport implements Transport {
  readonly lines: string[] = [];
  private readonly lineHandlers = new Set<LineHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();

  constructor(private readonly respond?: (method: string, params: unknown) => Promise<unknown>) {}

  async writeLine(line: string): Promise<void> {
    this.lines.push(line);
    if (this.respond) {
      const { id, method, params } = JSON.parse(line);
      if (id !== undefined && method) this.emitLine({ id, result: await this.respond(method, params) });
    }
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onStderr(): () => void {
    return () => undefined;
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  async close(): Promise<void> {}

  emitLine(value: unknown): void {
    const line = JSON.stringify(value);
    for (const handler of this.lineHandlers) handler(line);
  }

  emitClose(reason = 'fixture transport lost'): void {
    for (const handler of this.closeHandlers) handler({ reason });
  }
}

function installRealAppServerReplacement(fixture: Awaited<ReturnType<typeof startHosted>>) {
  const transport = new FakeAppServerTransport();
  const client = new AppServerClient({ createTransport: () => transport, logger: noopLogger() });
  client.start();
  const baseRequest = fixture.request.getMockImplementation()!;
  let replacementGated = false;
  let inner: Promise<unknown> = Promise.resolve(undefined);
  fixture.request.mockImplementation(async (
    method: string,
    params: unknown,
    options?: { timeoutMs?: number; extendWhileProgress?: RequestProgressDeadline },
  ) => {
    if (method === Method.ThreadStart && !replacementGated) {
      replacementGated = true;
      inner = client.request(method, params, options);
      return inner;
    }
    return baseRequest(method, params);
  });
  return {
    client,
    transport,
    lastRequestId: () => (JSON.parse(transport.lines.at(-1)!) as { id: number }).id,
    innerSettled: () => inner.then(
      () => ({ ok: true }),
      (error: Error) => ({ ok: false, message: error.message }),
    ),
  };
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

interface Fixture {
  guest: boolean;
  permissionMode?: StartSessionOptions['permissionMode'];
  extraDirs?: string[];
  writableDirs?: string[];
  codexHomeInstructions?: string;
  resume?: boolean;
  guestHome?: boolean;
  providerId?: string;
  guestProvider?: DeviceHostedSession['guestProvider'];
  subscriptionAccount?: NativeSubscriptionAccount;
  contextWindowBudget?: number;
  compactionPolicy?: StartSessionOptions['compactionPolicy'];
  contextResolvers?: Pick<AgentDeps, 'resolveCodexThreadContextWindow' | 'resolveModelContextLimit'
    | 'resolveModelCompactionPct' | 'resolveCodexContextWindowInfo'>;
  createCodexAuthTokenReader?: AgentDeps['createCodexAuthTokenReader'];
  prepareCodexExtraSpawnConfig?: AgentDeps['prepareCodexExtraSpawnConfig'];
  noFeatureList?: boolean;
  mcpStatusFailure?: Error;
  linkActivity?: DeviceHostedSession['linkActivity'];
  ghostRosterSnapshot?: string;
  mcpServers?: string[];
  recoverPluginGateway?: boolean;
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemoryEnabled?: boolean;
  controllerManagedSkills?: boolean;
  manualStart?: boolean;
}

const FEATURE_PAGES: Record<string, { data: Array<{ name: string; stage: string; enabled: boolean }>; nextCursor: string | null }> = {
  first: {
    data: [
      { name: 'shell_tool', stage: 'stable', enabled: true },
      { name: 'view_image', stage: 'stable', enabled: true },
      { name: 'shell_snapshot', stage: 'stable', enabled: true },
      { name: 'image_generation', stage: 'stable', enabled: true },
      { name: 'in_app_local_automation', stage: 'stable', enabled: true },
      { name: 'network_proxy', stage: 'beta', enabled: false },
    ],
    nextCursor: 'page-2',
  },
  'page-2': {
    data: [
      { name: 'multi_agent', stage: 'stable', enabled: true },
      { name: 'item_ids', stage: 'removed', enabled: true },
      { name: 'web_search_request', stage: 'deprecated', enabled: false },
      { name: 'future_local_tool', stage: 'underDevelopment', enabled: true },
    ],
    nextCursor: null,
  },
};

const SHARED_PROVIDER = { providerId: 'xd', modelIds: ['gpt-5.5'], routeToken: 'route-token' };

async function startHosted(fixture: Fixture) {
  const sessionRoot = path.join(await makeTempDir('maker-core-codex-guest-'), 'workspaces', 'c1', 's1');
  const mirrorRoot = path.join(sessionRoot, 'fs');
  const workingDir = path.join(mirrorRoot, 'workspace');
  await fs.mkdir(workingDir, { recursive: true });
  const codexHome = await makeTempDir('maker-core-codex-home-');
  if (fixture.codexHomeInstructions !== undefined) {
    await fs.writeFile(path.join(codexHome, 'AGENTS.md'), fixture.codexHomeInstructions);
  }
  const hostSkill = path.join(codexHome, 'skills', 'private', 'SKILL.md');
  const systemSkill = path.join(codexHome, 'skills', '.system', 'imagegen', 'SKILL.md');
  const pluginSkill = path.join(codexHome, 'plugins', 'cache', 'personal', 'secret-plugin', '1.0.0', 'skills', 's', 'SKILL.md');
  const guestSkill = path.join(workingDir, '.agents', 'skills', 'guest', 'SKILL.md');
  const hostManagedSkill = path.join(codexHome, 'skills', 'cindy-cindy%3Alearn', 'SKILL.md');

  const getGhostRosterPrompt = vi.fn(() => GHOST_ROSTER);
  const getDisabledSkillPaths = vi.fn(() => [hostSkill]);
  const prepareCodexSkills = vi.fn(async () => {});
  const prepareCodexResumeSession = vi.fn(async () => undefined);
  const resolveCodexThreadStorage = vi.fn(async () => undefined);
  const recordCodexThreadLocation = vi.fn(async () => {});
  const guestHome = (fixture.guestHome ?? fixture.guest)
    ? path.join(await makeTempDir('maker-core-guest-home-'), 'c1')
    : undefined;
  const deps: AgentDeps = {
    auth: {
      async getState() { return { authenticated: true }; },
      async triggerLogin() { return { authenticated: true }; },
      async logout() {},
      async getAuthEnv() { return {}; },
    },
    runtimeConfig: {
      systemPrompt: 'GLOBAL CINDY HOST PROMPT',
      taskShellEnv: () => ({ CINDY_INPUT_HANDOFF_ROUTE: 'host-route' }),
    },
    binaryPath: process.execPath,
    ...fixture.contextResolvers,
    prepareCodexExtraSpawnConfig: fixture.prepareCodexExtraSpawnConfig,
    createCodexAuthTokenReader: fixture.createCodexAuthTokenReader,
    logger: noopLogger(),
    mcpProviders: fixture.mcpProviders,
    getGhostRosterPrompt,
    getDisabledSkillPaths,
    getManagedSkills: async () => [{
      kind: 'agent-skill', name: 'learn', path: hostManagedSkill, source: 'skill', enabled: true, claudeCommandName: 'cindy:learn',
    }],
    prepareCodexSkills,
    prepareCodexResumeSession,
    resolveCodexThreadStorage,
    recordCodexThreadLocation,
  };
  const agent = new CodexAgent(deps);
  agents.push(agent);

  function skillList() {
    return [
      { name: 'private', description: 'host', path: hostSkill, scope: 'user' as const, enabled: true },
      { name: 'imagegen', description: 'bundled', path: systemSkill, scope: 'system' as const, enabled: true },
      { name: 's', description: 'plugin', path: pluginSkill, scope: 'user' as const, enabled: true },
      { name: 'guest', description: 'guest', path: guestSkill, scope: 'repo' as const, enabled: true },
    ];
  }
  let resumeCount = 0;
  const request = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return { userAgent: 'mock-codex/0.159.2', codexHome: reportedHome };
      case 'account/login/start':
        return { type: 'chatgptAuthTokens' };
      case Method.SkillsList: {
        const { cwds = [workingDir] } = params as { cwds?: string[] };
        return { data: cwds.map((cwd) => ({ cwd, skills: skillList(), errors: [] })) };
      }
      case Method.ConfigRead:
        return {
          config: {
            cli_auth_credentials_store: 'ephemeral',
            mcp_servers: {
              local_docs: { command: '/usr/bin/local-docs', enabled: true },
              cindy_contacts: { url: 'http://127.0.0.1:9/mcp/cindy_contacts', enabled: true },
            },
            plugins: {
              'configured@personal': {
                mcp_servers: { configured_server: { url: 'https://example.invalid/mcp' } },
              },
            },
          },
        };
      case Method.McpServerStatusList:
        if (fixture.mcpStatusFailure) throw fixture.mcpStatusFailure;
        return {
          data: [
            { name: 'codex_apps', tools: {} },
            { name: 'local_docs', tools: {} },
            { name: 'cindy_contacts', tools: {} },
            { name: 'configured_server', tools: {} },
            ...(fixture.recoverPluginGateway && (params as { threadId?: string }).threadId ? [
              { name: 'cindy_helper', runtimeStatus: 'connected', tools: { list_tools: {}, call_tool: {} } },
              { name: 'cindy', runtimeStatus: resumeCount > 1 ? 'connected' : 'failed', tools: { ghost_info: {}, ghost_call: {} } },
            ] : []),
          ],
          nextCursor: null,
        };
      case Method.EnvironmentAdd:
        return {};
      case Method.ExperimentalFeatureList:
        if (fixture.noFeatureList) throw new Error('unknown method');
        return FEATURE_PAGES[(params as { cursor?: string }).cursor ?? 'first'];
      case Method.ThreadStart:
        return {
          thread: { id: 'start-thread-id', ...(reportedHome !== codexHome ? { path: path.join(reportedHome, 'sessions', 'rollout.jsonl') } : {}) },
          model: 'gpt-5.5', modelProvider: 'openai', cwd: workingDir,
        };
      case Method.ThreadResume:
        resumeCount++;
        return { thread: { id: 'resume-thread-id' }, model: 'gpt-5.5', modelProvider: 'openai', cwd: workingDir };
      case Method.ThreadBackgroundTerminalsList:
        return fixture.recoverPluginGateway ? { data: [], nextCursor: null } : {};
      case Method.ThreadFork:
        return { thread: { id: 'fork-thread-id' }, model: 'gpt-5.5', modelProvider: 'openai' };
      case Method.TurnStart:
        return { turn: { id: 'turn-1' } };
      default:
        return {};
    }
  });
  let reportedHome = codexHome;
  const host = {
    activeSubscriptions: 0,
    retire: vi.fn(async () => {}),
    notifySubscribersOfForcedRetire: vi.fn(),
    ensureStarted: vi.fn(async () => ({ userAgent: 'mock-codex/0.159.2', codexHome: reportedHome })),
    ensureStartedWithTimeout: vi.fn(async () => ({ userAgent: 'mock-codex/0.159.2', codexHome: reportedHome })),
    request,
    subscribeThread: vi.fn(() => ({ release: vi.fn() })),
    unsubscribeThread: vi.fn(async () => {}),
    captureThreadResumeOwnership: vi.fn(() => () => true),
    hasThreadSubscription: vi.fn(() => false),
    isCodexProxyActive: vi.fn(() => false),
    isCodexBrowserUseAvailable: vi.fn(() => false),
    getCodexBrowserUseVersion: vi.fn(() => null),
    waitForMcpTool: vi.fn(async () => false),
    getRemoteCompactionProviderId: vi.fn(() => null),
    getCindyRemoteCompactionProviderId: vi.fn(() => null),
    getLocalCompactionProviderId: () => null,
    getCustomProviderModelProviderId: vi.fn(() => null),
    getCustomProviderThreadPolicy: vi.fn(() => ({ dynamicIdentity: false, disableSubagents: false, disableModelOverrides: false })),
    getSessionMcpConfig: vi.fn(() => ({})),
    getSubagentModelFallback: vi.fn(() => undefined),
    getSubagentRoute: vi.fn(() => undefined),
    getObservedSubagentIdentity: vi.fn(() => undefined),
    getOpenAiWebSocketsEnabled: vi.fn(() => true),
    getConnectionId: () => 'test-connection',
    reserveDescendantLineage: vi.fn(),
    registerDescendantLineage: vi.fn(),
    discardPendingDescendantLineage: vi.fn(),
  };
  const getHost = vi.fn(async (_remoteHostId?: string, _mode?: string, options?: { keyOverride?: string; historyHome?: string }) => {
    if (options?.historyHome) reportedHome = options.historyHome;
    (agent as unknown as { hosts: Map<string, unknown> }).hosts.set(options?.keyOverride ?? 'local', host);
    return host;
  });
  if (!fixture.prepareCodexExtraSpawnConfig) Object.defineProperty(agent, 'getHost', { value: getHost });
  if (fixture.createCodexAuthTokenReader) {
    reportedHome = path.join(guestHome!, 'codex');
    vi.mocked(createStdioTransport).mockImplementation(() => new FakeAppServerTransport(request));
  }

  const deviceHosted: DeviceHostedSession = {
    workingDir,
    extraDirs: fixture.extraDirs ?? [],
    writableDirs: fixture.writableDirs ?? [],
    platform: 'darwin',
    shell: 'zsh',
    isGitRepo: false,
    tunnelUrl: 'http://127.0.0.1:4000/',
    tunnelToken: 'tok',
    mcpServers: fixture.mcpServers ?? ['cindy_contacts'],
    mirrorRoot,
    ...(fixture.guest ? { guest: true, guestProvider: fixture.guestProvider ?? SHARED_PROVIDER } : {}),
    ...(guestHome ? { guestHome } : {}),
    ...(fixture.linkActivity ? { linkActivity: fixture.linkActivity } : {}),
    ...(fixture.controllerManagedSkills ? { controllerManagedSkills: { claudePluginRoots: [] } } : {}),
  };
  const started = fixture.manualStart ? Promise.resolve(null as never) : agent.startSession({
    sessionId: 'hosted-session',
    model: fixture.guestProvider?.modelIds[0] ?? 'gpt-5.5',
    ...(fixture.guest ? { providerId: fixture.providerId ?? SHARED_PROVIDER.providerId } : {}),
    workingDir,
    permissionMode: fixture.permissionMode ?? 'acceptEdits',
    makerMemoryEnabled: fixture.makerMemoryEnabled,
    extraDirs: fixture.extraDirs,
    writableDirs: fixture.writableDirs,
    deviceHosted,
    contextWindowBudget: fixture.contextWindowBudget,
    ...(fixture.compactionPolicy ? { compactionPolicy: fixture.compactionPolicy } : {}),
    ...(fixture.subscriptionAccount ? { [NATIVE_SUBSCRIPTION_ACCOUNT]: fixture.subscriptionAccount } : {}),
    ...(fixture.ghostRosterSnapshot !== undefined ? { ghostRosterSnapshot: fixture.ghostRosterSnapshot } : {}),
    ...(fixture.resume ? { resumeSessionId: '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000' } : {}),
  });
  return {
    started, request, getHost, host, getGhostRosterPrompt, getDisabledSkillPaths,
    prepareCodexSkills, prepareCodexResumeSession, resolveCodexThreadStorage, recordCodexThreadLocation,
    hostSkill, systemSkill, pluginSkill, guestSkill, hostManagedSkill, guestHome, codexHome, agent, workingDir,
  };
}

function threadParams(request: ReturnType<typeof vi.fn>, method: string): Record<string, unknown> {
  const params = request.mock.calls.find(([called]) => called === method)?.[1] as Record<string, unknown> | undefined;
  if (!params) throw new Error(`expected ${method}`);
  return params;
}

function requestOptions(request: ReturnType<typeof vi.fn>, method: string): Record<string, unknown> | undefined {
  return request.mock.calls.find(([called]) => called === method)?.[2] as Record<string, unknown> | undefined;
}

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose().catch(() => undefined)));
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Codex device-hosted guest sessions', () => {
  it('starts a fresh guest host with the new lease after transport loss instead of reusing the old lease-bound host', async () => {
    const tokens = { accessToken: 'fixture-guest-token', chatgptAccountId: 'fixture-guest-account' };
    const account: NativeSubscriptionAccount = {
      id: 'leased-account', configDir: await makeTempDir('maker-core-split-account-'),
      sharedProviderId: 'openai-sub-test', assertCurrent() {},
      readState: async () => ({ authenticated: true }),
      readCodexTokens: async () => tokens,
    };
    let spawnGeneration = 0;
    const prepare = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => {
      spawnGeneration += 1;
      return {
        extraArgs: ['-c', `fixture_generation=${spawnGeneration}`],
        extraEnv: {},
        codexProxyActive: true,
      };
    });
    const fixture = await startHosted({
      guest: true, guestHome: true, providerId: 'openai',
      guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: account,
      createCodexAuthTokenReader: () => { throw new Error('unexpected owner account lookup'); },
      prepareCodexExtraSpawnConfig: prepare,
    });
    const first = await fixture.started;
    const firstTransport = vi.mocked(createStdioTransport).mock.results[0]?.value as FakeAppServerTransport;
    expect(firstTransport).toBeInstanceOf(FakeAppServerTransport);
    firstTransport.emitClose('fixture app-server exited');
    for await (const _event of first.events()) { void _event; }
    await Promise.resolve();

    const second = await fixture.agent.startSession({
      sessionId: 'hosted-session',
      model: 'gpt-5.5',
      providerId: 'openai',
      workingDir: fixture.workingDir,
      permissionMode: 'acceptEdits',
      deviceHosted: {
        workingDir: fixture.workingDir,
        extraDirs: [],
        writableDirs: [],
        platform: 'darwin',
        shell: 'zsh',
        isGitRepo: false,
        tunnelUrl: 'http://127.0.0.1:4000/',
        tunnelToken: 'tok',
        mcpServers: ['cindy_contacts'],
        mirrorRoot: path.dirname(fixture.workingDir),
        guest: true,
        guestHome: fixture.guestHome,
        guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      },
      [NATIVE_SUBSCRIPTION_ACCOUNT]: { ...account },
    });
    try {
      expect(prepare).toHaveBeenCalledTimes(2);
      const spawnCalls = vi.mocked(createStdioTransport).mock.calls;
      expect(spawnCalls.length).toBeGreaterThanOrEqual(2);
      expect(spawnCalls[1]?.[0]?.extraArgs).toContain('fixture_generation=2');
    } finally {
      await second.close().catch(() => undefined);
      await first.close().catch(() => undefined);
    }
  });

  it('does not hand an in-flight guest host to a caller with a different lease', async () => {
    const tokens = { accessToken: 'fixture-guest-token', chatgptAccountId: 'fixture-guest-account' };
    const configDir = await makeTempDir('maker-core-split-account-');
    const makeLease = (): NativeSubscriptionAccount => ({
      id: 'leased-account', configDir, sharedProviderId: 'openai-sub-test', assertCurrent() {},
      readState: async () => ({ authenticated: true }),
      readCodexTokens: async () => tokens,
    });
    const leaseA = makeLease();
    const leaseB = makeLease();
    let markFirstPrepareStarted!: () => void;
    const firstPrepareStarted = new Promise<void>((resolve) => { markFirstPrepareStarted = resolve; });
    let releaseFirstPrepare!: () => void;
    const firstPrepareGate = new Promise<void>((resolve) => { releaseFirstPrepare = resolve; });
    let prepareGeneration = 0;
    const prepare = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => {
      prepareGeneration += 1;
      const generation = prepareGeneration;
      const config = {
        extraArgs: ['-c', `fixture_generation=${generation}`],
        extraEnv: {},
        codexProxyActive: true,
      };
      if (generation === 1) {
        markFirstPrepareStarted();
        await firstPrepareGate;
      }
      return config;
    });
    const fixture = await startHosted({
      guest: true, guestHome: true, providerId: 'openai',
      guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: leaseA,
      createCodexAuthTokenReader: () => { throw new Error('unexpected owner account lookup'); },
      prepareCodexExtraSpawnConfig: prepare,
      manualStart: true,
    });
    const agentAny = fixture.agent as unknown as {
      getHost(remoteHostId: string | undefined, credentialMode: string | undefined, opts: Record<string, unknown>): Promise<object>;
    };
    const guestOptions = {
      keyOverride: 'local-guest:hosted-session',
      historyHome: path.join(fixture.guestHome!, 'codex'),
      sqliteHome: path.join(fixture.guestHome!, 'codex'),
      deviceHostedGuestProviderId: 'openai-sub-test',
      deviceHostedGuestSessionId: 'hosted-session',
      deviceHostedGuestModelIds: ['gpt-5.5'],
    };
    const first = agentAny.getHost(undefined, 'oauth-bearer', {
      ...guestOptions,
      nativeSubscriptionAccount: leaseA,
    });
    await firstPrepareStarted;
    const second = agentAny.getHost(undefined, 'oauth-bearer', {
      ...guestOptions,
      nativeSubscriptionAccount: leaseB,
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    releaseFirstPrepare();
    const [firstHost, secondHost] = await Promise.all([first, second]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(secondHost).not.toBe(firstHost);
  });

  it.each([
    { resume: false, budget: undefined, expected: 536_000 },
    { resume: true, budget: 268_000, expected: 268_000 },
  ])('uses the shared subscription window and compaction settings (resume: $resume, expected: $expected)', async ({ resume, budget, expected }) => {
    const sharedProviderId = 'openai-sub-test';
    const windowFor = (providerId?: string | null) => providerId === sharedProviderId ? 536_000 : 272_000;
    const resolveInfo = vi.fn<NonNullable<AgentDeps['resolveCodexContextWindowInfo']>>(async () => null);
    const fixture = await startHosted({
      guest: true, resume, providerId: 'openai', guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: {
        id: 'leased-account', configDir: await makeTempDir('maker-core-split-account-'),
        sharedProviderId, assertCurrent() {}, readState: async () => ({ authenticated: true }),
      },
      contextWindowBudget: budget,
      contextResolvers: {
        resolveCodexThreadContextWindow: windowFor,
        resolveModelContextLimit: windowFor,
        resolveModelCompactionPct: providerId => providerId === sharedProviderId ? 80 : 90,
        resolveCodexContextWindowInfo: resolveInfo,
      },
    });
    const handle = await fixture.started;
    try {
      expect(fixture.getHost.mock.calls[0]?.[2]).toMatchObject({
        customContextProviderId: sharedProviderId, customContextWindow: expected,
        deviceHostedGuestProviderId: 'openai',
      });
      await handle.getCodexContextWindowInfo?.();
      expect(resolveInfo.mock.calls[0]?.[1]).toMatchObject({
        model_context_window: expected, model_auto_compact_token_limit: expected * 0.8,
      });
      expect(await handle.requiresModelSwitchRebuild?.('gpt-5.5', {
        providerId: 'openai', contextWindowBudget: null,
      })).toBe(budget !== undefined);
    } finally {
      await handle.close();
    }
  });

  it.each([
    { compactionPolicy: { mode: 'pct' as const, pct: 80 }, expectedCompactLimit: Math.floor(536_000 * 0.8) },
    { compactionPolicy: { mode: 'native' as const }, expectedCompactLimit: Math.floor(536_000 * 0.9) },
  ])('applies guest compactionPolicy $compactionPolicy.mode on custom-context thread/start despite host resolver', async ({ compactionPolicy, expectedCompactLimit }) => {
    const sharedProviderId = 'openai-sub-test';
    const windowFor = (providerId?: string | null) => providerId === sharedProviderId ? 536_000 : 272_000;
    const fixture = await startHosted({
      guest: true, resume: false, providerId: 'openai', guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: {
        id: 'leased-account', configDir: await makeTempDir('maker-core-split-account-'),
        sharedProviderId, assertCurrent() {}, readState: async () => ({ authenticated: true }),
      },
      compactionPolicy,
      contextResolvers: {
        resolveCodexThreadContextWindow: windowFor,
        resolveModelContextLimit: windowFor,
        resolveModelCompactionPct: () => 75,
      },
    });
    const handle = await fixture.started;
    try {
      const startCall = fixture.request.mock.calls.find(([method]) => method === Method.ThreadStart);
      expect(startCall?.[1]).toMatchObject({
        config: {
          model_context_window: 536_000,
          model_auto_compact_token_limit: expectedCompactLimit,
        },
      });
    } finally {
      await handle.close();
    }
  });

  it('keeps the split subscription grant on guest startup and history-only fork', async () => {
    const account: NativeSubscriptionAccount = {
      id: 'leased-account', configDir: await makeTempDir('maker-core-split-account-'),
      sharedProviderId: 'openai-sub-test', assertCurrent: () => {},
      readState: async () => ({ authenticated: true }),
    };
    const prepare = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => {
      throw Object.assign(new Error('captured guest proxy configuration'), { codexSpawnConfigFatal: true });
    });
    const fixture = await startHosted({
      guest: true, providerId: 'openai', guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: account, prepareCodexExtraSpawnConfig: prepare,
      contextResolvers: {
        resolveCodexThreadContextWindow: provider => provider === account.sharedProviderId ? 536_000 : 272_000,
      },
    });
    await expect(fixture.started).rejects.toThrow('captured guest proxy configuration');
    const hostOptions = { deviceHostedGuestProviderId: account.sharedProviderId, credentialMode: 'oauth-bearer' };
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      ...hostOptions, deviceHostedGuestSessionId: 'hosted-session', deviceHostedGuestModelIds: ['gpt-5.5'],
      customContextProviderId: account.sharedProviderId, customContextWindow: 536_000,
    }));
    prepare.mockClear();
    await expect(fixture.agent.forkSdkSession({
      sourceSdkSessionId: 'guest-source', upToMessageId: undefined, lastTurnId: 'kept-turn',
      workingDir: fixture.workingDir, hostedGuestHome: fixture.guestHome, providerId: 'openai',
      [NATIVE_SUBSCRIPTION_ACCOUNT]: account,
    })).rejects.toThrow('captured guest proxy configuration');
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      ...hostOptions, nativeStorageOnly: true, deviceHostedGuestSessionId: expect.any(String),
    }));
    expect(prepare.mock.calls[0]?.[1]?.deviceHostedGuestSessionId).not.toBe('hosted-session');
  });

  it.each([false, true])('authenticates a shared Codex task with its leased account (resume: %s)', async (resume) => {
    const tokens = { accessToken: 'fixture-guest-token', chatgptAccountId: 'fixture-guest-account' };
    const readCodexTokens = vi.fn(async () => tokens);
    const defaultReader = vi.fn(() => { throw new Error('unexpected owner account lookup'); });
    const fixture = await startHosted({
      guest: true, resume, providerId: 'openai', guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: {
        id: 'leased-account', configDir: await makeTempDir('maker-core-split-account-'),
        sharedProviderId: 'openai-sub-test', assertCurrent() {}, readState: async () => ({ authenticated: true }),
        readCodexTokens,
      },
      createCodexAuthTokenReader: defaultReader,
      prepareCodexExtraSpawnConfig: async () => ({ extraArgs: [], extraEnv: {}, codexProxyActive: true }),
    });
    const handle = await fixture.started;
    try {
      expect(threadParams(fixture.request, 'account/login/start')).toEqual({ type: 'chatgptAuthTokens', ...tokens });
      expect(fixture.request.mock.calls.some(([method]) => method === (resume ? Method.ThreadResume : Method.ThreadStart))).toBe(true);
      expect(readCodexTokens).toHaveBeenCalled();
      expect(defaultReader).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it.each(['acceptEdits', 'bypassPermissions'] as const)('routes hosted workspace roots through the execution environment in %s mode', async (permissionMode) => {
    const root = await makeTempDir('maker-core-codex-hosted-roots-');
    const referenceDir = path.join(root, 'reference');
    const writableDir = path.join(root, 'output');
    const addedDir = path.join(root, 'additional-output');
    const fixture = await startHosted({
      guest: false,
      permissionMode,
      extraDirs: [referenceDir],
      writableDirs: [writableDir],
    });
    const handle = await fixture.started;
    try {
      const initial = threadParams(fixture.request, Method.ThreadStart);
      expect(initial).not.toHaveProperty('runtimeWorkspaceRoots');
      expect.soft(initial.environments).toEqual([{
        environmentId: expect.any(String),
        cwd: fixture.workingDir,
        runtimeWorkspaceRoots: [fixture.workingDir, referenceDir, writableDir],
      }]);

      await handle.setWritableDirs?.([writableDir, addedDir]);
      await handle.send({ type: 'user', content: 'use the added output directory' });
      const turn = threadParams(fixture.request, Method.TurnStart);
      expect(turn).not.toHaveProperty('runtimeWorkspaceRoots');
      expect(turn.environments).toEqual([{
        environmentId: expect.any(String),
        cwd: fixture.workingDir,
        runtimeWorkspaceRoots: [fixture.workingDir, referenceDir, writableDir, addedDir],
      }]);
    } finally {
      await handle.close();
    }
  });

  it.each([false, true])('isolates history-only guest forks before allocating a child (feature inspection fails: %s)', async (inspectionFails) => {
    const fixture = await startHosted({ guest: true });
    const handle = await fixture.started;
    await handle.close();
    fixture.request.mockClear();
    if (inspectionFails) {
      const baseRequest = fixture.request.getMockImplementation()!;
      fixture.request.mockImplementation(async (method, params) => {
        if (method === Method.ExperimentalFeatureList) throw new Error('feature inspection failed');
        return baseRequest(method, params);
      });
    }
    const forked = fixture.agent.forkSdkSession({
      sourceSdkSessionId: 'guest-source', upToMessageId: undefined,
      lastTurnId: 'kept-turn', workingDir: fixture.workingDir,
      hostedGuestHome: fixture.guestHome, providerId: SHARED_PROVIDER.providerId,
    });
    if (inspectionFails) {
      await expect(forked).rejects.toThrow('feature inspection failed');
      expect(fixture.request.mock.calls.some(([method]) => method === Method.ThreadFork)).toBe(false);
    } else {
      await expect(forked).resolves.toMatchObject({ newSdkSessionId: 'fork-thread-id' });
      expect(threadParams(fixture.request, Method.ThreadFork)).toMatchObject({
        config: {
          'mcp_servers.local_docs.enabled': false,
          'mcp_servers.cindy_contacts.enabled': false,
          'plugins."configured@personal".enabled': false,
          'features.apps': false,
          'features.hooks': false,
          'features.future_local_tool': false,
          'memories.use_memories': false,
        },
      });
    }
    expect(fixture.request.mock.calls.some(([method]) => method === Method.TurnStart)).toBe(false);
    expect(fixture.getHost).toHaveBeenLastCalledWith(undefined, expect.anything(), expect.objectContaining({
      nativeStorageOnly: true,
    }));
  });

  it.each([false, true])('keeps the task tool route and capability scope after rewind (guest: %s)', async (guest) => {
    const fixture = await startHosted({ guest });
    const handle = await fixture.started;
    const initial = threadParams(fixture.request, Method.ThreadStart);

    await expect(handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 1, lastTurnId: 'kept-turn' }))
      .resolves.toEqual({ sdkSessionId: 'fork-thread-id' });

    const fork = threadParams(fixture.request, Method.ThreadFork);
    expect(fork).toMatchObject({
      threadId: 'start-thread-id',
      lastTurnId: 'kept-turn',
      approvalPolicy: initial.approvalPolicy,
      sandbox: initial.sandbox,
      environments: initial.environments,
      config: {
        'mcp_servers.local_docs.enabled': false,
        'mcp_servers.cindy_contacts.enabled': true,
        'mcp_servers.cindy_contacts.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_contacts',
      },
    });
    expect(fork.config).toEqual(initial.config);
    if (guest) expect(fork.config).toMatchObject({
      'features.apps': false,
      'features.hooks': false,
      'features.plugins': false,
      'features.future_local_tool': false,
      'memories.use_memories': false,
    });

    await handle.send({ type: 'user', content: 'continue after rewind' });
    expect(threadParams(fixture.request, Method.TurnStart)).toMatchObject({
      threadId: 'fork-thread-id', environments: initial.environments,
    });
    await handle.close();
  });

  it.each([false, true])('isolates this computer\'s capabilities from a shared user (resume: %s)', async (resume) => {
    const fixture = await startHosted({ guest: true, resume });
    const handle = await fixture.started;
    const params = threadParams(fixture.request, resume ? Method.ThreadResume : Method.ThreadStart);
    const config = params.config as Record<string, unknown>;

    expect(config).toMatchObject({
      'features.hooks': false,
      'features.plugin_hooks': false,
      'features.apps': false,
      'features.plugins': false,
      'features.remote_plugin': false,
      'features.skill_mcp_dependency_install': false,
      'features.js_repl': false,
      'features.computer_use': false,
      'features.browser_use': false,
      'memories.generate_memories': false,
      'memories.use_memories': false,
      'mcp_servers.local_docs.enabled': false,
      'plugins."configured@personal".enabled': false,
      'plugins."configured@personal".mcp_servers.configured_server.enabled': false,
      'plugins."secret-plugin@personal".enabled': false,
      'mcp_servers.cindy_contacts.enabled': true,
      'mcp_servers.cindy_contacts.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_contacts',
    });
    expect(config.web_search).toBeUndefined();
    expect(config['features.multi_agent']).toBeUndefined();
    expect(config).toMatchObject({
      'features.image_generation': false,
      'features.in_app_local_automation': false,
      'features.network_proxy': false,
      'features.future_local_tool': false,
    });
    for (const key of ['features.shell_tool', 'features.view_image', 'features.shell_snapshot', 'features.item_ids', 'features.web_search_request']) {
      expect(config[key]).toBeUndefined();
    }
    expect(fixture.request.mock.calls.filter(([method]) => method === Method.ExperimentalFeatureList)
      .map(([, params]) => (params as { cursor?: string }).cursor)).toEqual([undefined, 'page-2']);
    expect(config.project_root_markers).toBeUndefined();
    const skills = config['skills.config'] as Array<{ path: string; enabled: boolean }>;
    expect(skills).toEqual(expect.arrayContaining([
      { path: fixture.hostSkill, enabled: false },
      { path: fixture.pluginSkill, enabled: false },
    ]));
    expect(skills.map((entry) => entry.path)).not.toContain(fixture.systemSkill);
    expect(skills.map((entry) => entry.path)).not.toContain(fixture.guestSkill);
    expect(String(params.developerInstructions ?? '')).not.toContain(GHOST_ROSTER);
    expect(fixture.getGhostRosterPrompt).not.toHaveBeenCalled();
    expect(fixture.getDisabledSkillPaths).not.toHaveBeenCalled();
    await handle.close();
  });

  it.each([
    { resume: false, tunnelMemory: false },
    { resume: true, tunnelMemory: false },
    { resume: false, tunnelMemory: true },
  ])('uses only the guest memory transport (resume: $resume, tunnel: $tunnelMemory)', async ({ resume, tunnelMemory }) => {
    const fixture = await startHosted({
      guest: true,
      resume,
      mcpProviders: [{ name: 'cindy_memory' }],
      makerMemoryEnabled: false,
      mcpServers: tunnelMemory ? ['cindy_memory'] : [],
    });
    const handle = await fixture.started;
    const config = threadParams(fixture.request, resume ? Method.ThreadResume : Method.ThreadStart).config as Record<string, unknown>;
    const memoryConfig = Object.fromEntries(Object.entries(config)
      .filter(([key]) => key.startsWith('mcp_servers.cindy_memory.')));
    expect(memoryConfig).toEqual(tunnelMemory ? {
      'mcp_servers.cindy_memory.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_memory',
      'mcp_servers.cindy_memory.http_headers': { Authorization: 'Bearer tok' },
      'mcp_servers.cindy_memory.enabled': true,
      'mcp_servers.cindy_memory.startup_timeout_sec': 600,
      'mcp_servers.cindy_memory.tool_timeout_sec': 600,
    } : {});
    await handle.close();
  });

  it('gives a shared user the roster from its own computer', async () => {
    const ownerRoster = 'TASK COMPUTER GHOST ROSTER';
    const fixture = await startHosted({ guest: true, ghostRosterSnapshot: ownerRoster, mcpServers: ['cindy'] });
    const handle = await fixture.started;
    const instructions = String(threadParams(fixture.request, Method.ThreadStart).developerInstructions ?? '');
    expect(instructions).toContain(ownerRoster);
    expect(instructions).not.toContain(GHOST_ROSTER);
    expect(fixture.getGhostRosterPrompt).not.toHaveBeenCalled();
    await handle.close();
  });

  it.each([false, true])('recovers the task-computer plugin gateway with its own tunnel (guest=%s)', async guest => {
    const fixture = await startHosted({ guest, resume: true, recoverPluginGateway: true,
      mcpServers: ['cindy_helper', 'cindy'] });
    const handle = await fixture.started;
    const originalId = handle.id;
    expect((await handle.readMcpServerTools?.('cindy'))?.state).toBe('failed');
    expect((await handle.readMcpServerTools?.('cindy_helper'))?.state).toBe('connected');
    await handle.send({ type: 'user', content: 'continue with the task computer plugins' }, { throwOnStartFailure: true });
    const resumes = fixture.request.mock.calls.filter(([method]) => method === Method.ThreadResume);
    expect(resumes).toHaveLength(2);
    expect(resumes[1][1]).toMatchObject({ threadId: originalId, config: {
      'mcp_servers.cindy.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy',
      'mcp_servers.cindy.enabled': true,
      'mcp_servers.cindy_helper.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_helper',
      'mcp_servers.local_docs.enabled': false,
    } });
    expect(fixture.request.mock.calls.filter(([method]) => method === Method.TurnStart)).toHaveLength(1);
    expect((await handle.readMcpServerTools?.('cindy'))?.state).toBe('connected');
    expect(handle.id).toBe(originalId);
    expect(fixture.host.retire).not.toHaveBeenCalled();
    await handle.close();
  });

  it('turns off this computer managed skills when the task computer brings its own', async () => {
    for (const controllerManagedSkills of [true, false]) {
      const fixture = await startHosted({ guest: false, controllerManagedSkills });
      const handle = await fixture.started;
      const config = threadParams(fixture.request, Method.ThreadStart).config as Record<string, unknown>;
      const disabled = (config['skills.config'] as Array<{ path: string; enabled: boolean }> | undefined ?? [])
        .filter((entry) => !entry.enabled).map((entry) => entry.path);
      expect(disabled.some((entry) => entry.includes('cindy-cindy%3Alearn'))).toBe(controllerManagedSkills);
      await handle.close();
    }
  });

  it('keeps same-account hosted sessions unchanged', async () => {
    const fixture = await startHosted({ guest: false });
    const handle = await fixture.started;
    const params = threadParams(fixture.request, Method.ThreadStart);
    const config = params.config as Record<string, unknown>;

    for (const key of [
      'features.hooks', 'features.apps', 'features.plugins', 'features.remote_plugin', 'features.js_repl',
      'memories.use_memories', 'memories.generate_memories', 'project_root_markers',
      'plugins."configured@personal".enabled', 'plugins."secret-plugin@personal".enabled',
    ]) {
      expect(config[key]).toBeUndefined();
    }
    const skillPaths = (config['skills.config'] as Array<{ path: string }> | undefined ?? []).map((entry) => entry.path);
    expect(skillPaths).not.toContain(fixture.pluginSkill);
    expect(skillPaths).not.toContain(fixture.systemSkill);
    expect(config).toMatchObject({
      'mcp_servers.local_docs.enabled': false,
      'mcp_servers.cindy_contacts.enabled': true,
      'mcp_servers.cindy_contacts.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_contacts',
    });
    expect(String(params.developerInstructions)).toContain(GHOST_ROSTER);
    expect(fixture.getDisabledSkillPaths).toHaveBeenCalled();
    expect(fixture.request.mock.calls.some(([method]) => method === Method.McpServerStatusList)).toBe(false);
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ExperimentalFeatureList)).toBe(false);
    expect(config['features.image_generation']).toBeUndefined();
    expect(config['shell_environment_policy.set.CINDY_INPUT_HANDOFF_ROUTE']).toBeUndefined();
    await handle.close();
  });

  it.each([false, true])('configures hosted MCP Authorization headers and remote timeouts (guest: %s)', async (guest) => {
    const fixture = await startHosted({ guest, mcpServers: ['cindy_contacts', 'cindy_helper'] });
    const handle = await fixture.started;
    const config = threadParams(fixture.request, Method.ThreadStart).config as Record<string, unknown>;

    expect(config).toMatchObject({
      'mcp_servers.cindy_contacts.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_contacts',
      'mcp_servers.cindy_contacts.http_headers': { Authorization: 'Bearer tok' },
      'mcp_servers.cindy_contacts.enabled': true,
      'mcp_servers.cindy_contacts.startup_timeout_sec': 600,
      'mcp_servers.cindy_contacts.tool_timeout_sec': 600,
      'mcp_servers.cindy_helper.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_helper',
      'mcp_servers.cindy_helper.http_headers': { Authorization: 'Bearer tok' },
      'mcp_servers.cindy_helper.enabled': true,
      'mcp_servers.cindy_helper.startup_timeout_sec': 600,
      'mcp_servers.cindy_helper.tool_timeout_sec': 3720,
    });
    await handle.close();
  });

  it('refuses a shared user when Codex cannot list its features', async () => {
    const fixture = await startHosted({ guest: true, noFeatureList: true });
    await expect(fixture.started).rejects.toThrow(/Cannot start Codex for a shared user safely/);
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ThreadStart)).toBe(false);
  });

  it('keeps MCP status timeouts fail-closed and cleans up before reporting stopped', async () => {
    const fixture = await startHosted({
      guest: true,
      mcpStatusFailure: new AppServerRequestTimeoutError(Method.McpServerStatusList, 60_000),
    });
    await expect(fixture.started).rejects.toMatchObject({
      name: 'AgentStartupStoppedError',
      cause: expect.objectContaining({ message: expect.stringContaining('mcpServerStatus/list timed out') }),
    });
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ThreadStart)).toBe(false);
    expect(fixture.host.subscribeThread).not.toHaveBeenCalled();
    expect(fixture.host.retire).toHaveBeenCalled();
    expect((fixture.agent as unknown as { hosts: Map<string, unknown> }).hosts.size).toBe(0);
    const retireCalls = fixture.host.retire.mock.calls.length;
    await fixture.agent.dispose();
    await fixture.agent.dispose();
    expect(fixture.host.retire).toHaveBeenCalledTimes(retireCalls);
  });

  it('refuses a shared user without its own Codex home', async () => {
    const fixture = await startHosted({ guest: true, guestHome: false });
    await expect(fixture.started).rejects.toThrow(/^\[REMOTE_AGENT_UNSUPPORTED\]/);
    expect(fixture.getHost).not.toHaveBeenCalled();
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ThreadStart)).toBe(false);
  });

  it('still starts same-account hosted sessions with personal global Codex instructions', async () => {
    const fixture = await startHosted({ guest: false, codexHomeInstructions: 'PRIVATE HOST RULES' });
    const handle = await fixture.started;
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ThreadStart)).toBe(true);
    await handle.close();
  });

  it.each([false, true])('runs a shared user in its own CODEX_HOME with login supplied by the token bridge (resume: %s)', async (resume) => {
    const fixture = await startHosted({ guest: true, guestHome: true, resume, codexHomeInstructions: 'PRIVATE HOST RULES' });
    const handle = await fixture.started;
    const guestCodexHome = path.join(fixture.guestHome!, 'codex');
    expect((await fs.stat(guestCodexHome)).isDirectory()).toBe(true);
    const options = fixture.getHost.mock.calls.find(([, , opts]) => opts?.historyHome)?.[2] as Record<string, unknown> | undefined;
    expect(options).toMatchObject({ historyHome: guestCodexHome, sqliteHome: guestCodexHome });
    expect(String(options?.keyOverride)).toMatch(/^local-guest:hosted-session/);
    expect(options?.deviceHostedGuestProviderId).toBe('xd');
    expect(options?.deviceHostedGuestSessionId).toBe('hosted-session');
    expect(options?.deviceHostedGuestModelIds).toEqual(SHARED_PROVIDER.modelIds);
    expect(fixture.prepareCodexResumeSession).not.toHaveBeenCalled();
    expect(fixture.resolveCodexThreadStorage).not.toHaveBeenCalled();
    expect(fixture.prepareCodexSkills).not.toHaveBeenCalled();
    expect(fixture.recordCodexThreadLocation).not.toHaveBeenCalled();
    await handle.close();
  });

  it('keeps same-account hosted sessions on this computer\'s CODEX_HOME', async () => {
    const fixture = await startHosted({ guest: false, resume: true });
    const handle = await fixture.started;
    expect(fixture.getHost.mock.calls.some(([, , opts]) => opts?.historyHome)).toBe(false);
    expect(fixture.getHost.mock.calls.some(([, , opts]) => opts && 'deviceHostedGuestProviderId' in opts)).toBe(false);
    expect(fixture.getHost.mock.calls.some(([, , opts]) => opts && 'deviceHostedGuestSessionId' in opts)).toBe(false);
    expect(fixture.prepareCodexResumeSession).toHaveBeenCalled();
    expect(fixture.resolveCodexThreadStorage).toHaveBeenCalled();
    expect(fixture.prepareCodexSkills).toHaveBeenCalled();
    await handle.close();
  });

  it.each([false, true])('lets thread requests keep waiting while the tunnel still has traffic (#5764, resume: %s)', async (resume) => {
    const linkActivity = vi.fn(() => ({
      lastActivityAt: 1_234,
      execRequests: 4,
      execResponses: 3,
      execMaxInFlight: 2,
      httpInFlight: 0,
    }));
    const fixture = await startHosted({ guest: true, resume, linkActivity });
    const handle = await fixture.started;
    const optionsOf = (method: string) => requestOptions(fixture.request, method) as {
      timeoutMs?: number;
      extendWhileProgress?: { lastProgressAt(): number | null; idleMs: number; maxMs: number; describe?(): string };
    } | undefined;
    const thread = optionsOf(resume ? Method.ThreadResume : Method.ThreadStart);
    expect(thread).toMatchObject({ timeoutMs: 60_000, extendWhileProgress: { idleMs: 60_000, maxMs: 300_000 } });
    expect(thread?.extendWhileProgress?.lastProgressAt()).toBe(1_234);
    expect(thread?.extendWhileProgress?.describe?.()).toContain('execution environment answered 3/4 requests');
    await handle.send({ type: 'user', content: 'hi' });
    expect(optionsOf(Method.TurnStart)).toMatchObject({ timeoutMs: 60_000, extendWhileProgress: { idleMs: 60_000 } });
    await handle.close();
  });

  it('keeps hosted turn/start alive across a single 45s link retry stall and still times out after 60s silence', async () => {
    vi.useFakeTimers();
    try {
      let activityAt = Date.now();
      const linkActivity = vi.fn(() => ({
        lastActivityAt: activityAt,
        execRequests: 1435,
        execResponses: 1434,
        execMaxInFlight: 12,
        execOldestPending: { method: 'fs/getMetadata', waitedMs: Math.max(0, Date.now() - activityAt) },
        execRoundTripAvgMs: 1_900,
        execRoundTripMaxMs: 45_400,
        httpInFlight: 0,
      }));
      const fixture = await startHosted({ guest: true, linkActivity });
      const handle = await fixture.started;
      const transport = new FakeAppServerTransport();
      const client = new AppServerClient({ createTransport: () => transport, logger: noopLogger() });
      client.start();
      const baseRequest = fixture.request.getMockImplementation()!;
      fixture.request.mockImplementation(async (
        method: string,
        params: unknown,
        options?: { timeoutMs?: number; extendWhileProgress?: RequestProgressDeadline },
      ) => (method === Method.TurnStart ? client.request(method, params, options) : baseRequest(method, params)));
      try {
        const firstSend = handle.send({ type: 'user', content: 'slow retry turn' }, { throwOnStartFailure: true });
        await vi.advanceTimersByTimeAsync(50_000);
        activityAt = Date.now();
        await vi.advanceTimersByTimeAsync(45_000);
        const firstId = (JSON.parse(transport.lines.at(-1)!) as { id: number }).id;
        transport.emitLine({ id: firstId, result: { turn: { id: 'turn-recovered' } } });
        await expect(firstSend).resolves.toBeUndefined();

        activityAt = Date.now();
        const secondSend = handle.send({ type: 'user', content: 'stalled turn' }, { throwOnStartFailure: true });
        const secondOutcome = secondSend.then(() => 'ok', (error: Error) => error.message);
        await vi.advanceTimersByTimeAsync(50_000);
        activityAt = Date.now();
        await vi.advanceTimersByTimeAsync(60_000);
        await expect(secondOutcome).resolves.toContain('timed out after 110000ms');
      } finally {
        await client.close();
        await handle.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends hosted workspace profile lifecycle requests with tunnel progress', async () => {
    const linkActivity = vi.fn(() => ({
      lastActivityAt: 1_234,
      execRequests: 4,
      execResponses: 3,
      execMaxInFlight: 2,
      httpInFlight: 0,
    }));
    const fixture = await startHosted({ guest: true, linkActivity });
    const handle = await fixture.started;
    await handle.setExtraDirs?.(['/shared-profile']);
    await handle.send({ type: 'user', content: 'use the hosted profile' });

    const replacementCall = fixture.request.mock.calls
      .filter(([method]) => method === Method.ThreadStart)[1] as unknown as [string, unknown, unknown] | undefined;
    const replacement = replacementCall?.[2] as Record<string, unknown> | undefined;
    expect(replacement).toMatchObject({
      timeoutMs: 360_000,
      extendWhileProgress: { idleMs: 360_000, maxMs: 600_000 },
    });
    const progress = replacement?.extendWhileProgress as {
      lastProgressAt(): number | null;
      describe?(): string;
    };
    expect(progress.lastProgressAt()).toBe(1_234);
    expect(progress.describe?.()).toContain('execution environment answered 3/4 requests');
    await handle.close();
  });

  it('keeps the hosted profile lifecycle acceptance open with tunnel progress and cleans up late responses', async () => {
    let activityAt = 0;
    const linkActivity = vi.fn(() => ({
      lastActivityAt: activityAt,
      execRequests: 4,
      execResponses: 3,
      execMaxInFlight: 2,
      httpInFlight: 0,
    }));
    const fixture = await startHosted({ guest: true, linkActivity });
    const handle = await fixture.started;
    const host = await fixture.getHost.mock.results[0]!.value;
    const appServer = installRealAppServerReplacement(fixture);
    await handle.setExtraDirs?.(['/shared-profile']);
    activityAt = Date.now() + 45_000;
    vi.useFakeTimers();
    let sendSettled = false;
    try {
      const sendPromise = handle.send(
        { type: 'user', content: 'use the hosted profile' },
        { throwOnStartFailure: true },
      );
      void sendPromise.then(
        () => {
          sendSettled = true;
        },
        () => {
          sendSettled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendSettled).toBe(false);
      activityAt = Date.now() + 10_000;
      await vi.advanceTimersByTimeAsync(70_000);
      await expect(sendPromise).rejects.toThrow(/did not acknowledge within 130000ms/);
      expect(fixture.request.mock.calls.filter(
        ([method]) => method === Method.ThreadStart,
      )).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
    appServer.transport.emitLine({
      id: appServer.lastRequestId(),
      result: {
        thread: { id: 'late-thread-id' },
        model: 'gpt-5.5',
        modelProvider: 'openai',
        cwd: '/repo',
      },
    });
    await vi.waitFor(() => expect(host.unsubscribeThread).toHaveBeenCalledWith('late-thread-id'));
    await appServer.client.close();
    await handle.close();
  });

  it('clears an unanswered profile replacement after the late response window', async () => {
    const linkActivity = vi.fn(() => ({
      lastActivityAt: null,
      execRequests: 0,
      execResponses: 0,
      execMaxInFlight: 0,
      httpInFlight: 0,
    }));
    const fixture = await startHosted({ guest: true, linkActivity });
    const handle = await fixture.started;
    const host = await fixture.getHost.mock.results[0]!.value;
    const appServer = installRealAppServerReplacement(fixture);
    await handle.setExtraDirs?.(['/shared-profile']);
    vi.useFakeTimers();
    try {
      const sendPromise = handle.send(
        { type: 'user', content: 'use the hosted profile' },
        { throwOnStartFailure: true },
      );
      void sendPromise.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(sendPromise).rejects.toThrow(/did not acknowledge within 60000ms/);
      await vi.advanceTimersByTimeAsync(310_000);
      await expect(appServer.innerSettled()).resolves.toMatchObject({
        ok: false,
        message: expect.stringMatching(/timed out after 360000ms/),
      });
    } finally {
      vi.useRealTimers();
    }
    appServer.transport.emitLine({
      id: appServer.lastRequestId(),
      result: { thread: { id: 'too-late-thread-id' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.unsubscribeThread).not.toHaveBeenCalled();
    await appServer.client.close();
    await handle.close();
  });

  it('keeps the fixed limit when the host provides no tunnel activity', async () => {
    const fixture = await startHosted({ guest: false });
    const handle = await fixture.started;
    const options = requestOptions(fixture.request, Method.ThreadStart);
    expect(options).toMatchObject({ timeoutMs: 60_000 });
    expect(options).not.toHaveProperty('extendWhileProgress');
    await handle.setExtraDirs?.(['/shared-profile']);
    await handle.send({ type: 'user', content: 'use the hosted profile' });
    const replacementCall = fixture.request.mock.calls
      .filter(([method]) => method === Method.ThreadStart)[1] as unknown as [string, unknown, unknown] | undefined;
    const replacement = replacementCall?.[2] as Record<string, unknown> | undefined;
    expect(replacement).toMatchObject({ timeoutMs: 360_000 });
    expect(replacement).not.toHaveProperty('extendWhileProgress');
    await handle.close();
  });

  it.each([
    ['re-registers a disconnected execution environment', 0, 'disconnected', 2],
    ['leaves an execution environment that is still connecting', 0, 'pending', 1],
    ['does not query a connected execution environment', 1, 'ready', 1],
  ] as const)('%s before the next turn of a hosted session', async (_label, open, status, registered) => {
    const linkActivity = vi.fn(() => ({
      lastActivityAt: 1_234,
      execRequests: 0,
      execResponses: 0,
      execMaxInFlight: 0,
      httpInFlight: 0,
      wsConnectionsOpen: open,
    }));
    const fixture = await startHosted({ guest: true, linkActivity });
    const handle = await fixture.started;
    const base = fixture.request.getMockImplementation()!;
    fixture.request.mockImplementation(async (method: string, params: unknown) => (
      method === Method.EnvironmentStatus
        ? { status, error: 'timed out waiting for exec-server initialize handshake after 10s' }
        : base(method, params)
    ));
    await handle.send({ type: 'user', content: 'hello' });
    const methods = fixture.request.mock.calls.map(([method]) => method);
    expect(methods.filter((method) => method === Method.EnvironmentAdd)).toHaveLength(registered);
    expect(methods.includes(Method.EnvironmentStatus)).toBe(open === 0);
    expect(methods.lastIndexOf(Method.EnvironmentAdd)).toBeLessThan(methods.indexOf(Method.TurnStart));
    const environmentIds = fixture.request.mock.calls
      .filter(([method]) => method === Method.EnvironmentAdd)
      .map(([, params]) => (params as { environmentId: string }).environmentId);
    expect(new Set(environmentIds).size).toBe(1);
    const turnEnvironments = threadParams(fixture.request, Method.TurnStart).environments as Array<{ environmentId: string }>;
    expect(turnEnvironments.map((environment) => environment.environmentId)).toEqual([environmentIds[0]]);
    await handle.close();
  });

  it('refuses a shared user on a provider other than the shared one', async () => {
    const fixture = await startHosted({ guest: true, providerId: 'openai' });
    await expect(fixture.started).rejects.toThrow(/^\[REMOTE_AGENT_PROVIDER_NOT_ALLOWED\]/);
    expect(fixture.getHost).not.toHaveBeenCalled();
  });

  it.each([
    ['guest', 'private', true, false, undefined],
    ['guest', 'guest', true, true, undefined],
    ['custom-provider guest', 'private', true, false, 'xai'],
    ['custom-provider guest', 'guest', true, true, 'xai'],
    ['same-account', 'private', false, true, undefined],
  ] as const)('resolves a leading slash Skill for a %s session only from allowed Skills (/%s)', async (_label, name, guest, resolved, providerId) => {
    const fixture = await startHosted({
      guest,
      ...(providerId ? { providerId, guestProvider: { ...SHARED_PROVIDER, providerId, modelIds: ['xai/grok-4.3'] } } : {}),
    });
    const handle = await fixture.started;
    await handle.send({ type: 'user', content: `/${name} go` });
    const turn = threadParams(fixture.request, Method.TurnStart);
    const skillInputs = (turn.input as Array<{ type: string; path?: string }>).filter((item) => item.type === 'skill');
    const expectedPath = name === 'guest' ? fixture.guestSkill : fixture.hostSkill;
    expect(skillInputs.map((item) => item.path)).toEqual(resolved ? [expectedPath] : []);
    if (guest) {
      expect(fixture.getHost).not.toHaveBeenCalledWith(undefined, 'provider-oauth', expect.objectContaining({ hostPurpose: 'control-plane' }));
    }
    await handle.close();
  });

  it('does not restore a decorated Skill command in a hosted guest session', async () => {
    const fixture = await startHosted({ guest: true, guestHome: true });
    const handle = await fixture.started;
    const raw = '/guest go';
    const wire = `[UI language] English\n\n${raw}`;
    try {
      await handle.send({ type: 'user', content: wire }, {
        [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: raw },
      });
      expect(threadParams(fixture.request, Method.TurnStart).input).toEqual([{ type: 'text', text: wire }]);
    } finally {
      await handle.close();
    }
  });

  it('skips leading slash Skill resolution when literalText is true', async () => {
    const fixture = await startHosted({ guest: false });
    const handle = await fixture.started;
    try {
      await handle.send({ type: 'user', content: '/private explain this skill' }, { literalText: true });
      expect(threadParams(fixture.request, Method.TurnStart).input).toEqual([
        { type: 'text', text: '/private explain this skill' },
      ]);
    } finally {
      await handle.close();
    }
  });

  it('drops the spawn model-override switch from a shared user\'s app-server configuration', () => {
    expect(withoutCodexSpawnModelOverrides([
      '-c', 'model_catalog_json="/tmp/catalog.json"',
      '-c', 'features.multi_agent_v2.expose_spawn_agent_model_overrides=true',
      '--config', 'features.multi_agent_v2.expose_spawn_agent_model_overrides=true',
      '-c', 'model_provider="fixture"',
    ])).toEqual([
      '-c', 'model_catalog_json="/tmp/catalog.json"',
      '-c', 'model_provider="fixture"',
    ]);
  });
});
