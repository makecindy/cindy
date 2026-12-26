import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GhostRosterOptions } from 'cindy-tools';
import type { InstalledGhost } from '../../../shared/ghost.js';

const testState = vi.hoisted(() => ({
  userDataDir: '',
  ghosts: [] as InstalledGhost[],
  rosterOptions: undefined as GhostRosterOptions | undefined,
  queryMock: vi.fn(),
  logger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child() {
      return testState.logger;
    },
  },
}));

testState.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-roster-dedup-e2e-'));

vi.mock('electron', () => ({
  app: { getPath: () => testState.userDataDir },
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => testState.queryMock(...args),
  createSdkMcpServer: vi.fn(() => ({ type: 'sdk', name: 'mock', instance: {} })),
  tool: vi.fn((name: string) => ({ name })),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => testState.logger,
}));
vi.mock('../../cindy-brain/index.js', () => ({
  connectGhostGithubAccount: vi.fn(),
  getGhostManager: () => ({
    list: () => testState.ghosts,
    findInstalledInstance: () => undefined,
    readApprovedInstallReceipt: () => null,
    managedRootDirs: () => [],
    isInstallationScanComplete: () => true,
  }),
  listInstalledGhostsAsync: async () => testState.ghosts,
  ghostForgeForbiddenRootDirs: () => [],
  listAvailableGhostsForAuthorization: () => testState.ghosts,
  findAvailableGhostForAuthorization: () => null,
  captureGhostMutationOwnerForMcp: vi.fn(),
  acquireGhostMutationLeaseForMcp: vi.fn(),
  installOrUpdateLocalGhostPackageFromForge: vi.fn(),
  prepareAgentPluginUninstall: vi.fn(),
  executeAgentPluginOperation: vi.fn(),
  observeLoadedPluginVersion: vi.fn(),
  getGhostPipeDispatcher: () => ({ callGhostTool: vi.fn(async () => ({ ok: true, result: 'ok' })) }),
  getGhostCardService: () => ({ registerCall: vi.fn(), finalizeCall: vi.fn(), isTurnEnd: () => false }),
  getGhostSetupAssessment: () => ({ state: 'ready', revision: 0, groups: [] }),
  isGhostAvailableForActiveSession: () => true,
  getGhostHandoffStore: () => null,
  getRemoteGhostCallTracker: () => ({ track: () => () => {}, hasActiveCalls: () => false }),
  onLocalPluginCatalogChange: () => () => {},
  searchGhostRuntimeMemories: vi.fn(async () => []),
  getActiveOwnerPluginSkillProjection: vi.fn(() => []),
  getGhostFsSlot: vi.fn(),
  getGhostStorageService: vi.fn(),
  findGhostForInstanceId: vi.fn(() => null),
  getPendingGhostCallSessionIds: vi.fn(() => []),
  ghostEventSourceCandidates: vi.fn(() => []),
  getGhostNodeRuntimeBroker: vi.fn(),
  getGhostRuntimeStates: vi.fn(() => []),
  loadGhostFirstPartyFactsForGhost: vi.fn(() => null),
}));
vi.mock('@cindy/mcps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/mcps')>();
  return {
    resolveLiziMcpSessionContext: actual.resolveLiziMcpSessionContext,
    getLiziMcpSessionContext: actual.getLiziMcpSessionContext,
    authorizedSessionPathStillBound: actual.authorizedSessionPathStillBound,
    createSendToSessionCreateDeduplicator: actual.createSendToSessionCreateDeduplicator,
    createSendToSessionCreateBreaker: actual.createSendToSessionCreateBreaker,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS: actual.DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS,
    setSessionPathAuthorizer: vi.fn(),
    createLiziMcpProviders: vi.fn(() => []),
  };
});
vi.mock('../../plugin-usage/current.js', () => ({
  readPluginRosterOptions: () => testState.rosterOptions,
}));
vi.mock('../../plugin-market/service.js', () => ({
  getPluginMarketService: () => undefined,
}));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    ownerScopedUserDataPath: (...parts: string[]) => path.join(testState.userDataDir, ...parts),
    getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'member-1', generation: 7 }),
    activeOwnerScopeKey: () => 'cloud:member-1:7',
    getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'member-1', ownerGeneration: 7 }),
    isAppSessionBoundaryPending: () => false,
  };
});
vi.mock('../../maker-ipc/register.js', () => ({
  tryGetOrcaCollabService: () => null,
  captureSessionAgentRequest: async (_id: string, message: string) => ({ message, autoReviewUserText: { kind: 'agent-request' } }),
  readLocalTaskQueuePaused: () => undefined,
  isSessionInTurn: () => false,
  countInTurnSessions: () => 0,
  getTaskActionInputState: () => ({ key: 'owner-input', ownerInput: true, boundary: 'runtime-1' }),
  getTaskActionSession: () => undefined,
  isActiveInputAccountScoped: () => true,
  confirmTaskAction: vi.fn(async () => true),
  captureTaskActionPermissionRequest: vi.fn(async () => null),
}));
vi.mock('../../maker-host/index.js', () => ({
  getPluginRegistry: () => ({ isEnabled: () => true }),
}));
vi.mock('../../scheduler-host/index.desktop.js', () => ({ getScheduler: () => null }));
vi.mock('../historyAttachment.desktop.js', () => ({ readDesktopHistoryAttachment: vi.fn() }));
vi.mock('../../maker-ipc/fork.js', () => ({ forkTaskAtMessage: vi.fn() }));
vi.mock('../../maker-ipc/rewind.js', () => ({ commitTaskRewind: vi.fn() }));
vi.mock('../../im/index.js', () => ({
  feishuIm: { getOwnerOpenId: () => '', sendMarkdownText: vi.fn(), sendFile: vi.fn() },
  wechatIm: { sendText: vi.fn() },
  getWechatSettingsApi: () => null,
}));
vi.mock('../../im/shared/botImConnectionRuntime', () => ({
  SECRET_KEYS_BY_CHANNEL: {},
  buildBotImConnectionListPayload: () => ({ connections: [] }),
  removeBotImConnection: vi.fn(),
  listBotImConnectionGroups: vi.fn(),
  setBotImConnectionGroupMode: vi.fn(),
  listBotImDiscordChannels: vi.fn(),
  setBotImDiscordChannelAccess: vi.fn(),
  listBotImConnectionLanesForSettings: vi.fn(),
  resetBotImConnectionLaneForSettings: vi.fn(),
  findBotImConnectionByIdentity: vi.fn(),
  assertBotImConnectionAddable: vi.fn(),
  addBotImConnection: vi.fn(),
  getBotIMessageDirectTarget: () => null,
  getBotFeishuTransport: () => null,
}));
vi.mock('../cindyProxyMedia.js', () => ({ getCindyProxyMediaService: () => ({ mcp: {} }) }));
vi.mock('../../maker-host/session-search.js', () => ({ searchSessionsFn: vi.fn() }));
vi.mock('../../maker-host/lsp-mode-store.js', () => ({ readLspModeSettings: () => ({ enabled: true }) }));
vi.mock('../../skillhub/activationPreferences.js', () => ({ isCindyLearnSkillEnabled: () => false }));
vi.mock('../../learn-host/index.js', () => ({ getLearnController: () => null }));
vi.mock('../../learn-host/invocationGrant.js', () => ({ consumeLearnInvocationGrant: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../localDb/chatHistoryReader.js', () => ({
  listWorkdirsForHistory: vi.fn(),
  listSessionsForHistory: vi.fn(),
  getMessagesForHistory: vi.fn(),
}));
vi.mock('../../localDb/chatHistorySearch.js', () => ({ searchChatHistoryHybrid: vi.fn() }));
vi.mock('../../remote-ssh/index.js', () => ({
  setRemoteFileBrowserEndpointInvalidator: vi.fn(),
  redactSshSensitiveText: (_config: unknown, text: string) => text,
  getRemoteSshPoolHydrated: vi.fn(),
  remoteSshConfigProblem: () => null,
  isRemoteHostKeyKnown: vi.fn(async () => false),
  ensureRemoteHostReady: vi.fn(async () => undefined),
}));
vi.mock('../computer.desktop.js', () => ({ getComputerMcpDeps: vi.fn(() => ({})) }));
vi.mock('../android.js', () => ({ getAndroidMcpDeps: vi.fn(() => ({})) }));

