/**
 * 设备托管会话属于另一个账号(供应商分享的受邀者)时，Codex 不带本机用户的插件、技能、MCP、
 * hooks、connectors、记忆、全局说明、插件清单与通讯录说明；经隧道的 MCP 与受邀者带来的技能
 * 保持可用，联网搜索不变；只用分享的供应商(独占的 app-server 带上它，不开 spawn 的模型覆写)。
 * 同账号托管会话不变。
 */
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, DeviceHostedSession, StartSessionOptions } from '../../base-agent.js';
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

/** 假传输：让 profile 生命周期请求走真实 AppServerClient 的 pending/超时逻辑。 */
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
}

/**
 * 让 profile 替换请求走真实 AppServerClient + 假传输(#5774 review)：请求的
 * timeoutMs/extendWhileProgress 由 AppServerClient 的 pending 超时逻辑真实执行，
 * 才能验证接受期限收口后晚到响应仍被 pending 收下、晚到窗口结束后请求被清除。
 * 受控 Promise 会绕过内层超时，即使两层同上限丢响应也测不出来。
 */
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
    // startSession 的首次 thread/start 已经发完；此后唯一的 ThreadStart 就是 profile 替换。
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
  /**
   * 受邀者目录(远程 Agent 运行根下按控制端分开)：Codex 用其中的 codex 子目录作 CODEX_HOME。
   * 受邀者默认有；显式 false 模拟没有受邀者目录的旧接线。
   */
  guestHome?: boolean;
  /** 受邀者启动时用的来源；默认就是分享的供应商(xd)。 */
  providerId?: string;
  guestProvider?: DeviceHostedSession['guestProvider'];
  subscriptionAccount?: NativeSubscriptionAccount;
  createCodexAuthTokenReader?: AgentDeps['createCodexAuthTokenReader'];
  prepareCodexExtraSpawnConfig?: AgentDeps['prepareCodexExtraSpawnConfig'];
  /** app-server 不给功能清单(旧版本或出错)。 */
  noFeatureList?: boolean;
  /** Process-level MCP isolation must still fail closed after local provisioning is removed. */
  mcpStatusFailure?: Error;
  /** 宿主提供的任务隧道往来记录。 */
  linkActivity?: DeviceHostedSession['linkActivity'];
  /** 任务所在电脑带来的插件花名册快照。 */
  ghostRosterSnapshot?: string;
  /** 经隧道的 Cindy MCP；默认只有通讯录。 */
  mcpServers?: string[];
  /** Independently failed task-computer plugin gateway; cold resume repairs it. */
  recoverPluginGateway?: boolean;
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemoryEnabled?: boolean;
  /** 任务所在电脑带来了自己的托管 Skill。 */
  controllerManagedSkills?: boolean;
  tunnelUrl?: string;
}

