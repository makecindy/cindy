import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startCodexHttpBridge, withMcpRouteIdentity, type CodexHttpBridge } from '../codexHttpBridge.desktop.js';
import { notePersistedJobResult } from '../../maker-host/backgroundCommandReceipts.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { InvokeResultPayload } from '@cindy/device-link';
import type { SessionSendResult } from '@cindy/maker-core';
import { WechatIlinkError } from '@cindy/wechat-ilink';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  userDataDir: 'collab-send-outcome-test-user-data',
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  },
  collabService: null as null | {
    [key: string]: ReturnType<typeof vi.fn>;
  },
  movedTaskRejection: vi.fn<typeof import('../../task-migration/moveFence.js').movedTaskRejection>(() => null),
  learnEnabled: true,
  learnController: {} as object | null,
  consumeLearnInvocationGrant: vi.fn(async (
    _request: unknown,
    _sessionInstanceId: string | undefined,
  ) => ({ ok: true as const })),
  capturedProvidersConfig: null as null | Record<string, unknown>,
  capturedBreakerConfig: null as null | { limits?: { maxDelegationDepth?: number | (() => number) } },
  afterSelectCompanion: null as null | (() => void),
  invitationSession: null as null | { instanceId: string; workDir?: string; onStatusChange?: () => () => void; stablePermissionModeState: { mode: string; generation: number } },
  invitationInput: null as null | { key: string; boundary: string; ownerInput?: boolean; accountScoped?: boolean; permission: { isCurrent(): boolean; planModeEnabled: boolean; permissionMode: string } },
  invitationOwner: true,
  directSend: vi.fn(async () => ({ messageId: 'bridge-guid' })),
  personalFeishu: {
    getOwnerOpenId: () => 'ou_personal',
    sendMarkdownText: vi.fn(async () => ({ messageId: 'om_personal_text' })),
    sendFile: vi.fn(async () => ({ ok: true, messageId: 'om_personal_file' })),
  },
  companionFeishu: {
    getOwnerOpenId: () => 'ou_companion',
    sendMarkdownText: vi.fn(async () => ({ messageId: 'om_companion_text' })),
    sendFile: vi.fn(async () => ({ ok: true, messageId: 'om_companion_file' })),
  },
  wechat: { sendText: vi.fn() },
  remoteSsh: {
    getRemoteSshPoolHydrated: vi.fn(),
    remoteSshConfigProblem: vi.fn(() => null as string | null),
    isRemoteHostKeyKnown: vi.fn(async (_hostname: string, _port: number, _hostKeyAlias?: string) => false),
    ensureRemoteHostReady: vi.fn(async (_id: string, _options?: unknown) => undefined),
  },
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => mockState.userDataDir,
    getAppPath: () => fileURLToPath(new URL('../../../../', import.meta.url)),
  },
}));

vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));
vi.mock('original-fs', async () => ({ ...(await import('node:fs')) }));

vi.mock('../../logger.js', () => ({
  createLogger: () => mockState.logger,
}));

vi.mock('../../maker-ipc/register.js', () => ({
  tryGetOrcaCollabService: () => mockState.collabService,
  captureRemotePluginTaskOpener: () => null,
  captureSessionAgentRequest: async (_sessionId: string, message: string) => ({ message, autoReviewUserText: { kind: 'agent-request' } }),
  readLocalTaskQueuePaused: () => undefined,
  isSessionInTurn: () => false,
  ensureGoalInputReady: async () => true,
  isGoalInputBlocked: () => false,
  isSessionTurnPendingCompletion: () => false,
  onSessionDispatchIdle: () => () => {},
  countInTurnSessions: () => 0,
  getTaskActionInputState: () => mockState.invitationInput ?? ({ key: 'owner-input', ownerInput: mockState.invitationOwner, boundary: 'runtime-1' }),
  getTaskActionSession: () => mockState.invitationSession ?? undefined,
  isActiveInputAccountScoped: () => mockState.invitationOwner,
  confirmTaskAction: vi.fn(async () => true),
  captureTaskActionPermissionRequest: vi.fn(async () => null),
  awaitSchedulerQueueSnapshotPersistence: vi.fn(async () => {}),
  enqueueSchedulerPrompt: vi.fn(async () => ({ clientId: 'background-report' })),
}));

vi.mock('../../task-migration/moveFence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../task-migration/moveFence.js')>()),
  movedTaskRejection: mockState.movedTaskRejection,
}));

vi.mock('@cindy/mcps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/mcps')>();
  return {
    getLiziMcpSessionContext: actual.getLiziMcpSessionContext,
    runWithLiziMcpSessionContext: actual.runWithLiziMcpSessionContext,
    resolveLiziMcpSessionContext: actual.resolveLiziMcpSessionContext,
    createSendToSessionCreateDeduplicator: actual.createSendToSessionCreateDeduplicator,
    createSendToSessionCreateBreaker: vi.fn((options: Record<string, unknown>) => {
      mockState.capturedBreakerConfig = options as { limits?: { maxDelegationDepth?: number | (() => number) } };
      return actual.createSendToSessionCreateBreaker(options as never);
    }),
    setSessionPathAuthorizer: vi.fn(),
    createLiziMcpProviders: vi.fn((config: Record<string, unknown>) => {
      mockState.capturedProvidersConfig = config;
      return ['cindy_orca', 'cindy_computer', 'cindy_android'].map((name) => (
        {
          name,
          isEnabled: () => true,
          toClaudeSdkConfig: () => null,
        }
      ));
    }),
  };
});

vi.mock('../computer.desktop.js', () => ({ getComputerMcpDeps: vi.fn(() => ({})) }));
vi.mock('../android.js', () => ({ getAndroidMcpDeps: vi.fn(() => ({})) }));

vi.mock('../../maker-host/index.js', () => ({
  getPluginRegistry: () => ({
    isEnabled: () => true,
  }),
}));

vi.mock('../../scheduler-host/index.desktop.js', () => ({
  getScheduler: () => null,
}));
vi.mock('../historyAttachment.desktop.js', () => ({ readDesktopHistoryAttachment: vi.fn() }));
vi.mock('../../maker-ipc/fork.js', () => ({ forkTaskAtMessage: vi.fn() }));
vi.mock('../../maker-ipc/rewind.js', () => ({ commitTaskRewind: vi.fn() }));

vi.mock('../../im/index.js', () => ({
  feishuIm: mockState.personalFeishu,
  wechatIm: mockState.wechat,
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
  getBotIMessageDirectTarget: (botId: string, route: string) => botId === 'brief-bot' && route === 'dm-route'
    ? { im: { sendDirectDelivery: mockState.directSend }, connection: '123456abcdef', origin: 'http://127.0.0.1:1', chat: 'recipient' } : null,
  getBotFeishuTransport: (botId: string) => {
    if (mockState.afterSelectCompanion) queueMicrotask(mockState.afterSelectCompanion);
    return botId === 'bot-feishu' ? mockState.companionFeishu : null;
  },
}));

vi.mock('../cindyProxyMedia.js', () => ({
  getCindyProxyMediaService: () => ({ mcp: {} }),
}));

vi.mock('../../maker-host/session-search.js', () => ({
  searchSessionsFn: vi.fn(),
}));

vi.mock('../../maker-host/lsp-mode-store.js', () => ({
  readLspModeSettings: () => ({ enabled: true }),
}));

vi.mock('../../skillhub/activationPreferences.js', () => ({
  isCindyLearnSkillEnabled: () => mockState.learnEnabled,
}));

vi.mock('../../learn-host/index.js', () => ({
  getLearnController: () => mockState.learnController,
}));

vi.mock('../../learn-host/invocationGrant.js', () => ({
  consumeLearnInvocationGrant: (request: unknown, sessionInstanceId: string | undefined) =>
    mockState.consumeLearnInvocationGrant(request, sessionInstanceId),
}));

vi.mock('../../localDb/chatHistoryReader.js', () => ({
  listWorkdirsForHistory: vi.fn(),
  listSessionsForHistory: vi.fn(),
  getMessagesForHistory: vi.fn(),
}));

vi.mock('../../localDb/chatHistorySearch.js', () => ({
  searchChatHistoryHybrid: vi.fn(),
}));

vi.mock('../../remote-ssh/index.js', () => ({
  setRemoteFileBrowserEndpointInvalidator: vi.fn(),
  redactSshSensitiveText: (_config: unknown, text: string) => text,
  getRemoteSshPoolHydrated: () => mockState.remoteSsh.getRemoteSshPoolHydrated(),
  remoteSshConfigProblem: () => mockState.remoteSsh.remoteSshConfigProblem(),
  isRemoteHostKeyKnown: (hostname: string, port: number, hostKeyAlias?: string) =>
    mockState.remoteSsh.isRemoteHostKeyKnown(hostname, port, hostKeyAlias),
  ensureRemoteHostReady: (id: string, options?: unknown) =>
    mockState.remoteSsh.ensureRemoteHostReady(id, options),
}));

import {
  logCollabDispatchFailure,
  resolveCollabDispatchResult,
} from '../../maker-ipc/collabSendOutcome.js';
import { admitTaskAction, TaskActionAuthorizationError, type TaskActionScope } from '../../maker-ipc/taskActionAuthorization.js';
import { markSharedGuestSteer } from '../../maker-host/sharedGuestTurnRegistry.js';
import * as deviceSettings from '../../device-link/settings-store.desktop.js';
import { withToolCallAuthority } from '../../../../../../packages/lizi-mcps/src/tool-call-authority.js';
import { getDeviceId } from '../../authManager.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { createDesktopMcpProviders, resetBackgroundCommandService } from '../mcp-providers.js';
import type { RemoteSessionHandoffResult } from '../sessionHandoffRemote.js';
import * as sessionMeta from '../../localDb/ipc/sessions.js';
import * as companionCloud from '../../companion-cloud/runtime.js';
import { beginChannelToolScope } from '../../im/shared/channelToolScope.js';
import * as historyCallbacks from '../historyToolCallbacks.js';
import { createDbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { FeishuBotMcpHostDeps, WechatBotMcpHostDeps, XdtHelperMcpDeps } from '@cindy/mcps';
import { beginAppSessionBoundary, commitVolatileAppSession, ownerScopedUserDataPath } from '../../appSessionState.js';
import * as userDataPath from '../../userDataPath.js';
import { createPluginRegistry, resetPluginRegistry } from '../../maker-host/plugins/index.js';
import { getComputerMcpDeps } from '../computer.desktop.js';
import { getAndroidMcpDeps } from '../android.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
} from '../codexBuiltinToolPolicy.js';

const botCapabilities = {
  list: vi.fn(async () => ({ ok: true as const, capabilities: [] })),
  select: vi.fn(async () => ({ ok: true as const, joined: true, effective: 'next-turn' as const })),
};