import { ClaudeCodeAgent, type AgentDeps, type McpProvider } from '@cindy/maker-core';
import { appendPluginMarketDiscoveryPolicy, getGhostRosterSnapshot } from '../ghost.desktop.js';
import { createDesktopMcpProviders } from '../mcp-providers.js';

function makeInstalledGhost(
  id: string,
  options: {
    name?: string;
    whenToUse?: string;
    namespace?: string | null;
    publicMarket?: boolean;
  } = {},
): InstalledGhost {
  return {
    manifest: {
      id,
      name: options.name ?? id,
      kind: 'chip',
      version: '1.0.0',
      description: options.whenToUse ?? `Description for ${id}`,
      whenToUse: options.whenToUse ?? `Recall for ${id}`,
      command: id,
      tools: [{ name: 'run', description: `Run ${id}` }],
    },
    dir: path.join(testState.userDataDir, 'ghosts', id),
    enabled: true,
    builtin: false,
    namespace: options.namespace ?? null,
    namespaceState: 'confirmed',
    ...(options.publicMarket ? { publishingSource: { kind: 'public-market' as const, pluginId: id } } : {}),
  } as unknown as InstalledGhost;
}

function createFakeSdkQuery(
  setMcpServers = vi.fn(async (_servers?: Record<string, unknown>) => ({ added: [] as string[], removed: [] as string[], errors: {} as Record<string, string> })),
) {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  const iterable = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'cc-e2e-sess', mcp_servers: [] };
      await closed;
    },
    close: vi.fn(() => release()),
    interrupt: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setMaxThinkingTokens: vi.fn(async () => {}),
    setMcpServers,
    mcpServerStatus: vi.fn(async () => []),
    supportedCommands: vi.fn(async () => []),
    supportedModels: vi.fn(async () => []),
    accountInfo: vi.fn(async () => ({})),
  };
  return { iterable, setMcpServers };
}