/** app-server 的功能清单，分两页返回。 */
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
  // 真实的 app-server 报告的是它实际使用的 CODEX_HOME：受邀者会话是受邀者目录。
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
    vi.mocked(createStdioTransport).mockImplementationOnce(() => new FakeAppServerTransport(request));
  }

  const deviceHosted: DeviceHostedSession = {
    workingDir,
    extraDirs: fixture.extraDirs ?? [],
    writableDirs: fixture.writableDirs ?? [],
    platform: 'darwin',
    shell: 'zsh',
    isGitRepo: false,
    tunnelUrl: fixture.tunnelUrl ?? 'http://127.0.0.1:4000/',
    tunnelToken: 'tok',
    mcpServers: fixture.mcpServers ?? ['cindy_contacts'],
    mirrorRoot,
    ...(fixture.guest ? { guest: true, guestProvider: fixture.guestProvider ?? SHARED_PROVIDER } : {}),
    ...(guestHome ? { guestHome } : {}),
    ...(fixture.linkActivity ? { linkActivity: fixture.linkActivity } : {}),
    ...(fixture.controllerManagedSkills ? { controllerManagedSkills: { claudePluginRoots: [] } } : {}),
  };
  const started = agent.startSession({
    sessionId: 'hosted-session',
    model: fixture.guestProvider?.modelIds[0] ?? 'gpt-5.5',
    ...(fixture.guest ? { providerId: fixture.providerId ?? SHARED_PROVIDER.providerId } : {}),
    workingDir,
    permissionMode: fixture.permissionMode ?? 'acceptEdits',
    makerMemoryEnabled: fixture.makerMemoryEnabled,
    extraDirs: fixture.extraDirs,
    writableDirs: fixture.writableDirs,
    deviceHosted,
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

/** host.request 的第三个参数(超时与顺延设置)。 */
function requestOptions(request: ReturnType<typeof vi.fn>, method: string): Record<string, unknown> | undefined {
  return request.mock.calls.find(([called]) => called === method)?.[2] as Record<string, unknown> | undefined;
}

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose().catch(() => undefined)));
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Codex device-hosted guest sessions', () => {
  // Unit, provider sharing §12. A split subscription uses the native OpenAI transport
  // while the host authorizes only the specific share. Same-ID fixtures missed its 403.
  it('keeps the split subscription grant on guest startup and history-only fork', async () => {
    const account: NativeSubscriptionAccount = {
      id: 'leased-account', configDir: await makeTempDir('maker-core-split-account-'),
      sharedProviderId: 'openai-sub-test', assertCurrent: () => {},
      readState: async () => ({ authenticated: true }),
    };
    // Stop at the host's actual proxy-configuration boundary, before starting Codex.
    const prepare = vi.fn<NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>>(async () => {
      throw Object.assign(new Error('captured guest proxy configuration'), { codexSpawnConfigFatal: true });
    });
    const fixture = await startHosted({
      guest: true, providerId: 'openai', guestProvider: { ...SHARED_PROVIDER, providerId: 'openai' },
      subscriptionAccount: account, prepareCodexExtraSpawnConfig: prepare,
    });
    await expect(fixture.started).rejects.toThrow('captured guest proxy configuration');
    const hostOptions = { deviceHostedGuestProviderId: account.sharedProviderId, credentialMode: 'oauth-bearer' };
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      ...hostOptions, deviceHostedGuestSessionId: 'hosted-session', deviceHostedGuestModelIds: ['gpt-5.5'],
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

  // A valid route alone cannot establish which subscription the native app-server logs in to.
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

  // 测试价值：startSession / setWritableDirs / send 生成的 exec-server 环境必须带齐模型可见的目录。
  // 依据：本 PR 修复了 Claude hosted 遗漏附加目录；Codex 原有 runtimeWorkspaceRoots 用例只覆盖本机路径。
  // 最小失败输入：hosted 初始只读、可写目录各一个，追加可写目录后发送；完全访问也不能省略目录。
  // tier：unit，复用内存 app-server fake，断言 thread/start 和 turn/start 的真实协议参数。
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

  // Provider sharing §9.5: even a history-only native fork initializes MCP and
  // connectors. Existing fork tests covered proxy/history ownership only.
  // Minimal input: one guest source and a native turn anchor; tier: unit.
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

  // Provider sharing §9.5: rewind must retain the consumer's MCP transport and
  // guest isolation. Startup-only coverage missed that native fork reloads host
  // defaults. Minimal input: a hosted session rewound at a persisted turn anchor;
  // tier: unit, through startSession -> commitRewindFiles -> send.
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
      // 本机的 MCP 与插件(含插件 MCP)停用。
      'mcp_servers.local_docs.enabled': false,
      'plugins."configured@personal".enabled': false,
      'plugins."configured@personal".mcp_servers.configured_server.enabled': false,
      'plugins."secret-plugin@personal".enabled': false,
      // 经隧道的 MCP 指向受邀者电脑并保持启用。
      'mcp_servers.cindy_contacts.enabled': true,
      'mcp_servers.cindy_contacts.url': 'http://127.0.0.1:4000/t/tok/mcp/cindy_contacts',
    });
    // 联网搜索与同账号托管会话一致，不额外关闭。
    expect(config.web_search).toBeUndefined();
    expect(config['features.multi_agent']).toBeUndefined();
    // Codex 功能按白名单：名单外的(本机开着的、关着的、Codex 新增的)都写 false；名单内的、已移除的、
    // 关着的旧开关不动。功能清单逐页取完。
    expect(config).toMatchObject({
      'features.image_generation': false,
      'features.in_app_local_automation': false,
      'features.network_proxy': false,
      'features.future_local_tool': false,
    });
    // shell 快照由执行环境在受邀者电脑上生成，保持开启。
    for (const key of ['features.shell_tool', 'features.view_image', 'features.shell_snapshot', 'features.item_ids', 'features.web_search_request']) {
      expect(config[key]).toBeUndefined();
    }
    expect(fixture.request.mock.calls.filter(([method]) => method === Method.ExperimentalFeatureList)
      .map(([, params]) => (params as { cursor?: string }).cursor)).toEqual([undefined, 'page-2']);
    // 项目说明经执行环境从受邀者电脑读取，项目根的判定与同账号一致。
    expect(config.project_root_markers).toBeUndefined();
    // 本机用户的技能关闭；Codex 自带的与受邀者带来的保留。
    const skills = config['skills.config'] as Array<{ path: string; enabled: boolean }>;
    expect(skills).toEqual(expect.arrayContaining([
      { path: fixture.hostSkill, enabled: false },
      { path: fixture.pluginSkill, enabled: false },
    ]));
    expect(skills.map((entry) => entry.path)).not.toContain(fixture.systemSkill);
    expect(skills.map((entry) => entry.path)).not.toContain(fixture.guestSkill);
    // 不带本机的插件清单与技能偏好。
    expect(String(params.developerInstructions ?? '')).not.toContain(GHOST_ROSTER);
    expect(fixture.getGhostRosterPrompt).not.toHaveBeenCalled();
    expect(fixture.getDisabledSkillPaths).not.toHaveBeenCalled();
    await handle.close();
  });

  // #10533 review: an executor memory provider does not mean the guest host has
  // its transport. A bare enabled override makes native thread/start fail.
  // Unit: real startSession projection; old fixtures had no executor providers.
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
      'mcp_servers.cindy_memory.enabled': true,
    } : {});
    await handle.close();
  });

  // 插件工具经隧道回到受邀者电脑：花名册用它带来的快照，本机的仍不读。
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

  // Plugin gateway recovery must preserve provider-sharing §9 isolation and
  // task-computer routing. Existing helper tests only use local MCP config.
  // Unit tier, production hosted Agent.send: failed cindy + healthy helper on
  // a resumed task; inspect the cold-resume wire config and single input.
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

  // 任务所在电脑带来的托管 Skill 作为项目 Skill 加载；共用 CODEX_HOME 里本机的那份对这个线程停用，不重复出现。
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
    // 只有本机用户自己的技能停用偏好，不做逐项隔离。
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
    // 同账号不检查本机 Skill / MCP 清单(Review 与受邀者才逐项关闭)，Codex 功能也不按白名单收窄。
    expect(fixture.request.mock.calls.some(([method]) => method === Method.McpServerStatusList)).toBe(false);
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ExperimentalFeatureList)).toBe(false);
    expect(config['features.image_generation']).toBeUndefined();
    // Terminal password prompts would reach this computer's owner, not the account running the task.
    expect(config['shell_environment_policy.set.CINDY_INPUT_HANDOFF_ROUTE']).toBeUndefined();
    await handle.close();
  });

  it('refuses a shared user when Codex cannot list its features', async () => {
    const fixture = await startHosted({ guest: true, noFeatureList: true });
    await expect(fixture.started).rejects.toThrow(/Cannot start Codex for a shared user safely/);
    expect(fixture.request.mock.calls.some(([method]) => method === Method.ThreadStart)).toBe(false);
  });

  // Unit: the existing fixture bypasses the Desktop spawn factory. Verify that
  // removing local MCP provisioning never makes a failed runtime inventory safe,
  // and that failure before thread/start still retires its isolated host.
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
    // 没有受邀者目录就只能用本机用户任务共用的 app-server(带着本机的登录与子代理调配)：不启动。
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
    // 本机用户写了全局说明：受邀者有自己的 CODEX_HOME，照常启动，不读到本机的说明。
    const fixture = await startHosted({ guest: true, guestHome: true, resume, codexHomeInstructions: 'PRIVATE HOST RULES' });
    const handle = await fixture.started;
    const guestCodexHome = path.join(fixture.guestHome!, 'codex');
    expect((await fs.stat(guestCodexHome)).isDirectory()).toBe(true);
    const options = fixture.getHost.mock.calls.find(([, , opts]) => opts?.historyHome)?.[2] as Record<string, unknown> | undefined;
    // historyHome ≠ 本机 CODEX_HOME：AppServerHost 走 ephemeral 凭证存储 + token 桥(createCodexAuthTokenReader)，
    // 本机的 auth.json 不复制也不在受邀者目录里刷新。
    expect(options).toMatchObject({ historyHome: guestCodexHome, sqliteHome: guestCodexHome });
    expect(String(options?.keyOverride)).toMatch(/^local-guest:hosted-session/);
    // 独占的 app-server 带上分享的供应商：host 据此只留这个供应商的路由，不开智能子代理调配。
    expect(options?.deviceHostedGuestProviderId).toBe('xd');
    expect(options?.deviceHostedGuestSessionId).toBe('hosted-session');
    expect(options?.deviceHostedGuestModelIds).toEqual(SHARED_PROVIDER.modelIds);
    // 不按 id 到本机用户的 Codex 历史里查找，不把本机托管技能投影进来，也不登记线程位置。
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
    expect(thread).toMatchObject({ timeoutMs: 60_000, extendWhileProgress: { idleMs: 30_000, maxMs: 300_000 } });
    expect(thread?.extendWhileProgress?.lastProgressAt()).toBe(1_234);
    expect(thread?.extendWhileProgress?.describe?.()).toContain('execution environment answered 3/4 requests');
    await handle.send({ type: 'user', content: 'hi' });
    expect(optionsOf(Method.TurnStart)).toMatchObject({ timeoutMs: 60_000, extendWhileProgress: { idleMs: 30_000 } });
    await handle.close();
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
    // 内层 host.request = 外层接受期限(60s 基准 / 30s 静默 / 5min 封顶，见
    // criticalThreadRpcOptions)+ 5min 晚到响应窗口：接受期限收口后内层还要能收到
    // 晚到响应跑 onLateResolve 清理，不能两层同上限(#5772 review)。
    expect(replacement).toMatchObject({
      timeoutMs: 360_000,
      extendWhileProgress: { idleMs: 330_000, maxMs: 600_000 },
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
    // 受测的替换请求走真实 AppServerClient + 假传输(#5774 review)：pending 的删除由
    // 真实超时逻辑负责，受控 Promise 会绕过内层超时、测不出两层同上限丢响应。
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
      // 基准 60s 到点时链路仍有往来：接受期限顺延，不收口。
      expect(sendSettled).toBe(false);
      activityAt = Date.now() + 10_000;
      await vi.advanceTimersByTimeAsync(40_000);
      // 往来停满 30s 才按超时收口(实际等了 100s，超过 60s 基准)。
      await expect(sendPromise).rejects.toThrow(/did not acknowledge within 100000ms/);
      expect(fixture.request.mock.calls.filter(
        ([method]) => method === Method.ThreadStart,
      )).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
    // 接受期限收口后，晚到响应仍被真实 pending 收下并到达 onLateResolve：脱线线程
    // 被退订，而不是被同上限的内层超时删掉 pending 丢弃。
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
    // 链路没有往来：外层 60s 基准直接收口，内层靠晚到响应窗口继续存活。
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
      // 失败在 fake timers 推进中发生：先挂处理器，避免 unhandled rejection。
      void sendPromise.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(sendPromise).rejects.toThrow(/did not acknowledge within 60000ms/);
      // 晚到窗口(5min)到点后 AppServerClient 按超时显式删除 pending：
      // 请求被清除，而不是无限挂在 pending 里泄漏。
      await vi.advanceTimersByTimeAsync(310_000);
      await expect(appServer.innerSettled()).resolves.toMatchObject({
        ok: false,
        message: expect.stringMatching(/timed out after 360000ms/),
      });
    } finally {
      vi.useRealTimers();
    }
    // 窗口结束后才到的响应被丢弃，不会再触发 onLateResolve 的退订清理。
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
    // 生命周期请求同样走固定 60s 接受期限(不是本地会话的 10s)，内层再留晚到响应窗口。
    await handle.setExtraDirs?.(['/shared-profile']);
    await handle.send({ type: 'user', content: 'use the hosted profile' });
    const replacementCall = fixture.request.mock.calls
      .filter(([method]) => method === Method.ThreadStart)[1] as unknown as [string, unknown, unknown] | undefined;
    const replacement = replacementCall?.[2] as Record<string, unknown> | undefined;
    expect(replacement).toMatchObject({ timeoutMs: 360_000 });
    expect(replacement).not.toHaveProperty('extendWhileProgress');
    await handle.close();
  });

  // 2026-10-22 远程供应商调查：执行环境首次握手超时后，Codex 之后每一轮都跳过它(模型能回答，却没有 Shell 与
  // 文件工具)，链路恢复也不会自己重连。隧道上已没有执行环境连接时，下一轮开始前按同一个 id 重新登记；
  // 连接还开着时不发任何查询(正常发送不多一次往返)。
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
    // 重新登记排在这一轮 turn/start 之前，turn/start 选的仍是同一个环境 id。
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

  // 测试价值
  // - 生产入口与可观察结果：CodexAgent.startSession + handle.send 解析远端托管会话的显式 /skill；
  //   同名 Skill 在 user（Agent 电脑）与 repo（任务电脑同步到影子目录）同时存在时优先选 repo，且强制刷新
  //   skills/list 缓存避免重连后命中旧影子目录。
  // - Bug／规则依据：同账号远端 Codex 同步全局 Skill 到影子目录后，显式调用须命中任务电脑的副本而非旧缓存或本机同名副本。
  // - 现有覆盖缺口：原有 slash 用例只含不重名的 private / guest，未验证同名 repo 优先与 forceReload=true。
  // - 最小失败输入：会话宿主的 skills/list 先返回 user 同名项再返回 repo 同名项；解析应强制刷新并选 repo。
  // - tier：unit（复用同文件内存 app-server fixture）。
  it('prefers the synced repo-scope Skill over an Agent-host user Skill and reloads skills on hosted turns', async () => {
    const fixture = await startHosted({ guest: false });
    const repoCopy = path.join(fixture.workingDir, '.agents', 'skills', 'shared', 'SKILL.md');
    const hostCopy = path.join(fixture.codexHome, 'skills', 'shared', 'SKILL.md');
    const handle = await fixture.started;
    const request = fixture.request.getMockImplementation()!;
    fixture.request.mockClear();
    fixture.request.mockImplementation(async (method, params) => {
      if (method !== Method.SkillsList) return request(method, params);
      return {
        data: [{
          cwd: fixture.workingDir,
          skills: [
            { name: 'shared', description: 'host user copy', path: hostCopy, scope: 'user', enabled: true },
            { name: 'shared', description: 'task synced copy', path: repoCopy, scope: 'repo', enabled: true },
          ],
          errors: [],
        }],
      };
    });
    await handle.send({ type: 'user', content: '/shared run' });
    expect(threadParams(fixture.request, Method.SkillsList)).toMatchObject({
      cwds: [fixture.workingDir],
      forceReload: true,
    });
    const turn = threadParams(fixture.request, Method.TurnStart);
    const skillInputs = (turn.input as Array<{ type: string; path?: string }>).filter((item) => item.type === 'skill');
    expect(skillInputs.map((item) => item.path)).toEqual([repoCopy]);
    await handle.close();
  });

  // 测试价值
  // - 生产入口与可观察结果：CodexAgent.startSession + handle.send 经隧道 `/codex/resolve-skill` 实时解析显式 `/skill`；
  //   验证实时返回的新 Skill 与 defaultPrompt 生效、控制端权威返回 null 时不回退命中旧 repo 快照、guest 越权路径被
  //   guestSkillAllowed 拒绝，以及旧控制端 404 时无缝回退到 skills/list(forceReload=true)。
  // - Bug／规则依据：运行中项目新增或改名 Skill 时，影子目录快照会过时；显式斜杠必须与控制端实时发现来源一致。
  // - 现有覆盖缺口：上方用例均走默认离线隧道回退路径，未验证 `/codex/resolve-skill` 权威解析与安全边界。
  // - 最小失败输入：真实本地回环 HTTP 端点依次返回 200 live skill、200 null、200 越权路径与 404。
  // - tier：unit（本地 127.0.0.1:0 回环 HTTP）。
  it('resolves explicit slash skills live via controller tunnel, refuses stale repo fallback on null, enforces guest root, and falls back on 404', async () => {
    let responder: (name: string) => { status: number; body: Record<string, unknown> } = () => ({ status: 404, body: {} });
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        if (req.url !== '/codex/resolve-skill' || req.headers.authorization !== 'Bearer tok') {
          res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
          return;
        }
        const parsed = JSON.parse(raw || '{}') as { name?: string };
        const reply = responder(parsed.name ?? '');
        res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const tunnelUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const fixture = await startHosted({ guest: true, guestHome: true, tunnelUrl });
    const handle = await fixture.started;
    const lastTurnInput = () => {
      const calls = fixture.request.mock.calls.filter(([method]) => method === Method.TurnStart);
      return (calls[calls.length - 1]?.[1] as { input?: Array<{ type: string; name?: string; path?: string; text?: string }> })?.input ?? [];
    };
    try {
      // 1. 实时返回运行中新增的项目 Skill 与 defaultPrompt。
      const liveSkillPath = path.join(fixture.workingDir, '.agents', 'skills', 'foo', 'SKILL.md');
      responder = (name) => name === 'project-foo'
        ? { status: 200, body: { skill: { name: 'project-foo', path: liveSkillPath, defaultPrompt: 'LIVE_DEFAULT_PROMPT' } } }
        : { status: 200, body: { skill: null } };
      await handle.send({ type: 'user', content: '/project-foo' });
      expect(lastTurnInput()).toEqual([
        { type: 'skill', name: 'project-foo', path: liveSkillPath },
        { type: 'text', text: 'LIVE_DEFAULT_PROMPT' },
      ]);

      // 2. 控制端权威答复 null（complete: true）：即使旧快照里存在 repo-scope 的 `guest`，也不回退命中旧快照。
      await handle.send({ type: 'user', content: '/guest run' });
      expect(lastTurnInput().some((item) => item.type === 'skill')).toBe(false);

      // 2b. 控制端扫描预算耗尽（complete: false）：不误判为权威“无匹配”，允许回退到已同步快照。
      responder = () => ({ status: 200, body: { skill: null, complete: false } });
      await handle.send({ type: 'user', content: '/guest run' });
      expect(lastTurnInput().filter((item) => item.type === 'skill').map((item) => item.path)).toEqual([fixture.guestSkill]);

      // 2c. 项目扫描未完（complete: false）但控制端返回了下层全局候选：同步目录里存在不同路径的同名项目 Skill 时优先项目，否则采用下层候选。
      const lowerGlobalPath = path.join(fixture.workingDir, '.agents', 'skills', 'another-dir', 'SKILL.md');
      responder = (name) => name === 'guest'
        ? { status: 200, body: { skill: { name: 'guest', path: lowerGlobalPath }, complete: false } }
        : { status: 200, body: { skill: { name: 'only-global', path: lowerGlobalPath }, complete: false } };
      await handle.send({ type: 'user', content: '/guest run' });
      expect(lastTurnInput().filter((item) => item.type === 'skill').map((item) => item.path)).toEqual([fixture.guestSkill]);
      await handle.send({ type: 'user', content: '/only-global run' });
      expect(lastTurnInput().filter((item) => item.type === 'skill').map((item) => item.path)).toEqual([lowerGlobalPath]);

      // 3. 恶意受邀者返回会话目录外的宿主机路径：guestSkillAllowed 拒绝。
      responder = () => ({ status: 200, body: { skill: { name: 'private', path: fixture.hostSkill } } });
      await handle.send({ type: 'user', content: '/private run' });
      expect(lastTurnInput().some((item) => item.type === 'skill')).toBe(false);

      // 4. 旧控制端返回 404：无缝回退到影子目录 skills/list 命中允许的 guest Skill。
      responder = () => ({ status: 404, body: { error: 'unknown path' } });
      await handle.send({ type: 'user', content: '/guest run' });
      expect(lastTurnInput().filter((item) => item.type === 'skill').map((item) => item.path)).toEqual([fixture.guestSkill]);
    } finally {
      await handle.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