it.each(['darwin', 'win32', 'linux'])('advertises input handoff only from a capable tool host (%s)', async platform => {
  const { createXdtHelperMcpServer } = await vi.importActual<typeof import('@cindy/mcps')>('@cindy/mcps');
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const client = new Client({ name: 'handoff-list', version: '1' });
  try {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: platform });
    createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never, invokeRemote: vi.fn() });
    const deps = mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps;
    const server = createXdtHelperMcpServer({ inputHandoff: deps.inputHandoff }, { agentKind: 'pi', sessionId: 'task', workingDir: '/work' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    expect((await client.listTools()).tools.some(tool => tool.name === 'request_input_handoff')).toBe(platform === 'darwin');
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
    await client.close();
  }
});

it.each(['claude-code', 'codex', 'pi'] as const)('runs background commands only from the current local task through Desktop providers for %s', async (agentKind) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-background-provider-'));
  const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
  const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
  const { createLiziMcpProviders, getLiziMcpSessionContext } = await vi.importActual<typeof import('@cindy/mcps')>('@cindy/mcps');
  let bridge: CodexHttpBridge | undefined;
  const client = new Client({ name: 'background-provider', version: '1' });
  let server: McpServer | undefined;
  try {
    commitVolatileAppSession('local');
    setCurrentDbClient(db, 'local');
    let current = false;
    mockState.invitationSession = {
      instanceId: 'instance', workDir: root, onStatusChange: () => () => {},
      stablePermissionModeState: { mode: 'auto', generation: 1 },
    };
    createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never, invokeRemote: vi.fn(),
      isCurrentLocalSessionInstance: (id, instance) => current && id === 'task' && instance === 'instance',
    });
    const deps = mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps;
    const [provider] = createLiziMcpProviders({ enabled: ['cindy_helper'], xdtHelper: { terminal: deps.terminal } });
    const context = { agentKind, workingDir: root, sessionId: 'task', sessionInstanceId: 'instance' };
    const meta = agentKind === 'codex' ? { _meta: { threadId: 'thread' } } : {};
    if (agentKind === 'claude-code') {
      server = (provider.toClaudeSdkConfig(context) as { instance: McpServer }).instance;
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
    } else {
      bridge = await startCodexHttpBridge({
        serverFactories: { cindy_helper: () => (provider.toClaudeSdkConfig({
          agentKind, workingDir: '', getSessionContext: getLiziMcpSessionContext,
        }) as { instance: McpServer }).instance },
        logger: { ...mockState.logger, child() { return this; } },
      });
      if (agentKind === 'codex') bridge.registerThreadContext('thread', context);
      else {
        bridge.registerSessionCtx('task', context);
        bridge.registerSessionToken('task', 'test-session-token');
      }
      const url = withMcpRouteIdentity(bridge.url('cindy_helper'), {
        sessionInstanceId: 'instance', ...(agentKind === 'pi' ? { sessionId: 'task' } : {}),
      });
      await client.connect(new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: 'Bearer ' + (agentKind === 'pi' ? 'test-session-token' : bridge.token) } },
      }));
    }
    const listing = await client.listTools();
    expect(listing.tools.find(tool => tool.name === 'list_tools')?.description).toContain('后台命令');
    const result = await client.callTool({ name: 'list_tools', arguments: { query: '后台作业' }, ...meta });
    expect(JSON.parse((result.content as { text: string }[])[0].text).items)
      .toContainEqual(expect.objectContaining({ key: 'native.terminal_start' }));
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name: 'call_tool', arguments: { name, args }, ...meta });
      return JSON.parse((response.content as { text: string }[])[0].text);
    };
    const start = (script: string) => invoke('terminal_start', {
      mode: 'job', program: { command: process.execPath, args: ['-e', script] },
    });
    expect(await start('console.log("blocked")')).toMatchObject({ errorCode: 'STALE_CALLER' });
    current = true;
    await expect(deps.terminal!.call({ ...context, sessionInstanceId: undefined }, 'terminal_start', {
      mode: 'job', program: { command: process.execPath, args: ['-v'] },
    })).rejects.toThrow('STALE_CALLER');
    const { enqueueSchedulerPrompt } = await import('../../maker-ipc/register.js');
    vi.mocked(enqueueSchedulerPrompt).mockClear();
    const fast = await start('console.log("background-provider-ok"); process.exit(7)');
    expect(fast).toMatchObject({ ok: false, errorCode: 'COMMAND_FAILED', data: { job: {
      status: 'exited', exit: { code: 7 }, tail: expect.stringContaining('background-provider-ok'),
    } } });
    expect(enqueueSchedulerPrompt).not.toHaveBeenCalled();
    const id = fast.data.job.id;
    expect(fast.data.job.deliveryId).toBe('bgcmd:' + id);
    const receipt = fast.data.job.logPath + '.meta.json';
    expect(fs.existsSync(receipt)).toBe(true);
    notePersistedJobResult({ role: 'tool_result', sessionId: 'task', content: JSON.stringify(fast) });
    await vi.waitFor(() => expect(fs.existsSync(receipt)).toBe(false));
    expect((await invoke('terminal_list', {})).jobs).toContainEqual(expect.objectContaining({ id, status: 'exited' }));
    const read = await invoke('terminal_read', { id });
    expect(read).toMatchObject({ exit: { code: 7 }, chunks: [{ data: expect.stringContaining('background-provider-ok') }] });
    expect(await invoke('terminal_read', { id, generation: read.generation, cursor: read.cursor })).toMatchObject({ chunks: [] });
    await vi.waitFor(async () => expect(await invoke('terminal_forget', { id })).toMatchObject({ ok: true }));
    expect((await invoke('terminal_list', {})).jobs).toHaveLength(0);
    const started = await start("setTimeout(() => console.log('background-report-ok'), 4100)");
    expect(started).toMatchObject({ ok: true, job: { status: 'running', id: expect.any(String) } });
    await vi.waitFor(() => expect(enqueueSchedulerPrompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'task', clientId: 'bgcmd:' + started.job.id, text: expect.stringContaining('状态：exit 0'),
    })), { timeout: 8_000 });
    expect(vi.mocked(enqueueSchedulerPrompt).mock.calls[0][0].text).not.toContain('background-report-ok');
    expect((await invoke('terminal_read', { id: started.job.id })).chunks).toEqual([
      expect.objectContaining({ data: expect.stringContaining('background-report-ok') }),
    ]);
    expect(enqueueSchedulerPrompt).toHaveBeenCalledTimes(1);
  } finally {
    mockState.invitationSession = null;
    await client.close();
    await server?.close();
    await bridge?.shutdown();
    resetBackgroundCommandService();
    clearCurrentDbClient(db);
    commitVolatileAppSession('signed-out');
    await db.dispose();
    userData.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it('recovers only background reports without a durable receipt in the originating task', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-background-recovery-'));
  const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
  const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
  try {
    commitVolatileAppSession('local');
    setCurrentDbClient(db, 'local');
    const { enqueueSchedulerPrompt } = await import('../../maker-ipc/register.js');
    vi.mocked(enqueueSchedulerPrompt).mockClear();
    await db.exec('CREATE TABLE sessions(id TEXT, cleared_at INTEGER)');
    await db.exec('CREATE TABLE agent_input_queue_snapshots(session_id TEXT, payload TEXT)');
    await db.exec('CREATE TABLE messages(id TEXT, session_id TEXT, role TEXT, client_id TEXT, content TEXT, created_at INTEGER, rewind_at INTEGER)');
    await db.exec(`INSERT INTO messages VALUES
      ('1', 'task', 'tool_result', 'call', '{"deliveryId":"bgcmd:bg-inline"}', 1, NULL),
      ('2', 'task', 'user', 'bgcmd:bg-queued', 'queued', 2, NULL),
      ('3', 'other', 'tool_result', 'other-call', 'bgcmd:bg-missing', 3, NULL),
      ('4', 'task', 'tool_result', 'read-call', '{"generation":"bg-read","exit":{"code":1},"chunks":[],"hasMore":false,"resetRequired":false,"deliveryId":"bgcmd:bg-read"}', 4, NULL),
      ('5', 'task', 'message_tombstone', 'bgcmd:bg-merged', 'null', 5, 5)`);
    const dir = ownerScopedUserDataPath('background-commands');
    fs.mkdirSync(dir, { recursive: true });
    const stale = new Date(Date.now() - 60_000);
    const receipts = ['bg-inline', 'bg-queued', 'bg-read', 'bg-merged', 'bg-missing'].map(runId => {
      const logPath = path.join(dir, runId + '.log');
      const file = logPath + '.meta.json';
      fs.writeFileSync(file, JSON.stringify({ sessionId: 'task', runId, logPath, command: 'test', state: 'settled',
        report: { text: runId, persistedContent: runId } }));
      fs.utimesSync(file, stale, stale);
      return file;
    });
    createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never, invokeRemote: vi.fn() });
    await vi.waitFor(() => expect(receipts.filter(file => fs.existsSync(file))).toEqual([]), { timeout: 5_000 });
    expect(enqueueSchedulerPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'task', clientId: 'bgcmd:bg-missing', text: 'bg-missing',
    }));
  } finally {
    resetBackgroundCommandService();
    clearCurrentDbClient(db);
    commitVolatileAppSession('signed-out');
    await db.dispose();
    userData.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('records the same safe iLink rejection reason in the text result and log', async () => {
  mockState.wechat.sendText.mockRejectedValueOnce(
    new WechatIlinkError('SEND_REJECTED', 'private response detail', true, { ret: 1205 }),
  );
  createDesktopMcpProviders({
    botCapabilities,
    getMakerMemoryManager: vi.fn(),
    lspPool: {} as never,
    pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
    invokeRemote: vi.fn(),
  });
  const wechat = mockState.capturedProvidersConfig!.wechatBot as WechatBotMcpHostDeps;

  expect(await wechat.sendMessage('fixture-peer', 'hello')).toEqual({
    ok: false,
    reason: 'SEND_REJECTED:1205',
  });
  expect(mockState.logger.warn).toHaveBeenLastCalledWith(
    'sendMessage failed target=...%s detail=%s',
    'ure-peer',
    'SEND_REJECTED:1205',
  );
});

describe('Desktop providers across account changes', () => {
  it.each(['owner', 'database'] as const)('stops local pin writes after a change of %s', async change => {
    const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
    const patch = vi.spyOn(sessionMeta, 'patchSessionMetaInDb');
    const written: string[] = [];
    try {
      commitVolatileAppSession('local');
      setCurrentDbClient(db, 'local');
      patch.mockImplementation(async (id, meta, options) => {
        if (change === 'database' && id === 'second') setCurrentDbClient(db, 'local');
        options?.beforeWrite?.();
        written.push(id);
        if (change === 'owner' && id === 'first') commitVolatileAppSession('cloud', 'next-owner');
        return { pinnedAt: meta.pinnedAt } as Awaited<ReturnType<typeof sessionMeta.patchSessionMetaInDb>>;
      });
      createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
        pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never, invokeRemote: vi.fn(),
      });
      const helper = mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps;
      const result = await helper.setSessionsPinned!({ deviceId: null, sessionIds: ['first', 'second', 'third'], pinned: true });
      expect(written).toEqual(['first']);
      expect(result).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED', changed: [{ sessionId: 'first' }],
        failedSessionId: 'second', remainingSessionIds: ['third'] });
    } finally {
      patch.mockRestore();
      clearCurrentDbClient(db);
      commitVolatileAppSession('signed-out');
      await db.dispose();
    }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'reads the current owner for %s without widening frozen or bridge policy',
    async (agentKind) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-owner-'));
      const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
      try {
        commitVolatileAppSession('cloud', 'enabled-owner');
        const enabledPath = ownerScopedUserDataPath();
        fs.mkdirSync(enabledPath, { recursive: true });
        fs.writeFileSync(path.join(enabledPath, 'builtin-tools-settings.json'), JSON.stringify({
          builtinTools: { computer: { enabled: true }, android: { enabled: true } },
        }));
        commitVolatileAppSession('cloud', 'disabled-owner');
        const disabledPath = ownerScopedUserDataPath();
        fs.mkdirSync(disabledPath, { recursive: true });
        fs.writeFileSync(path.join(disabledPath, 'builtin-tools-settings.json'), JSON.stringify({
          builtinTools: { computer: { enabled: false }, android: { enabled: false } },
        }));
        commitVolatileAppSession('signed-out');
        resetPluginRegistry();
        const providers = createDesktopMcpProviders({
          botCapabilities,
          getMakerMemoryManager: vi.fn(),
          lspPool: {} as never,
          get pluginRegistry() { return createPluginRegistry(); },
          invokeRemote: vi.fn(),
        });
        const machines = providers.filter((p) => ['cindy_computer', 'cindy_android'].includes(p.name));
        expect(machines).toHaveLength(2);
        const context = { agentKind, workingDir: path.join(root, 'project') };
        const enabled = () => machines.map((p) => p.isEnabled?.(context));
        const callContext = { agentKind };
        const computerGate = vi.mocked(getComputerMcpDeps).mock.calls.at(-1)![0]!.isComputerUseEnabled!;
        const androidGate = vi.mocked(getAndroidMcpDeps).mock.calls.at(-1)![0]!.isAndroidAutomationEnabled!;
        const callable = () => [computerGate(callContext), androidGate(callContext)];
        const disabledCalls = agentKind === 'codex' ? [true, true] : [false, false];
        expect(enabled()).toEqual([false, false]);
        expect(callable()).toEqual(disabledCalls);

        commitVolatileAppSession('cloud', 'enabled-owner');
        expect(enabled()).toEqual([true, true]);
        expect(callable()).toEqual([true, true]);
        for (const provider of machines) {
          expect(provider.isEnabled?.({ ...context, workingDir: '' })).toBe(true);
          expect(provider.isEnabled?.({ ...context, vendorOptions: {
            [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: ['memory'],
          } })).toBe(false);
          expect(provider.isEnabled?.({ ...context, vendorOptions: {
            [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['computer', 'android'],
          } })).toBe(false);
        }
        await createPluginRegistry().setEnabled('computer', false);
        await createPluginRegistry().setEnabled('android', false);
        expect(enabled()).toEqual([false, false]);
        expect(callable()).toEqual(disabledCalls);
        await createPluginRegistry().setEnabled('computer', true);
        await createPluginRegistry().setEnabled('android', true);
        expect(enabled()).toEqual([true, true]);

        commitVolatileAppSession('cloud', 'disabled-owner');
        expect(enabled()).toEqual([false, false]);
        expect(callable()).toEqual(disabledCalls);
        expect(machines.map((p) => p.isEnabled?.({ ...context, workingDir: '' }))).toEqual([false, false]);
        commitVolatileAppSession('signed-out');
        expect(enabled()).toEqual([false, false]);
        expect(callable()).toEqual(disabledCalls);
      } finally {
        commitVolatileAppSession('signed-out');
        resetPluginRegistry();
        userData.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

function collabMeta(overrides: Record<string, unknown> = {}) {
  return {
    source: 'maker-ipc/collab',
    context: 'enable_collab_mode/worker-session-1/delegate_task',
    ...overrides,
  };
}

function logMeta(overrides: Record<string, unknown> = {}) {
  return {
    owner: 'orca-collab',
    entrypoint: 'enable_collab_mode',
    sessionId: 'worker-session-1',
    agentKind: 'codex',
    action: 'delegate_task',
    context: 'enable_collab_mode/worker-session-1/delegate_task',
    ...overrides,
  };
}

function createCollabService(overrides: Record<string, ReturnType<typeof vi.fn>>) {
  return {
    startTeam: vi.fn(),
    createWorker: vi.fn(),
    listWorkers: vi.fn(),
    switchFocus: vi.fn(),
    sendToWorker: vi.fn(),
    idleWorker: vi.fn(),
    endTeam: vi.fn(),
    archiveWorker: vi.fn(),
    listAvailableModels: vi.fn(),
    getWorkspaceInfo: vi.fn(),
    getWorkerStatus: vi.fn(),
    readWorker: vi.fn(),
    listSessionQueue: vi.fn(),
    listSessionQueuedCounts: vi.fn(),
    updateSessionQueuedMessage: vi.fn(),
    cancelSessionQueuedMessage: vi.fn(),
    steerSession: vi.fn(),
    stopSessionTurn: vi.fn(),
    getSessionRuntime: vi.fn(),
    ...overrides,
  };
}

function movedTask(deviceId: string, sessionId: string, deviceName?: string) {
  return {
    ok: false as const, errorCode: 'TASK_MOVED' as const,
    message: `TASK_MOVED: continues at ${deviceId}::${sessionId}`,
    movedTo: { deviceId, sessionId, deviceName },
  };
}

function movedDelivery(remoteResults: Record<string, RemoteSessionHandoffResult>) {
  const deliveries: string[] = [];
  const invokeRemote = vi.fn(async (deviceId: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
    const { action, sessionId } = args[0] as { action?: string; sessionId: string };
    if (action === 'task-action-capability') return { ok: true, result: { taskActionVersion: 1, taskActionLease: 1 } };
    const address = `${deviceId}::${sessionId}`;
    deliveries.push(address);
    return { ok: true, result: remoteResults[address] };
  });
  const send = vi.fn().mockRejectedValue(new Error('Unexpected local delivery'));
  mockState.collabService = createCollabService({ sendToSession: send });
  createDesktopMcpProviders({
    botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
    pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
    historyRemote: { captureAccess: () => () => {}, listDevices: async () => [], query: async () => ({}) },
    invokeRemote,
  });
  return { helper: mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps, deliveries, send };
}

describe('collab send outcome semantics', () => {
  afterEach(() => {
    mockState.logger.warn.mockClear();
    mockState.logger.info.mockClear();
    mockState.logger.debug.mockClear();
    mockState.logger.error.mockClear();
    mockState.logger.trace.mockClear();
    mockState.logger.fatal.mockClear();
    mockState.collabService = null;
    mockState.movedTaskRejection.mockReset();
    mockState.learnEnabled = true;
    mockState.learnController = {};
    mockState.consumeLearnInvocationGrant.mockReset();
    mockState.consumeLearnInvocationGrant.mockResolvedValue({ ok: true });
    mockState.capturedProvidersConfig = null;
    mockState.invitationSession = null;
    mockState.invitationInput = null;
    mockState.invitationOwner = true;
    vi.clearAllMocks();
  });

  it('uses the same guest delegation setting for task authorization and dispatch', async () => {
    const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
    const release = markSharedGuestSteer({ id: 'source', instanceId: 'instance' });
    const settings = vi.spyOn(deviceSettings, 'readDeviceLinkSettings');
    try {
      commitVolatileAppSession('cloud', 'delegation-owner');
      setCurrentDbClient(db, 'delegation-owner');
      await db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, source TEXT, cleared_at INTEGER, remote_host_id TEXT)');
      await db.exec('CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER)');
      await db.exec('CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, status TEXT)');
      await db.exec("INSERT INTO sessions VALUES ('source','active','desktop',NULL,NULL)");
      mockState.invitationInput = {
        key: 'guest-input', boundary: 'instance:1', accountScoped: false, ownerInput: false,
        permission: { isCurrent: () => true, planModeEnabled: false, permissionMode: 'auto' },
      };
      const { helper, send } = movedDelivery({});
      const accepted = { ok: true, targetSessionId: 'target', agentKind: 'codex', wakeKind: 'already-active' };
      send.mockResolvedValue(accepted);
      const dispatch = () => withToolCallAuthority(helper.authorizeCall, {
        sessionId: 'source', server: 'cindy_helper', tool: 'send_to_session',
        args: { target_session_id: 'target', message: 'hello' },
      }, () => helper.sendToSession!({ dispatcherSessionId: 'source', targetSessionId: 'target', message: 'hello' }));
      settings.mockReturnValue(deviceSettings.__testing.normalize({ sharedTaskGuestDelegation: false }));
      expect(await dispatch()).toMatchObject({ isError: true });
      expect(send).not.toHaveBeenCalled();
      settings.mockReturnValue(deviceSettings.__testing.normalize({ sharedTaskGuestDelegation: true }));
      expect(await dispatch()).toEqual(accepted);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      settings.mockRestore();
      release();
      commitVolatileAppSession('signed-out');
      clearCurrentDbClient(db);
      await db.dispose();
    }
  });

  it('preserves genuine authorization errors from local send_to_session', async () => {
    const accepted = {
      ok: true, targetSessionId: 'target', agentKind: 'codex', wakeKind: 'already-active',
      targetTitle: null, targetLastUserSendAt: null,
    };
    const expired = new TaskActionAuthorizationError();
    const lookalike = Object.assign(new Error(expired.message), { code: expired.code });
    mockState.collabService = createCollabService({
      sendToSession: vi.fn().mockResolvedValueOnce(accepted)
        .mockRejectedValueOnce(expired).mockRejectedValueOnce(lookalike),
    });
    createDesktopMcpProviders({
      botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never, invokeRemote: vi.fn(),
    });
    const helper = mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps;
    const request = { targetSessionId: 'target', dispatcherSessionId: 'source', message: 'hello' };
    await expect(helper.sendToSession!(request)).resolves.toEqual(accepted);
    await expect(helper.sendToSession!(request)).resolves.toEqual({
      ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: expired.message,
    });
    await expect(helper.sendToSession!(request)).resolves.toEqual({
      ok: false, errorCode: 'INTERNAL', message: lookalike.message,
    });
  });

  it('does not forward a dispatch receipt to the new location of a moved dispatcher', async () => {
    const studio = { ok: true as const, agentKind: 'codex' as const, wakeKind: 'already-active' as const, targetTitle: null, targetLastUserSendAt: null };
    const { helper, deliveries, send } = movedDelivery({ 'studio::current': studio });
    mockState.movedTaskRejection.mockReturnValue(movedTask('studio', 'current'));
    const request = { targetSessionId: 'old-local', message: 'done', dispatcherSessionId: 'caller' };
    const within = async (receiptRoute: boolean) => {
      const scope: TaskActionScope = {
        key: 'dispatch', ownerInput: false, delegated: receiptRoute, assertCurrent: async () => {},
        dispatchReceipt: { targetSessionId: 'old-local', ...(receiptRoute ? { receiptRoute: true as const } : {}) },
      };
      const decision = await admitTaskAction({ sessionId: 'caller', server: 'cindy_helper', tool: 'send_to_session',
        args: { target_session_id: 'old-local', message: 'done' } }, scope);
      if (!decision.ok || !decision.run) throw new Error('missing admission');
      return decision.run(() => helper.sendToSession!(request));
    };
    await expect(within(true)).resolves.toMatchObject({ ok: false, errorCode: 'TASK_MOVED',
      message: expect.stringContaining('was not forwarded'), movedTo: { targetSessionId: 'studio::current' } });
    expect(deliveries).toEqual([]);
    await expect(within(false)).resolves.toMatchObject({ ok: true, movedTo: { targetSessionId: 'studio::current' } });
    expect(deliveries).toEqual(['studio::current']);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects attachments to a moved local alias before forwarding any text', async () => {
    const { helper, deliveries, send } = movedDelivery({});
    mockState.movedTaskRejection.mockReturnValue(movedTask('studio', 'current'));
    await expect(helper.sendToSession!({ targetSessionId: 'old-local', message: 'report',
      dispatcherSessionId: 'caller', filePaths: ['report.txt'] }))
      .resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deliveries).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('follows a moved local copy instead of delivering there', async () => {
    const { helper, deliveries, send } = movedDelivery({
      'peer::old': movedTask(getDeviceId(), 'local-copy'),
      'studio::current': { ok: true, agentKind: 'codex', wakeKind: 'already-active', targetTitle: null, targetLastUserSendAt: null },
    });
    mockState.movedTaskRejection.mockReturnValue(movedTask('studio', 'current'));

    await expect(helper.sendToRemoteSession!({ deviceId: 'peer', sessionId: 'old', dispatcherSessionId: 'source', message: 'hello' }))
      .resolves.toMatchObject({ ok: true, movedTo: { targetSessionId: 'studio::current' } });
    expect(deliveries).toEqual(['peer::old', 'studio::current']);
    expect(send).not.toHaveBeenCalled();
  });

  it('returns the newest address at the shared local and remote hop cap without sending there', async () => {
    const newest = movedTask('studio', 'current', 'Studio');
    const { helper, deliveries, send } = movedDelivery({
      'peer::copy': movedTask(getDeviceId(), 'local-copy'),
      'peer::last': newest,
    });
    mockState.movedTaskRejection
      .mockReturnValueOnce(movedTask('peer', 'copy'))
      .mockReturnValueOnce(movedTask('peer', 'last'));

    await expect(helper.sendToSession!({ targetSessionId: 'old', dispatcherSessionId: 'source', message: 'hello' }))
      .resolves.toEqual({ ok: false, errorCode: 'TASK_MOVED', message: newest.message, movedTo: { targetSessionId: 'studio::current', deviceName: 'Studio' } });
    expect(deliveries).toEqual(['peer::copy', 'peer::last']);
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves a move fence rejection after the local preflight', async () => {
    const { helper, deliveries, send } = movedDelivery({ 'peer::old': movedTask(getDeviceId(), 'local-copy') });
    const fence = createIpcError('PRECONDITION_FAILED', movedTask('studio', 'current').message);
    send.mockRejectedValueOnce(fence);

    await expect(helper.sendToRemoteSession!({ deviceId: 'peer', sessionId: 'old', dispatcherSessionId: 'source', message: 'hello' }))
      .resolves.toEqual({ ok: false, errorCode: 'TASK_MOVED', message: fence.message });
    expect(deliveries).toEqual(['peer::old']);
    expect(send).toHaveBeenCalledOnce();
  });

  it('explains an incompatible skill when the owner moves the buddy from chat', async () => {
    const active = vi.spyOn(companionCloud, 'activeCompanionCloud');
    try {
      const switchHome = vi.fn().mockResolvedValue({
        ok: false, code: 'SKILL_TARGET_OUTDATED', oversizedSkill: { slug: 'research-paper-writing', bodyBytes: 71_560 },
      });
      vi.mocked(companionCloud.activeCompanionCloud, { partial: true }).mockReturnValue({ switchHome });
      createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
        pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never, invokeRemote: vi.fn() });
      const tools = (mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps).teammateHome!;
      const result = await tools.move({ callerSessionId: 'task', teammateId: 'bot', targetDeviceId: 'laptop' });
      expect(result).toMatchObject({ ok: false, errorCode: 'SKILL_TARGET_OUTDATED', message: expect.stringMatching(/research-paper-writing.*71560.*Update Cindy/) });
      switchHome.mockResolvedValueOnce({ ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY' });
      const move = () => tools.move({ callerSessionId: 'task', teammateId: 'bot', targetDeviceId: 'laptop' });
      expect(await move()).toMatchObject({ ok: false, errorCode: 'HOME_NOT_READY', message: expect.stringMatching(/main computer.*original chat/) });
      switchHome.mockResolvedValueOnce({ ok: false, code: 'FAILED' });
      expect(await move()).toMatchObject({ ok: false, errorCode: 'FAILED' });
    } finally { active.mockRestore(); }
  });

  it('requires account input for companion history after an IM lane is released', () => {
    const createHistory = vi.spyOn(historyCallbacks, 'createHistoryToolCallbacks');
    const sessionId = 'companion-history-caller';
    const sessionInstanceId = 'history-instance';
    mockState.invitationSession = { instanceId: sessionInstanceId, stablePermissionModeState: { mode: 'bypass', generation: 1 } };
    const attachLane = (requesterIsOwner: boolean) => beginChannelToolScope({
      sessionId, sessionInstanceId,
      scope: { channel: 'wechat', botId: 'companion', laneUserId: 'test-user', chatId: 'test-chat',
        chatKind: 'direct', requesterIsOwner, companion: true },
    });
    try {
      createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
        pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never, invokeRemote: vi.fn() });
      const isBlocked = createHistory.mock.calls[0]?.[0].companionCloud?.isCallerBlocked;
      expect(isBlocked).toBeTypeOf('function');

      const releaseGuestLane = attachLane(false);
      try {
        expect(isBlocked?.(sessionId)).toBe(true);
      } finally { releaseGuestLane(); }

      mockState.invitationOwner = false;
      expect(isBlocked?.(sessionId)).toBe(true);

      const releaseOwnerLane = attachLane(true);
      try {
        expect(isBlocked?.(sessionId)).toBe(false);
      } finally { releaseOwnerLane(); }

      mockState.invitationOwner = true;
      expect(isBlocked?.(sessionId)).toBe(false);
    } finally { createHistory.mockRestore(); }
  });

  it('binds invitations to live task authority regardless of the Agent execution device', async () => {
    const client = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
    try {
      commitVolatileAppSession('cloud', 'invitation-test-owner');
      await client.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT)');
      setCurrentDbClient(client, 'invitation-test-owner');
      mockState.invitationSession = { instanceId: 'instance', stablePermissionModeState: { mode: 'bypass', generation: 1 } };
      mockState.invitationInput = { key: 'input', boundary: 'instance:1', permission: { isCurrent: () => true, planModeEnabled: false, permissionMode: 'bypass' } };
      const invitation = 'A'.repeat(43);
      let changeDuringInvite = false;
      const command = vi.fn(async (request: { action: string }) => {
        if (request.action === 'state') return { available: true, detail: { sessionId: 'task', sharedTaskId: 'shared', status: 'active' } };
        if (changeDuringInvite) mockState.invitationSession!.stablePermissionModeState.generation++;
        return { sharedTaskId: 'shared', invitation, invitationLink: 'https://relay.example.test/shared-task/join#' + invitation };
      });
      createDesktopMcpProviders({ botCapabilities, getMakerMemoryManager: vi.fn(), lspPool: {} as never,
        pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never, invokeRemote: vi.fn(),
        captureSharedTaskCommand: () => command,
      });
      const sharedTask = (mockState.capturedProvidersConfig!.xdtHelper as XdtHelperMcpDeps).sharedTask!;
      const context = { agentKind: 'codex' as const, workingDir: '/fixture', sessionId: 'task', sessionInstanceId: 'instance', remoteHostId: 'ssh-workspace' };
      expect(await sharedTask(context, 'invite')).toMatchObject({ ok: true, sessionId: 'task', device: 'local', sharedTaskId: 'shared' });
      command.mockClear();
      mockState.invitationOwner = false;
      expect(await sharedTask(context, 'invite')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      mockState.invitationOwner = true;
      expect(await sharedTask({ ...context, sessionInstanceId: 'old' }, 'invite')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      mockState.invitationInput.permission.planModeEnabled = true;
      expect(await sharedTask(context, 'invite')).toMatchObject({ ok: false, errorCode: 'PLAN_MODE' });
      expect(command).not.toHaveBeenCalled();
      expect(await sharedTask(context, 'state')).toMatchObject({ ok: true });
      mockState.invitationInput.permission.planModeEnabled = false;
      changeDuringInvite = true;
      expect(await sharedTask(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
    } finally {
      mockState.invitationSession = null; mockState.invitationInput = null;
      commitVolatileAppSession('signed-out'); clearCurrentDbClient(client); await client.dispose();
    }
  });

  it('keeps cindy_orca registered when project policy is disabled at session startup', () => {
    const providers = createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const orcaProvider = providers.find((provider) => provider.name === 'cindy_orca');
    expect(mockState.capturedProvidersConfig?.xdtHelper).toMatchObject({ botCapabilities });


    expect(orcaProvider).toBeDefined();
    expect(
      orcaProvider?.isEnabled?.({
        agentKind: 'claude-code',
        workingDir: 'C:/projects/cindy',
      } as never),
    ).toBe(true);

  });

  it('maps send_to_worker images to the host imagePaths field at the collab boundary', async () => {
    const sendToWorker = vi.fn(async () => ({
      ok: true as const,
      workerId: 'worker-1', workerSessionId: 'worker-session-1',
      agentKind: 'codex' as const,
      wakeKind: 'already-active' as const,
      targetTitle: null,
      targetLastUserSendAt: null,
    }));
    mockState.collabService = createCollabService({ sendToWorker });
    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const orca = mockState.capturedProvidersConfig?.orca as {
      sendToWorker: (params: Record<string, unknown>) => Promise<unknown>;
    };

    await orca.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'look',
      images: ['C:/tmp/a.png'],
    });
    expect(sendToWorker).toHaveBeenCalledWith({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'look',
      imagePaths: ['C:/tmp/a.png'],
    });

    await orca.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'text only',
    });
    expect(sendToWorker).toHaveBeenLastCalledWith({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'text only',
    });
  });

  it('sends canonical background text and files through companion host callbacks with a worker DB', async () => {
    const client = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
    try {
      commitVolatileAppSession('cloud', 'feishu-test-owner');
      await client.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT)');
      await client.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT)');
      await client.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT)');
      await client.exec("INSERT INTO bot_profiles VALUES ('bot-feishu', 'active')");
      await client.exec("INSERT INTO sessions VALUES ('background-receipt', 'bot')");
      await client.exec("INSERT INTO bot_session_links VALUES ('background-receipt', 'bot-feishu', 'canonical')");
      setCurrentDbClient(client, 'feishu-test-owner');
      createDesktopMcpProviders({
        botCapabilities,
        getMakerMemoryManager: vi.fn(),
        lspPool: {} as never,
        pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
        invokeRemote: vi.fn(),
      });
      const feishu = mockState.capturedProvidersConfig!.feishuBot as FeishuBotMcpHostDeps;
      const session = { sessionId: 'background-receipt', sessionInstanceId: 'runtime' };
      const owner = await feishu.getOwnerOpenId(session);
      expect(owner).toBe('ou_companion');
      expect(await feishu.sendMessage(owner!, 'task complete', session.sessionId, session))
        .toMatchObject({ ok: true, messageId: 'om_companion_text' });
      expect(await feishu.sendFile(owner!, '/tmp/report.txt', 'report.txt', session))
        .toMatchObject({ ok: true, messageId: 'om_companion_file' });
      expect(mockState.companionFeishu.sendMarkdownText).toHaveBeenCalledWith('ou_companion', 'task complete');
      expect(mockState.companionFeishu.sendFile).toHaveBeenCalledWith('ou_companion', '/tmp/report.txt', 'report.txt');

      for (const transition of ['pending', 'generation'] as const) {
        for (const send of [
          () => feishu.sendMessage(owner!, 'must not send', session.sessionId, session),
          () => feishu.sendFile(owner!, '/tmp/report.txt', 'report.txt', session),
        ]) {
          let release: (() => void) | undefined;
          mockState.companionFeishu.sendMarkdownText.mockClear();
          mockState.companionFeishu.sendFile.mockClear();
          mockState.afterSelectCompanion = () => {
            if (transition === 'pending') release = beginAppSessionBoundary();
            else commitVolatileAppSession('cloud', 'feishu-test-owner', true);
          };
          try {
            expect(await send()).toMatchObject({ ok: false, reason: 'SEND_FAIL' });
            expect(mockState.companionFeishu.sendMarkdownText).not.toHaveBeenCalled();
            expect(mockState.companionFeishu.sendFile).not.toHaveBeenCalled();
          } finally {
            mockState.afterSelectCompanion = null;
            release?.();
          }
        }
      }

      await client.exec("UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot-feishu'");
      try {
        await expect(feishu.getOwnerOpenId(session)).rejects.toThrow('Companion is not active');
        expect(await feishu.sendMessage(owner!, 'paused', session.sessionId, session))
          .toMatchObject({ ok: false, reason: 'SEND_FAIL' });
        expect(await feishu.sendFile(owner!, '/tmp/report.txt', 'report.txt', session))
          .toMatchObject({ ok: false, reason: 'SEND_FAIL' });
        expect(mockState.companionFeishu.sendMarkdownText).not.toHaveBeenCalled();
        expect(mockState.companionFeishu.sendFile).not.toHaveBeenCalled();
        expect(mockState.personalFeishu.sendMarkdownText).not.toHaveBeenCalled();
        expect(mockState.personalFeishu.sendFile).not.toHaveBeenCalled();
      } finally {
        await client.exec("UPDATE bot_profiles SET status = 'active' WHERE id = 'bot-feishu'");
      }

      await client.exec("UPDATE bot_session_links SET role = 'history' WHERE session_id = 'background-receipt'");
      for (const send of [
        () => feishu.sendMessage(owner!, 'must not switch bots', session.sessionId, session),
        () => feishu.sendFile(owner!, '/tmp/report.txt', 'report.txt', session),
      ]) {
        expect(await send()).toMatchObject({ ok: false, reason: 'SEND_FAIL' });
      }
      expect(mockState.personalFeishu.sendMarkdownText).not.toHaveBeenCalled();
      expect(mockState.personalFeishu.sendFile).not.toHaveBeenCalled();
    } finally {
      commitVolatileAppSession('signed-out');
      clearCurrentDbClient(client);
      await client.dispose();
    }
  });

  it('rejects start_skill_learning after the built-in Learn Skill is disabled', async () => {
    mockState.learnEnabled = false;
    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const xdtHelper = mockState.capturedProvidersConfig?.xdtHelper as {
      skillLearning: (input: {
        callerSessionId: string;
        input: string;
        sourceKind: 'session';
      }) => Promise<Record<string, unknown>>;
    };

    await expect(xdtHelper.skillLearning({
      callerSessionId: 'session-1',
      input: '',
      sourceKind: 'session',
    })).resolves.toEqual({
      ok: false,
      errorCode: 'SKILL_DISABLED',
      message: 'Cindy Learn is disabled in Local Skills.',
    });
  });

  it('authorizes Learn only for the live local Session instance bound to its dispatch grant', async () => {
    const isCurrentLocalSessionInstance = vi.fn(() => false);
    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
      isCurrentLocalSessionInstance,
    });
    const xdtHelper = mockState.capturedProvidersConfig?.xdtHelper as {
      authorizeSkillLearning: (input: {
        callerSessionId: string;
        input: string;
        sourceKind: 'freetext';
      }, context: { sessionInstanceId: string }) => Promise<Record<string, unknown>>;
    };
    const request = {
      callerSessionId: 'session-1',
      input: 'release flow',
      sourceKind: 'freetext' as const,
    };

    const context = { sessionInstanceId: 'instance-1' };
    await expect(xdtHelper.authorizeSkillLearning(request, context)).resolves.toMatchObject({
      ok: false,
      errorCode: 'USER_REQUEST_REQUIRED',
    });
    expect(isCurrentLocalSessionInstance).toHaveBeenLastCalledWith(
      'session-1',
      'instance-1',
    );
    expect(mockState.consumeLearnInvocationGrant).not.toHaveBeenCalled();

    isCurrentLocalSessionInstance.mockReturnValue(true);
    await expect(xdtHelper.authorizeSkillLearning(request, context)).resolves.toEqual({
      ok: true,
      sessionInstanceId: 'instance-1',
    });
    expect(mockState.consumeLearnInvocationGrant).toHaveBeenCalledWith(request, 'instance-1');
  });

  it('revalidates the authorized Session instance immediately before Learn starts', async () => {
    const startLearn = vi.fn(async () => ({ runId: 'run-1' }));
    mockState.learnController = { startLearn };
    const isCurrentLocalSessionInstance = vi.fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
      isCurrentLocalSessionInstance,
    });
    const xdtHelper = mockState.capturedProvidersConfig?.xdtHelper as {
      authorizeSkillLearning: (
        input: {
          callerSessionId: string;
          input: string;
          sourceKind: 'session';
        },
        context: { sessionInstanceId: string },
      ) => Promise<Record<string, unknown>>;
      skillLearning: (
        input: {
          callerSessionId: string;
          input: string;
          sourceKind: 'session';
        },
        authorization: { sessionInstanceId: string },
      ) => Promise<Record<string, unknown>>;
    };
    const request = {
      callerSessionId: 'session-1',
      input: '',
      sourceKind: 'session' as const,
    };

    const authorization = await xdtHelper.authorizeSkillLearning(request, {
      sessionInstanceId: 'instance-1',
    });
    expect(authorization).toEqual({ ok: true, sessionInstanceId: 'instance-1' });

    await expect(xdtHelper.skillLearning(request, {
      sessionInstanceId: 'instance-1',
    })).resolves.toEqual({
      ok: false,
      errorCode: 'USER_REQUEST_REQUIRED',
      message: 'Cindy Learn is not authorized for this task instance.',
    });
    expect(isCurrentLocalSessionInstance).toHaveBeenNthCalledWith(
      2,
      'session-1',
      'instance-1',
    );
    expect(startLearn).not.toHaveBeenCalled();
  });

  it('reports enable_collab_mode delegate_task created-and-dispatched distinctly', async () => {
    const result = await resolveCollabDispatchResult(
      () => Promise.resolve({ accepted: true } satisfies SessionSendResult),
      collabMeta(),
    );

    expect(result).toEqual({
      dispatched: true,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'maker-ipc/collab',
        dispatched: true,
      },
    });
  });

  it('reports enable_collab_mode delegate_task created-but-not-dispatched distinctly', async () => {
    const result = await resolveCollabDispatchResult(
      () => Promise.resolve({ accepted: false, reason: 'cancelled-before-dispatch' } satisfies SessionSendResult),
      collabMeta(),
    );

    expect(result).toMatchObject({
      dispatched: false,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'maker-ipc/collab',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
        context: 'enable_collab_mode/worker-session-1/delegate_task',
      },
    });
  });

  it('keeps createWorker initialTask accepted false out of running state', async () => {
    const result = await resolveCollabDispatchResult(
      () => Promise.resolve({ accepted: false, reason: 'cancelled-before-dispatch' } satisfies SessionSendResult),
      collabMeta({
        context: 'create_worker/worker-session-2/initial_task',
      }),
    );

    expect(result.dispatchOutcome).toMatchObject({
      kind: 'session-dispatch',
      dispatched: false,
      reason: 'cancelled-before-dispatch',
      context: 'create_worker/worker-session-2/initial_task',
    });
  });

  it('maps thrown send errors, SESSION_RUNNING, and onAccepted rejects to typed host outcomes', async () => {
    const sessionRunningError = new Error('SESSION_RUNNING: prompt text USER_MESSAGE TOKEN_VALUE file body') as Error & { code?: string };
    sessionRunningError.code = 'SESSION_RUNNING';
    const genericSendError = new Error('PROMPT_SECRET full user message TOKEN_VALUE file body');
    const onAcceptedReject = new Error('USER_MESSAGE token value file contents');

    await expect(resolveCollabDispatchResult(() => Promise.reject(sessionRunningError), collabMeta())).resolves.toMatchObject({
      dispatched: false,
      dispatchOutcome: {
        kind: 'host-send',
        accepted: false,
        code: 'SESSION_RUNNING',
      },
    });
    await expect(resolveCollabDispatchResult(() => Promise.reject(genericSendError), collabMeta())).resolves.toMatchObject({
      dispatched: false,
      dispatchOutcome: {
        kind: 'host-send',
        accepted: false,
        code: 'SEND_FAILED',
      },
    });
    const onAcceptedResult = await resolveCollabDispatchResult(() => Promise.reject(onAcceptedReject), collabMeta());
    expect(onAcceptedResult).toMatchObject({
      dispatched: false,
      dispatchOutcome: {
        kind: 'host-send',
        accepted: false,
        code: 'SEND_FAILED',
      },
    });
  });

  it('logs required ownership fields without prompt text, full messages, tokens, or file contents', async () => {
    const err = new Error('PROMPT_SECRET full user message TOKEN_VALUE file body') as Error & { code?: string };
    err.code = 'SESSION_RUNNING';
    const result = await resolveCollabDispatchResult(() => Promise.reject(err), collabMeta());
    expect(result.dispatched).toBe(false);
    if (result.dispatched || result.queued) {
      throw new Error('expected dispatch failure');
    }

    logCollabDispatchFailure(
      mockState.logger,
      'enableOrca: delegateTask dispatch failed',
      logMeta(),
      result.dispatchOutcome,
      err,
    );

    expect(mockState.logger.warn).toHaveBeenCalledWith(
      'enableOrca: delegateTask dispatch failed',
      expect.objectContaining({
        kind: 'host-send',
        source: 'maker-ipc/collab',
        owner: 'orca-collab',
        entrypoint: 'enable_collab_mode',
        sessionId: 'worker-session-1',
        agentKind: 'codex',
        action: 'delegate_task',
        code: 'SESSION_RUNNING',
        context: 'enable_collab_mode/worker-session-1/delegate_task',
        error: {
          errorName: 'Error',
          errorCode: 'SESSION_RUNNING',
          safeMessage: 'SESSION_RUNNING',
        },
      }),
    );
    const loggedPayload = JSON.stringify(mockState.logger.warn.mock.calls);
    expect(loggedPayload).not.toContain('PROMPT_SECRET');
    expect(loggedPayload).not.toContain('full user message');
    expect(loggedPayload).not.toContain('TOKEN_VALUE');
    expect(loggedPayload).not.toContain('file body');
  });

  it('preserves typed dispatch outcomes through the xdt-helper control provider wrapper', async () => {
    mockState.collabService = createCollabService({
      createWorker: vi.fn().mockResolvedValue({
        ok: true,
        workerSessionId: 'worker-session-1',
        workerId: 'worker-1',
        dispatched: false,
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: 'maker-ipc/collab',
          dispatched: false,
          reason: 'cancelled-before-dispatch',
          context: 'enable_collab_mode/worker-session-1/delegate_task',
          message: 'Session send was cancelled before vendor dispatch: enable_collab_mode/worker-session-1/delegate_task',
        },
      }),
    });

    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const orca = (mockState.capturedProvidersConfig?.orca ?? {}) as {
      createWorker: (params: {
        leadSessionId: string;
        role: string;
        agent: 'codex';
        label: string;
        initialTask: string;
      }) => Promise<Record<string, unknown>>;
    };

    const result = await orca.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'codex',
      label: 'dev',
      initialTask: 'do the work',
    });

    expect(result).toMatchObject({
      ok: true,
      workerSessionId: 'worker-session-1',
      workerId: 'worker-1',
      dispatched: false,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'maker-ipc/collab',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
      },
    });
    expect(result).not.toEqual(expect.objectContaining({ accepted: false }));
  });

  it('preserves typed createWorker failures through the xdt-helper control provider wrapper', async () => {
    mockState.collabService = createCollabService({
      createWorker: vi.fn().mockResolvedValue({
        ok: false,
        errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
        message: 'Budget Codex models require API key mode',
      }),
    });

    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const orca = (mockState.capturedProvidersConfig?.orca ?? {}) as {
      createWorker: (params: {
        leadSessionId: string;
        role: string;
        agent: 'codex';
        label: string;
        model: string;
      }) => Promise<Record<string, unknown>>;
    };

    const result = await orca.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'codex',
      label: 'dev',
      model: 'gpt-5.1-codex-mini',
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
      message: 'Budget Codex models require API key mode',
    });
  });

  it('exposes cindy_orca diagnostics through read-only collab provider callbacks', async () => {
    mockState.collabService = createCollabService({
      getWorkspaceInfo: vi.fn().mockResolvedValue({
        ok: true,
        workflow: null,
        ui_capacity: 1,
        worker_count: 0,
        workers: [],
      }),
      getWorkerStatus: vi.fn().mockResolvedValue({
        ok: true,
        worker_id: 'worker-1',
        session_id: 'worker-session-1',
        status: 'done',
        session_status: 'not_running',
        idle_ms: 42,
        restored_from_storage: true,
      }),
      readWorker: vi.fn().mockResolvedValue({
        ok: true,
        worker_id: 'worker-1',
        session_id: 'worker-session-1',
        status: 'done',
        session_status: 'not_running',
        result: 'latest assistant output',
      }),
    });

    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const orca = (mockState.capturedProvidersConfig?.orca ?? {}) as {
      getWorkspaceInfo: (params: { leadSessionId: string }) => Promise<Record<string, unknown>>;
      getWorkerStatus: (params: { leadSessionId: string; workerId: string }) => Promise<Record<string, unknown>>;
      readWorker: (params: { leadSessionId: string; workerId: string }) => Promise<Record<string, unknown>>;
    };

    await expect(orca.getWorkspaceInfo({ leadSessionId: 'lead-without-active-team' })).resolves.toMatchObject({
      ok: true,
      workflow: null,
      ui_capacity: 1,
      worker_count: 0,
      workers: [],
    });
    await expect(orca.getWorkerStatus({ leadSessionId: 'lead-1', workerId: 'worker-1' })).resolves.toMatchObject({
      ok: true,
      worker_id: 'worker-1',
      session_id: 'worker-session-1',
      session_status: 'not_running',
      restored_from_storage: true,
    });
    await expect(orca.readWorker({ leadSessionId: 'lead-1', workerId: 'worker-1' })).resolves.toMatchObject({
      ok: true,
      worker_id: 'worker-1',
      result: 'latest assistant output',
    });
    expect(mockState.collabService.getWorkspaceInfo).toHaveBeenCalledWith({ leadSessionId: 'lead-without-active-team' });
    expect(mockState.collabService.getWorkerStatus).toHaveBeenCalledWith({
      leadSessionId: 'lead-1',
      workerId: 'worker-1',
    });
    expect(mockState.collabService.readWorker).toHaveBeenCalledWith({
      leadSessionId: 'lead-1',
      workerId: 'worker-1',
    });
    expect(mockState.collabService.startTeam).not.toHaveBeenCalled();
    expect(mockState.collabService.createWorker).not.toHaveBeenCalled();
  });

  it('exposes arbitrary session queue reads through cindy_helper without Lead ownership', async () => {
    mockState.collabService = createCollabService({
      listSessionQueue: vi.fn().mockResolvedValue({
        ok: true,
        messages: [{ queuedMessageId: 'q-1', position: 0 }],
      }),
      listSessionQueuedCounts: vi.fn().mockResolvedValue({
        ok: true,
        counts: { 'session-1': 1 },
      }),
    });

    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const xdtHelper = mockState.capturedProvidersConfig?.xdtHelper as {
      sessionQueue: {
        listSessionQueue: (sessionId: string) => Promise<Record<string, unknown>>;
        listSessionQueuedCounts: (sessionIds: string[]) => Promise<Record<string, unknown>>;
      };
    };

    await expect(xdtHelper.sessionQueue.listSessionQueue('session-1')).resolves.toMatchObject({
      ok: true,
      messages: [{ queuedMessageId: 'q-1', position: 0 }],
    });
    await expect(
      xdtHelper.sessionQueue.listSessionQueuedCounts(['session-1']),
    ).resolves.toEqual({ ok: true, counts: { 'session-1': 1 } });
    expect(mockState.collabService.listSessionQueue).toHaveBeenCalledWith('session-1');
    expect(mockState.collabService.listSessionQueuedCounts).toHaveBeenCalledWith(['session-1']);
  });

  it('preserves retryable host-readiness errors at the cindy_helper control boundary', async () => {
    mockState.collabService = createCollabService({
      listSessionQueue: vi.fn().mockRejectedValue(new Error('DbClient not ready')),
      listSessionQueuedCounts: vi.fn().mockRejectedValue(new Error('localDb not ready')),
      stopSessionTurn: vi.fn().mockRejectedValue({
        code: 'HOST_NOT_READY',
        message: 'database owner unavailable',
      }),
      getSessionRuntime: vi.fn().mockRejectedValue(new Error('storage read failed')),
    });

    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const xdtHelper = mockState.capturedProvidersConfig?.xdtHelper as {
      sessionQueue: {
        listSessionQueue: (sessionId: string) => Promise<Record<string, unknown>>;
        listSessionQueuedCounts: (sessionIds: string[]) => Promise<Record<string, unknown>>;
      };
      sessionControl: {
        stopSessionTurn: (params: { targetSessionId: string }) => Promise<Record<string, unknown>>;
        getSessionRuntime: (params: { targetSessionId: string }) => Promise<Record<string, unknown>>;
      };
    };

    await expect(
      xdtHelper.sessionQueue.listSessionQueue('session-1'),
    ).resolves.toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    await expect(
      xdtHelper.sessionQueue.listSessionQueuedCounts(['session-1']),
    ).resolves.toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    await expect(
      xdtHelper.sessionControl.stopSessionTurn({ targetSessionId: 'session-1' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    await expect(
      xdtHelper.sessionControl.getSessionRuntime({ targetSessionId: 'session-1' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INTERNAL' });
  });
});

it('admits only a live owner input targeting its own active private lane', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-imessage-owner-'));
  const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
  const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
  const client = new Client({ name: 'owner-check', version: '1' });
  let server: McpServer | undefined;
  try {
    commitVolatileAppSession('cloud', 'test-owner');
    setCurrentDbClient(db, 'test-owner');
    await db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, source TEXT)");
    await db.exec("CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER)");
    await db.exec("CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, status TEXT)");
    await db.exec("INSERT INTO sessions VALUES ('main','active','bot'),('dm','active','bot'),('foreign','active','bot'),('old','archived','bot')");
    await db.exec("INSERT INTO bot_profiles VALUES ('brief-bot','active'),('other-bot','active')");
    await db.exec(`INSERT INTO bot_session_links VALUES ('main','brief-bot','canonical',NULL,NULL),
      ('dm','brief-bot','channel','dm-route',NULL), ('foreign','other-bot','channel','dm-route',NULL), ('old','brief-bot','channel','dm-route',NULL)`);
    const provider = createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    }).find(p => p.name === 'cindy_imessage')!;
    const caller = { sessionId: 'main', sessionInstanceId: 'instance', agentKind: 'codex', workingDir: root };
    server = (provider.toClaudeSdkConfig(caller) as { instance: McpServer }).instance;
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    mockState.invitationSession = { instanceId: 'instance', stablePermissionModeState: { mode: 'auto', generation: 1 } };
    const deliver = (id: string) => client.callTool({ name: 'send_to_private_chat', arguments: { target_session_id: id, text: 'QA report' } });
    const expectDenied = async (id: string, error: string) => {
      expect(await deliver(id)).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error }) }],
      });
      expect(mockState.directSend).not.toHaveBeenCalled();
    };
    mockState.directSend.mockClear();
    mockState.invitationOwner = false;
    await expectDenied('dm', 'OWNER_INPUT_REQUIRED');
    mockState.invitationOwner = true;
    caller.sessionInstanceId = 'stale';
    await expectDenied('dm', 'OWNER_INPUT_REQUIRED');
    caller.sessionInstanceId = 'instance';
    await expectDenied('foreign', 'PRIVATE_CHAT_NOT_CONNECTED');
    await expectDenied('old', 'PRIVATE_CHAT_NOT_CONNECTED');
    await db.exec("UPDATE bot_session_links SET archived_at = 1 WHERE session_id = 'dm'");
    await expectDenied('dm', 'PRIVATE_CHAT_NOT_CONNECTED');
    await db.exec("UPDATE bot_session_links SET archived_at = NULL WHERE session_id = 'dm'");
    const originalQueryOne = db.queryOne.bind(db);
    let steerDuringQuery = true;
    const permission = { isCurrent: () => true, planModeEnabled: false, permissionMode: 'auto' };
    mockState.invitationInput = { key: 'owner-turn-1', ownerInput: true, accountScoped: true, boundary: 'runtime-1', permission };
    vi.spyOn(db, 'queryOne').mockImplementation(async (...args) => {
      const result = await originalQueryOne(...args);
      if (steerDuringQuery) {
        steerDuringQuery = false;
        mockState.invitationInput = { key: 'steered-handoff-2', ownerInput: false, accountScoped: true, boundary: 'runtime-1', permission };
      }
      return result;
    });
    await expectDenied('dm', 'OWNER_INPUT_REQUIRED');
    mockState.invitationInput = null;
    expect((await deliver('dm')).content).toEqual([{ type: 'text',
      text: JSON.stringify({ target_session_id: 'dm', messageId: 'bridge-guid', status: 'accepted_by_bridge' }) }]);
    expect(mockState.directSend).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await server?.close();
    mockState.invitationInput = null;
    mockState.invitationOwner = true;
    mockState.invitationSession = null;
    clearCurrentDbClient(db);
    await db.dispose();
    commitVolatileAppSession('signed-out');
    userData.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('forwards HostKeyAlias from remote SSH pool into isRemoteHostKeyKnown without leaking it in list_machines', async () => {
  const exec = vi.fn(async () => ({
    stdout: 'os=Linux\narch=x86_64\ncores=8\nMemTotal: 2048 kB\nMemAvailable: 1024 kB\nload=0.10\ndisk=200 100\n',
  }));
  const pool = {
    list: () => [
      {
        config: {
          id: 'cindy-studio',
          hostname: '203.0.113.7',
          port: 22,
          user: 'fixture',
          hostKeyAlias: 'cindy-device-fixture01',
        },
        status: 'ready',
      },
      {
        config: {
          id: 'plain-box',
          hostname: '203.0.113.8',
          port: 2222,
          user: 'fixture',
        },
        status: 'disconnected',
      },
    ],
    get: (id: string) => (id === 'cindy-studio' ? { exec } : undefined),
  };
  mockState.remoteSsh.getRemoteSshPoolHydrated.mockResolvedValue(pool);
  mockState.remoteSsh.remoteSshConfigProblem.mockReturnValue(null);
  mockState.remoteSsh.ensureRemoteHostReady.mockResolvedValue(undefined);
  mockState.remoteSsh.isRemoteHostKeyKnown.mockClear();
  mockState.remoteSsh.isRemoteHostKeyKnown.mockImplementation(
    async (_hostname: string, _port: number, hostKeyAlias?: string) => hostKeyAlias === 'cindy-device-fixture01',
  );

  createDesktopMcpProviders({
    botCapabilities,
    getMakerMemoryManager: vi.fn(),
    lspPool: {} as never,
    pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
    invokeRemote: vi.fn(),
    machineDirectory: {
      listDevices: async () => [],
      invokeStatus: async () => null,
    },
  });
  const xdtHelper = mockState.capturedProvidersConfig?.xdtHelper as {
    machines: {
      list: (input: { callerSessionId: string }) => Promise<{
        ok: boolean;
        machines?: { ssh: Array<Record<string, unknown>> };
      }>;
    };
  };

  const result = await xdtHelper.machines.list({ callerSessionId: 'owner-session' });
  expect(result.ok).toBe(true);
  expect(mockState.remoteSsh.isRemoteHostKeyKnown.mock.calls).toEqual([
    ['203.0.113.7', 22, 'cindy-device-fixture01'],
    ['203.0.113.8', 2222, undefined],
  ]);
  expect(result.machines?.ssh).toEqual([
    expect.objectContaining({ id: 'cindy-studio', availability: 'reachable', os: 'Linux', arch: 'x86_64' }),
    expect.objectContaining({ id: 'plain-box', availability: 'unverified', os: null, arch: null, status: null }),
  ]);
  for (const item of result.machines?.ssh ?? []) {
    expect('hostKeyAlias' in item).toBe(false);
  }
});