async function inspectCindyServer(server: McpServer) {
  const client = new Client({ name: 'dedup-e2e-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const listed = await client.listTools();
    const ghostListTool = listed.tools.find((tool) => tool.name === 'ghost_list');
    const callResult = await client.callTool({ name: 'ghost_list', arguments: {} });
    const textBlock = (callResult.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}';
    const parsedCall = JSON.parse(textBlock) as { ghosts?: Array<{ id: string }> };
    return {
      toolsListBytes: Buffer.byteLength(JSON.stringify(listed.tools), 'utf8'),
      ghostListDescription: ghostListTool?.description ?? '',
      liveGhostIds: (parsedCall.ghosts ?? []).map((item) => item.id),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

function getRealDesktopCindyProvider(): McpProvider {
  const providers = createDesktopMcpProviders({
    getMaker: () => null,
    getMainWindow: () => null,
    getAppVersion: () => '1.0.0-test',
    botCapabilities: {
      list: vi.fn(async () => ({ ok: true as const, capabilities: [] })),
      select: vi.fn(async () => ({ ok: true as const, joined: true, effective: 'next-turn' as const })),
      forSettings: vi.fn(),
      validateAdditions: vi.fn(),
    },
    getMakerMemoryManager: () => ({}) as never,
    lspPool: {} as never,
    pluginRegistry: { isEnabled: () => true } as never,
    invokeRemote: vi.fn() as never,
  } as unknown as Parameters<typeof createDesktopMcpProviders>[0]);
  const cindy = providers.find((provider) => provider.name === 'cindy');
  if (!cindy) throw new Error('Desktop cindy MCP provider not found');
  return cindy as unknown as McpProvider;
}

describe('ClaudeCodeAgent → Desktop cindy provider → getCindyGhostsMcpDeps → tools/list E2E', () => {
  const workdir = path.join(testState.userDataDir, 'workspace');

  beforeEach(() => {
    fs.mkdirSync(workdir, { recursive: true });
    testState.queryMock.mockReset();
    testState.rosterOptions = undefined;
    testState.ghosts = [
      makeInstalledGhost('art', { name: 'Art', whenToUse: '画图与海报生成', publicMarket: true }),
      makeInstalledGhost('local-dev', { name: 'LocalDev', whenToUse: '本地开发插件', namespace: 'local' }),
      makeInstalledGhost('corp-crm', { name: 'CorpCRM', whenToUse: '企业客户查询', namespace: 'acme' }),
    ];
  });

  afterAll(() => {
    fs.rmSync(testState.userDataDir, { recursive: true, force: true });
  });

  function buildAgent(
    cindyProvider: McpProvider,
    getGhostRosterPrompt: AgentDeps['getGhostRosterPrompt'],
  ) {
    return new ClaudeCodeAgent({
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'sk-ant-e2e-test', CLAUDE_CONFIG_DIR: path.join(testState.userDataDir, 'cc') }),
      },
      runtimeConfig: {},
      binaryPath: process.execPath,
      logger: testState.logger,
      mcpProviders: [cindyProvider],
      getGhostRosterPrompt,
    });
  }

  it('deduplicates ghost_list through real Desktop cindy provider when system prompt matches and keeps live discovery', async () => {
    const positiveReadBrief = vi.fn(() => 'unused-brief');
    testState.rosterOptions = {
      now: 2_000,
      ranking: new Map([['corp-crm', { score: 10, lastUsedAt: 1_500 }]]),
      readBrief: positiveReadBrief,
    };
    const fake = createFakeSdkQuery();
    testState.queryMock.mockReturnValue(fake.iterable);
    const cindyProvider = getRealDesktopCindyProvider();
    const agent = buildAgent(cindyProvider, (ctx) => {
      const snapshot = getGhostRosterSnapshot(ctx);
      return ctx.workingDir?.trim() ? appendPluginMarketDiscoveryPolicy(snapshot.prompt) : snapshot.prompt;
    });

    const handle = await agent.startSession({
      sessionId: 'e2e-positive',
      model: 'claude-sonnet-4-6',
      workingDir: workdir,
      permissionMode: 'default',
    });
    try {
      const callOptions = testState.queryMock.mock.calls[0]?.[0]?.options as {
        systemPrompt?: { append?: string };
        mcpServers?: Record<string, { type?: string; instance?: McpServer }>;
      };
      expect(callOptions.systemPrompt?.append).toContain('<ghost-roster>');
      expect(callOptions.systemPrompt?.append).toContain('Art (');
      const server = callOptions.mcpServers?.cindy?.instance;
      expect(server).toBeDefined();

      testState.ghosts = [
        ...testState.ghosts,
        makeInstalledGhost('fresh', { name: 'Fresh', whenToUse: '运行期新装插件' }),
      ];
      const inspected = await inspectCindyServer(server!);
      expect(inspected.ghostListDescription).not.toContain('<ghost-roster>');
      expect(inspected.ghostListDescription).not.toContain('"id":"art"');
      expect(inspected.ghostListDescription).toContain('直接用 ghost_info 精准查询');
      expect(inspected.ghostListDescription).toContain('不要为省事改用本机命令行或其他直连方式另起一套');
      expect(inspected.liveGhostIds).toEqual(['art', 'local-dev', 'corp-crm', 'fresh']);
      expect(positiveReadBrief).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it('preserves ghost_list roster on negative controls: A vs A+B via syncMcpServers, namespace/recall drift, empty tags, and exceptions', async () => {
    const cindyProvider = getRealDesktopCindyProvider();

    {
      const fake = createFakeSdkQuery(vi.fn(async (_servers?: Record<string, unknown>) => ({ added: ['cindy'], removed: [], errors: {} })));
      testState.queryMock.mockReturnValue(fake.iterable);
      testState.ghosts = [makeInstalledGhost('art', { name: 'Art', whenToUse: '画图', publicMarket: true })];
      let mounted = false;
      const gatedProvider: McpProvider = {
        ...cindyProvider,
        isEnabled: () => mounted,
      };
      const agent = buildAgent(gatedProvider, (ctx) => appendPluginMarketDiscoveryPolicy(getGhostRosterSnapshot(ctx).prompt));
      const handle = await agent.startSession({
        sessionId: 'e2e-drift-ab',
        model: 'claude-sonnet-4-6',
        workingDir: workdir,
        permissionMode: 'default',
      });
      try {
        testState.ghosts = [
          makeInstalledGhost('art', { name: 'Art', whenToUse: '画图', publicMarket: true }),
          makeInstalledGhost('calendar', { name: 'Calendar', whenToUse: '查询日程', publicMarket: true }),
        ];
        mounted = true;
        await handle.syncMcpServers!();
        const syncedServers = fake.setMcpServers.mock.calls[0]?.[0] as Record<string, { instance?: McpServer }> | undefined;
        expect(syncedServers?.cindy?.instance).toBeDefined();
        const inspected = await inspectCindyServer(syncedServers!.cindy!.instance!);
        expect(inspected.ghostListDescription).toContain('<ghost-roster>');
        expect(inspected.ghostListDescription).toContain('"id":"calendar"');
      } finally {
        await handle.close();
      }
    }

    const runMismatch = async (
      sessionId: string,
      getGhostRosterPrompt: AgentDeps['getGhostRosterPrompt'],
      mutateBeforeBuild?: () => void,
    ) => {
      const fake = createFakeSdkQuery();
      testState.queryMock.mockReturnValue(fake.iterable);
      const wrappedProvider: McpProvider = {
        ...cindyProvider,
        toClaudeSdkConfig: (ctx) => {
          mutateBeforeBuild?.();
          return cindyProvider.toClaudeSdkConfig!(ctx);
        },
      };
      const agent = buildAgent(wrappedProvider, getGhostRosterPrompt);
      const handle = await agent.startSession({
        sessionId,
        model: 'claude-sonnet-4-6',
        workingDir: workdir,
        permissionMode: 'default',
      });
      try {
        const callOptions = testState.queryMock.mock.calls.at(-1)?.[0]?.options as {
          mcpServers?: Record<string, { instance?: McpServer }>;
        };
        return await inspectCindyServer(callOptions.mcpServers!.cindy!.instance!);
      } finally {
        await handle.close();
      }
    };

    const nsDrift = await runMismatch(
      'e2e-ns-drift',
      (ctx) => appendPluginMarketDiscoveryPolicy(getGhostRosterSnapshot(ctx).prompt),
      () => {
        testState.ghosts = [
          makeInstalledGhost('art', { name: 'Art', whenToUse: '画图与海报生成', namespace: 'acme' }),
          makeInstalledGhost('local-dev', { name: 'LocalDev', whenToUse: '本地开发插件', namespace: 'local' }),
          makeInstalledGhost('corp-crm', { name: 'CorpCRM', whenToUse: '企业客户查询', namespace: 'acme' }),
        ];
      },
    );
    expect(nsDrift.ghostListDescription).toContain('<ghost-roster>');

    testState.ghosts = [
      makeInstalledGhost('art', { name: 'Art', whenToUse: '画图与海报生成', publicMarket: true }),
    ];
    const recallDrift = await runMismatch(
      'e2e-recall-drift',
      (ctx) => appendPluginMarketDiscoveryPolicy(getGhostRosterSnapshot(ctx).prompt),
      () => {
        testState.ghosts = [
          makeInstalledGhost('art', { name: 'Art', whenToUse: '已更新的视频剪辑召回', publicMarket: true }),
        ];
      },
    );
    expect(recallDrift.ghostListDescription).toContain('<ghost-roster>');
    expect(recallDrift.ghostListDescription).toContain('已更新的视频剪辑召回');

    const emptyTags = await runMismatch('e2e-empty-tags', () => '<ghost-roster></ghost-roster>');
    expect(emptyTags.ghostListDescription).toContain('<ghost-roster>');
    expect(emptyTags.ghostListDescription).toContain('"id":"art"');

    const throwing = await runMismatch('e2e-throwing', () => {
      throw new Error('snapshot failure');
    });
    expect(throwing.ghostListDescription).toContain('<ghost-roster>');
    expect(throwing.ghostListDescription).toContain('"id":"art"');

    const makeOrgGhosts = (count: number, recallBody: string) =>
      Array.from({ length: count }, (_, idx) => {
        const num = String(idx + 1).padStart(2, '0');
        return makeInstalledGhost(`org-${num}`, {
          name: `Plugin ${num}`,
          whenToUse: `场景 ${num}：${recallBody}`,
          namespace: 'acme-enterprise-corp',
        });
      });

    testState.ghosts = makeOrgGhosts(50, '用于企业业务场景的完整插件召回说明：处理工单、同步客户档案、查询审批状态并回写审计日志，避免使用裸命令行绕行。');
    const omittedE2e = await runMismatch(
      'e2e-budget-omitted',
      (ctx) => appendPluginMarketDiscoveryPolicy(getGhostRosterSnapshot(ctx).prompt),
    );
    expect(omittedE2e.ghostListDescription).toContain('<ghost-roster>');
    expect(omittedE2e.ghostListDescription).toContain('"id":"org-50"');

    const readBriefCalls = new Map<string, number>();
    const readBrief = vi.fn((item: { id: string }) => {
      readBriefCalls.set(item.id, (readBriefCalls.get(item.id) ?? 0) + 1);
      return `简介 ${item.id}`;
    });
    testState.rosterOptions = { now: 1_000, ranking: new Map(), readBrief };
    testState.ghosts = makeOrgGhosts(22, '处理企业业务流程与数据同步任务。'.repeat(20));
    const degradedSystemPrompt = appendPluginMarketDiscoveryPolicy(getGhostRosterSnapshot({ workingDir: workdir }).prompt);
    readBriefCalls.clear();
    readBrief.mockClear();
    const degradedE2e = await runMismatch(
      'e2e-budget-degraded',
      () => degradedSystemPrompt,
    );
    expect(degradedE2e.ghostListDescription).toContain('<ghost-roster>');
    expect(degradedE2e.ghostListDescription).toContain('"command":"org-15"');
    expect(Math.max(...readBriefCalls.values())).toBe(1);
  });
});