it('orca.readReport enforces collab service wrap, restricted-surface check, and account-switch guard', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-report-guard-'));
  const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
  const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
  try {
    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const orca = mockState.capturedProvidersConfig?.orca as {
      readReport: (params: { leadSessionId: string; reportId: string; offset: number }) => Promise<{
        ok: boolean;
        errorCode?: string;
        page?: Record<string, unknown>;
      }>;
    };

    mockState.collabService = null;
    expect(await orca.readReport({ leadSessionId: 'lead-1', reportId: 'r-1', offset: 0 })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });

    const readReport = vi.fn(async () => ({
      ok: true as const,
      page: { report_id: 'r-1', text: 'full', next_offset: null },
    }));
    mockState.collabService = { readReport };

    expect(await orca.readReport({ leadSessionId: 'lead-1', reportId: 'r-1', offset: 0 })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
    expect(readReport).not.toHaveBeenCalled();

    commitVolatileAppSession('cloud', 'test-owner');
    setCurrentDbClient(db, 'test-owner');
    await db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, source TEXT, remote_host_id TEXT)');
    await db.exec('CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, archived_at INTEGER)');
    await db.exec("INSERT INTO sessions VALUES ('lead-1','active','desktop',NULL)");

    expect(await orca.readReport({ leadSessionId: 'unknown-session', reportId: 'r-1', offset: 0 })).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(readReport).not.toHaveBeenCalled();

    expect(await orca.readReport({ leadSessionId: 'lead-1', reportId: 'r-1', offset: 0 })).toEqual({
      ok: true,
      page: { report_id: 'r-1', text: 'full', next_offset: null },
    });
    expect(readReport).toHaveBeenCalledWith({ leadSessionId: 'lead-1', reportId: 'r-1', offset: 0 });

    readReport.mockImplementationOnce(async () => {
      clearCurrentDbClient(db);
      return { ok: true as const, page: { report_id: 'r-1', text: 'stale', next_offset: null } };
    });
    expect(await orca.readReport({ leadSessionId: 'lead-1', reportId: 'r-1', offset: 0 })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
  } finally {
    mockState.collabService = null;
    clearCurrentDbClient(db);
    await db.dispose();
    commitVolatileAppSession('signed-out');
    userData.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('reads max delegation depth dynamically from agent resource settings for desktop creates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-breaker-'));
  let previous: string | null = null;
  try {
    previous = userDataPath.getUserDataDir();
  } catch {}
  userDataPath.configureUserDataDir(root);
  try {
    createDesktopMcpProviders({
      botCapabilities,
      getMakerMemoryManager: vi.fn(),
      lspPool: {} as never,
      pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
      invokeRemote: vi.fn(),
    });
    const readDepth = mockState.capturedBreakerConfig?.limits?.maxDelegationDepth;
    expect(typeof readDepth).toBe('function');
    const depth = readDepth as () => number;
    const settingsFile = path.join(root, 'agent-resource-settings.json');
    let stampSeconds = Math.floor(Date.now() / 1000) + 5;
    const writeSettings = (value: unknown) => {
      fs.writeFileSync(settingsFile, JSON.stringify(value));
      const stamp = new Date(stampSeconds++ * 1000);
      fs.utimesSync(settingsFile, stamp, stamp);
    };
    expect(depth()).toBe(4);
    writeSettings({ maxDelegationDepth: 7 });
    expect(depth()).toBe(7);
    writeSettings({ maxDelegationDepth: 0 });
    expect(depth()).toBe(0);
    writeSettings({ maxDelegationDepth: 'invalid' });
    expect(depth()).toBe(4);
  } finally {
    if (previous) userDataPath.configureUserDataDir(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('detects live WeChat companion turns in Desktop scheduler.isWechatCaller without vendorOptions', () => {
  createDesktopMcpProviders({
    botCapabilities,
    getMakerMemoryManager: vi.fn(),
    lspPool: {} as never,
    pluginRegistry: { isEnabled: () => true, getPlugins: () => [] } as never,
    invokeRemote: vi.fn(),
  });
  const scheduler = mockState.capturedProvidersConfig?.scheduler as
    | { isWechatCaller?: (ctx: { agentKind: string; workingDir: string; sessionId?: string; sessionInstanceId?: string }) => boolean }
    | undefined;
  expect(scheduler?.isWechatCaller).toBeTypeOf('function');
  const prevSession = mockState.invitationSession;
  mockState.invitationSession = { instanceId: 'inst-live', stablePermissionModeState: { mode: 'auto', generation: 1 } };
  const release = beginChannelToolScope({
    sessionId: 'canonical-bot',
    sessionInstanceId: 'inst-live',
    scope: {
      channel: 'wechat',
      botId: 'bot-1',
      laneUserId: 'wx-peer',
      chatId: 'wx-peer',
      chatKind: 'direct',
      requesterIsOwner: true,
      companion: true,
    },
  });
  try {
    expect(scheduler!.isWechatCaller!({
      agentKind: 'claude-code', workingDir: '/tmp', sessionId: 'canonical-bot', sessionInstanceId: 'inst-live',
    })).toBe(true);
    expect(scheduler!.isWechatCaller!({
      agentKind: 'claude-code', workingDir: '/tmp', sessionId: 'canonical-bot',
    })).toBe(true);
    expect(scheduler!.isWechatCaller!({
      agentKind: 'claude-code', workingDir: '/tmp', sessionId: 'canonical-bot', sessionInstanceId: 'inst-stale',
    })).toBe(false);
    release();
    expect(scheduler!.isWechatCaller!({
      agentKind: 'claude-code', workingDir: '/tmp', sessionId: 'canonical-bot', sessionInstanceId: 'inst-live',
    })).toBe(false);
  } finally {
    release();
    mockState.invitationSession = prevSession;
  }
});

it('attaches callerPluginProviderId in Desktop taskModelSnapshot only for active ACP sessions', async () => {
  const listAvailableModels = vi.fn(async () => ({
    ok: true as const,
    agentDeviceId: null,
    pluginEngines: [
      { providerId: 'acp-plugin:demo:engine', name: 'Demo', available: true, models: [{ id: 'default', label: 'Default' }] },
    ],
  }));
  mockState.collabService = createCollabService({ listAvailableModels });
  createDesktopMcpProviders({
    botCapabilities,
    getMakerMemoryManager: vi.fn(),
    lspPool: {} as never,
    pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
    invokeRemote: vi.fn(),
  });
  const helper = mockState.capturedProvidersConfig?.xdtHelper as XdtHelperMcpDeps;
  expect(helper.taskModelSnapshot).toBeTypeOf('function');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-task-model-snapshot-'));
  const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
  commitVolatileAppSession('cloud', 'test-owner');
  const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
  setCurrentDbClient(db, 'test-owner');
  const prevSession = mockState.invitationSession;
  const prevInput = mockState.invitationInput;
  mockState.invitationSession = { instanceId: 'inst-1', stablePermissionModeState: { mode: 'auto', generation: 1 } };
  mockState.invitationInput = {
    key: 'owner-input',
    boundary: 'inst-1:1',
    accountScoped: true,
    ownerInput: true,
    permission: { isCurrent: () => true, planModeEnabled: false, permissionMode: 'auto' },
  };
  try {
    await db.exec(
      'CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, permission_mode TEXT, plan_mode_enabled INTEGER, ' +
      'title TEXT, user_send_at INTEGER, working_dir TEXT, worktree_path TEXT, project_dir TEXT, workspace_kind TEXT, ' +
      'provider_id TEXT, cleared_at INTEGER, hidden_at INTEGER, archived_at INTEGER, remote_host_id TEXT, ' +
      'agent_device_id TEXT, orca_role TEXT, orca_remote_lead TEXT, agent_kind TEXT, source TEXT, ' +
      'side_chat_promoted INTEGER, model TEXT, effort TEXT, fast_mode TEXT, sdk_session_id TEXT, ' +
      'last_turn_ended_at INTEGER, active_turn_started_at INTEGER, context_tokens INTEGER, scheduled_model_baseline TEXT)',
    );
    await db.exec('CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER)');
    await db.exec(
      "INSERT INTO sessions(id, status, source, working_dir, agent_kind, provider_id, model) " +
      "VALUES ('acp-task','active','desktop','/repo','acp','acp-plugin:demo:engine','default'), " +
      "('codex-task','active','desktop','/repo','codex','openai','gpt-5')",
    );
    const acpSnapshot = await helper.taskModelSnapshot!(
      { agentKind: 'pi', workingDir: '/repo', sessionId: 'acp-task', sessionInstanceId: 'inst-1' },
      'local',
      'local',
    );
    expect(acpSnapshot).toMatchObject({
      ok: true,
      callerPluginProviderId: 'acp-plugin:demo:engine',
    });

    const codexSnapshot = await helper.taskModelSnapshot!(
      { agentKind: 'codex', workingDir: '/repo', sessionId: 'codex-task', sessionInstanceId: 'inst-1' },
      'local',
      'local',
    );
    expect(codexSnapshot).toMatchObject({ ok: true });
    expect('callerPluginProviderId' in codexSnapshot).toBe(false);
  } finally {
    mockState.invitationSession = prevSession;
    mockState.invitationInput = prevInput;
    clearCurrentDbClient(db);
    await db.dispose();
    commitVolatileAppSession('signed-out');
    userData.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('auto-inherits matching ACP engine on remote send_to_session create and falls back when unsupported or overridden', async () => {
  let supportsPlugin = true;
  let remoteEngines: Array<{
    providerId: string;
    name: string;
    available: boolean;
    models: Array<{ id: string; label: string; efforts?: string[] }>;
  }> = [
    {
      providerId: 'acp-plugin:_root__alpha:main',
      name: 'Alpha',
      available: true,
      models: [
        { id: 'default', label: 'Default' },
        { id: 'alpha-pro', label: 'Alpha Pro', efforts: ['low', 'high'] },
      ],
    },
  ];
  const listAvailableModels = vi.fn(async () => ({
    ok: true as const,
    agentDeviceId: null,
    pluginEngines: remoteEngines,
  }));
  const sentCreates: Array<Record<string, unknown>> = [];
  const invokeRemote = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
    const wire = args[0] as { action?: string; sessionId?: string; create?: Record<string, unknown> };
    if (wire.action === 'task-action-capability') {
      return {
        ok: true,
        result: {
          taskActionVersion: 1,
          taskActionLease: 1,
          ordinaryCreateVersion: 1,
          ordinaryCreateAutoTitle: 1,
          ...(supportsPlugin ? { ordinaryCreatePluginEngine: 1 } : {}),
        },
      };
    }
    sentCreates.push(wire.create ?? {});
    return {
      ok: true,
      result: {
        ok: true,
        agentKind: (wire.create?.agentKind as string) ?? 'codex',
        wakeKind: 'created',
        targetSessionId: wire.sessionId,
        targetTitle: 'Remote task',
        targetLastUserSendAt: null,
        workingDir: '/remote',
        model: (wire.create?.model as string) ?? 'remote-default',
        providerId: (wire.create?.providerId as string) ?? 'openai',
        effort: (wire.create?.effort as string) ?? null,
        fastMode: false,
      },
    };
  });
  mockState.collabService = createCollabService({ listAvailableModels });
  createDesktopMcpProviders({
    botCapabilities,
    getMakerMemoryManager: vi.fn(),
    lspPool: {} as never,
    pluginRegistry: { isEnabled: () => false, getPlugins: () => [] } as never,
    invokeRemote,
    historyRemote: {
      captureAccess: () => () => undefined,
      listDevices: vi.fn(async () => ({ devices: [] })),
    } as never,
  });
  const helper = mockState.capturedProvidersConfig?.xdtHelper as XdtHelperMcpDeps;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-remote-acp-inherit-'));
  const userData = vi.spyOn(userDataPath, 'getUserDataDir').mockReturnValue(root);
  commitVolatileAppSession('cloud', 'test-owner');
  const db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
  setCurrentDbClient(db, 'test-owner');
  try {
    await db.exec(
      'CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, permission_mode TEXT, plan_mode_enabled INTEGER, ' +
      'title TEXT, user_send_at INTEGER, working_dir TEXT, worktree_path TEXT, project_dir TEXT, workspace_kind TEXT, ' +
      'provider_id TEXT, cleared_at INTEGER, hidden_at INTEGER, archived_at INTEGER, remote_host_id TEXT, ' +
      'agent_device_id TEXT, orca_role TEXT, orca_remote_lead TEXT, agent_kind TEXT, source TEXT, ' +
      'side_chat_promoted INTEGER, model TEXT, effort TEXT, fast_mode TEXT, sdk_session_id TEXT, ' +
      'last_turn_ended_at INTEGER, active_turn_started_at INTEGER, context_tokens INTEGER, scheduled_model_baseline TEXT, ' +
      'created_by_session TEXT)',
    );
    await db.exec('CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER)');
    await db.exec('CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, display_name TEXT, status TEXT)');
    await db.exec(
      "INSERT INTO sessions(id, status, permission_mode, source, working_dir, agent_kind, provider_id, model, effort) " +
      "VALUES ('acp-parent','active','auto','desktop','/repo','acp','acp-plugin:_ns__local__alpha:main','alpha-pro','high')",
    );

    const inherited = await helper.sendToSession!({
      device: 'studio',
      dispatcherSessionId: 'acp-parent',
      message: 'Delegate remotely',
    });
    expect(inherited).toMatchObject({
      ok: true,
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'alpha-pro',
      effort: 'high',
    });
    expect(sentCreates.at(-1)).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'alpha-pro',
      effort: 'high',
    });

    listAvailableModels.mockClear();
    const overridden = await helper.sendToSession!({
      device: 'studio',
      dispatcherSessionId: 'acp-parent',
      message: 'Use explicit built-in',
      agentKind: 'codex',
      model: 'gpt-5',
    });
    expect(overridden).toMatchObject({ ok: true, agentKind: 'codex', model: 'gpt-5' });
    expect(listAvailableModels).not.toHaveBeenCalled();

    supportsPlugin = false;
    const legacy = await helper.sendToSession!({
      device: 'studio',
      dispatcherSessionId: 'acp-parent',
      message: 'Legacy destination',
    });
    expect(legacy).toMatchObject({ ok: true, agentKind: 'codex', model: 'remote-default' });
    expect(listAvailableModels).not.toHaveBeenCalled();

    supportsPlugin = true;
    remoteEngines = [];
    const missing = await helper.sendToSession!({
      device: 'studio',
      dispatcherSessionId: 'acp-parent',
      message: 'Engine missing on destination',
    });
    expect(missing).toMatchObject({ ok: true, agentKind: 'codex', model: 'remote-default' });
    expect(sentCreates.at(-1)?.agentKind).toBeUndefined();
  } finally {
    clearCurrentDbClient(db);
    await db.dispose();
    commitVolatileAppSession('signed-out');
    userData.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
