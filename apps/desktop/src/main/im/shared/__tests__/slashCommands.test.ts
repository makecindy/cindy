import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sendMarkdownText: vi.fn(),
  sendInteractiveCard: vi.fn(),
  resetSessionToDefaults: vi.fn(),
  listProviders: vi.fn(),
  getModelVisibilityOverride: vi.fn(),
  waitForModelVisibilityMirror: vi.fn(async (): Promise<void> => undefined),
  getSessionProvider: vi.fn(),
  getMaker: vi.fn(),
  executeDetach: vi.fn(),
  readRemotePluginEngines: vi.fn(),
  listPluginEngineViews: vi.fn((): unknown[] => []),
  listPluginEngineViewsForAdmission: vi.fn(async (): Promise<unknown[]> => []),
}));
vi.mock('../../../remote-agent/controller/deviceCatalog.desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../remote-agent/controller/deviceCatalog.desktop.js')>()),
  readRemotePluginEngines: mocks.readRemotePluginEngines,
}));
vi.mock('../../../maker-ipc/pluginEnginesIpc', () => ({
  listPluginEngineViews: mocks.listPluginEngineViews,
  listPluginEngineViewsForAdmission: mocks.listPluginEngineViewsForAdmission,
}));

vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));
vi.mock('../../../maker-host/model-visibility-mirror', () => ({
  getModelVisibilityOverride: mocks.getModelVisibilityOverride,
  waitForModelVisibilityMirror: mocks.waitForModelVisibilityMirror,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  getSessionProvider: mocks.getSessionProvider,
}));
vi.mock('../sessionRepo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sessionRepo')>()),
  resetSessionToDefaults: mocks.resetSessionToDefaults,
}));
vi.mock('../../binding', () => ({
  bindingStore: {
    get: vi.fn(),
    detach: vi.fn(),
    applyPersistedDetach: vi.fn(),
    listByIdentity: vi.fn(() => []),
  },
  executeDetach: mocks.executeDetach,
}));
vi.mock('../controlProjects', () => ({
  listProjectsForControl: vi.fn(async () => []),
  readSessionTitle: vi.fn(async () => null),
}));
vi.mock('../controlFlow', () => ({
  startThreadControlFlow: vi.fn(),
}));
vi.mock('../controlState', () => ({
  enterControl: vi.fn(),
}));

import type { ChannelIM, TextChannelIM } from '@cindy/im';

import { ui } from '../../feishu/uiText';
import { ui as telegramUi } from '../../telegram/uiText';
import { ui as wecomUi } from '../../wecom/uiText';
import { companionManagedCommandFallback } from '../botCommands';
import { createSlashHandlers } from '../slashCommands';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImSessionRepo, ImSessionRow } from '../sessionRepo';
import type { ImTurnRunner } from '../turnRunner';
import type { ImChannelAdapter } from '../types';

import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import { readDeviceProviderViews } from '../../../remote-agent/controller/deviceCatalog';

bindImRuntimeFixture({
  maker: mocks.getMaker,
  listProviders: mocks.listProviders,
  listPluginEngineViews: mocks.listPluginEngineViews as never,
  listPluginEngineViewsForAdmission: mocks.listPluginEngineViewsForAdmission as never,
  readRemotePluginEngines: mocks.readRemotePluginEngines,
  readRemoteProviderViews: async deviceId => readDeviceProviderViews((await import('../../../device-link')).remoteBackgroundInvoke, deviceId),
});

const defaultRow: ImSessionRow = {
  id: 'feishu-session',
  agentKind: 'claude-code',
  workingDir: 'F:\\XDMaker',
  model: 'claude-opus-4-8',
  effort: 'xhigh',
  permissionMode: 'auto',
  fastMode: false,
  sdkSessionId: null,
  providerId: null,
};

function makeRepo(overrides: Partial<ImSessionRepo> = {}): ImSessionRepo {
  return {
    sessionIdFor: vi.fn(() => 'feishu-session'),
    findActiveSession: vi.fn(async () => defaultRow),
    peekSession: vi.fn(async () => defaultRow),
    peekSessionById: vi.fn(async () => null),
    prepareNewSession: vi.fn(async () => defaultRow),
    createSession: vi.fn(async () => defaultRow),
    createFreshSession: vi.fn(async () => ({ current: defaultRow, previous: defaultRow })),
    getDefaultEffortFor: vi.fn(() => 'high' as const),
    ...overrides,
  };
}

function makeTurnRunner(overrides: Partial<ImTurnRunner> = {}): ImTurnRunner {
  return {
    runAgentTurn: vi.fn(),
    resolveRouteTarget: vi.fn(async () => ({ row: defaultRow, attached: false })),
    hasAuthForRoute: vi.fn(async () => true),
    prewireAttachedSession: vi.fn(),
    detachFromSession: vi.fn(),
    disposeAllSessions: vi.fn(),
    disposeOneSession: vi.fn(),
    getMakerSessionById: vi.fn(() => null),
    getPermissionModes: vi.fn(async () => [
      { id: 'auto', displayName: 'Auto', description: 'Safe default' },
    ]),
    changePermissionMode: vi.fn(),
    ...overrides,
  } as unknown as ImTurnRunner;
}

function makeHarness(
  args: {
    repo?: ImSessionRepo;
    turnRunner?: ImTurnRunner;
    adapterOverrides?: Partial<ImChannelAdapter>;
  } = {},
) {
  const adapter: ImChannelAdapter = {
    channel: 'feishu',
    im: {
      sendMarkdownText: mocks.sendMarkdownText,
      sendInteractiveCard: mocks.sendInteractiveCard,
    } as unknown as ChannelIM,
    output: {
      kind: 'rich-card',
      im: {
        sendMarkdownText: mocks.sendMarkdownText,
        sendInteractiveCard: mocks.sendInteractiveCard,
      } as unknown as ChannelIM,
    },
    config: {
      agentKind: 'claude-code',
      defaultModel: 'claude-opus-4-8',
      defaultPermissionMode: 'auto',
    },
    ui,
    sessions: {
      source: 'feishu',
      sessionIdFor: () => 'feishu-session',
      defaultTitle: () => 'Feishu',
      ensureWorkingDir: () => 'F:\\XDMaker',
      extraInsertColumns: () => ({}),
    },
    processingEmoji: 'SMUG',
    buildVendorOptions: () => ({}),
    ...args.adapterOverrides,
  };
  const cards = {
    buildModelPickerCard: vi.fn(() => ({ card: 'model' })),
    buildPermissionModePickerCard: vi.fn(() => ({ card: 'permission' })),
    buildControlPickerCard: vi.fn(),
    buildProjectPickerCard: vi.fn(() => ({ card: 'project' })),
  } as unknown as ImCardBuilders;
  const repo = args.repo ?? makeRepo();
  const turnRunner = args.turnRunner ?? makeTurnRunner();
  const handlers = createSlashHandlers(adapter, repo, cards, turnRunner);
  return { handlers, repo, turnRunner, cards };
}


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('IM slash commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendMarkdownText.mockResolvedValue(undefined);
    mocks.sendInteractiveCard.mockResolvedValue({ messageId: 'card-1' });
    mocks.listProviders.mockResolvedValue([]);
    mocks.getMaker.mockReturnValue({
      getCapabilities: () => ({
        permissionModes: [{ id: 'auto', displayName: 'Auto', description: 'Safe default' }],
      }),
    });
    mocks.executeDetach.mockResolvedValue({ wasAttached: false, targetSessionId: null });
  });

  it.each(['/model', '/permission'])('targets the topic task for %s and returns its card in that topic', async (command) => {
    const { handlers, turnRunner } = makeHarness();
    await handlers.handleSlashCommand(command, { botContextId: 'bot', userId: 'owner', scopeKey: 'topic' });
    expect(turnRunner.resolveRouteTarget).toHaveBeenCalledWith('bot', 'owner', 'topic');
    expect(mocks.sendInteractiveCard).toHaveBeenCalledWith('owner', expect.anything(), { threadTs: 'topic' });
  });

  it('keeps the /ctr picker in the direct chat whose control binding it changes', async () => {
    const { handlers } = makeHarness();
    await handlers.handleSlashCommand('/ctr', { botContextId: 'bot', userId: 'owner', scopeKey: 'topic' });
    expect(mocks.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(mocks.sendInteractiveCard.mock.calls[0]?.[2]?.threadTs).toBeUndefined();
  });

  it('rotates and creates a fresh task only for the originating topic on /new', async () => {
    const rotateCompanionLane = vi.fn(async () => 'unbound' as const);
    const turnRunner = makeTurnRunner({ rotateCompanionLane });
    const { handlers, repo } = makeHarness({ turnRunner });
    await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'owner', scopeKey: 'topic' });
    expect(rotateCompanionLane).toHaveBeenCalledWith('bot', 'owner', 'topic');
    expect(repo.prepareNewSession).toHaveBeenCalledWith('bot', 'owner', 'topic');
    expect(repo.createFreshSession).toHaveBeenCalledWith('bot', 'owner', 'topic', defaultRow, null);
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('owner', ui.slash.new, { threadTs: 'topic' });
  });

  it('cancels pending inputs before rotating an authorized conversation', async () => {
    const { handlers, repo } = makeHarness();
    const cancelPendingInputs = vi.fn(async () => 2);
    await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'owner', cancelPendingInputs });
    expect(cancelPendingInputs).toHaveBeenCalledOnce();
    expect(cancelPendingInputs.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(repo.createFreshSession!).mock.invocationCallOrder[0]);
  });

  it('keeps pending inputs if conversation reset is not authorized', async () => {
    const { handlers, repo } = makeHarness({ turnRunner: makeTurnRunner({ hasAuthForRoute: vi.fn(async () => false) }) });
    const cancelPendingInputs = vi.fn(async () => 2);
    await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'owner', cancelPendingInputs });
    expect(cancelPendingInputs).not.toHaveBeenCalled();
    expect(repo.createFreshSession).not.toHaveBeenCalled();
  });

  it('does not rotate a conversation when pending-input cancellation fails', async () => {
    const { handlers, repo } = makeHarness();
    const cancelPendingInputs = vi.fn(async (): Promise<number> => { throw new Error('inbox unavailable'); });
    await expect(handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'owner', cancelPendingInputs })).rejects.toThrow('inbox unavailable');
    expect(repo.createFreshSession).not.toHaveBeenCalled();
  });

  it('stops only the originating topic for /stop', async () => {
    const stopActiveTurn = vi.fn(async () => ({ stopped: true, droppedQueued: 0 }));
    const { handlers } = makeHarness({ turnRunner: makeTurnRunner({ stopActiveTurn }) });
    await handlers.handleSlashCommand('/stop', { botContextId: 'bot', userId: 'owner', scopeKey: 'topic' });
    expect(stopActiveTurn).toHaveBeenCalledWith({ botContextId: 'bot', userId: 'owner', scopeKey: 'topic' });
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('owner', ui.agent.stopDone(0), { threadTs: 'topic' });
  });

  it('does not create or reset a session when /new defaults are unauthenticated', async () => {
    const repo = makeRepo({
      findActiveSession: vi.fn(async () => defaultRow),
      prepareNewSession: vi.fn(async () => ({ ...defaultRow, model: 'codex/gpt-5.5' })),
      createSession: vi.fn(async () => defaultRow),
    });
    const turnRunner = makeTurnRunner({
      hasAuthForRoute: vi.fn(async () => false),
    });
    const { handlers } = makeHarness({ repo, turnRunner });

    await handlers.handleSlashCommand('/new', {
      botContextId: 'bot',
      userId: 'ou_user',
    });

    expect(repo.createSession).not.toHaveBeenCalled();
    expect(mocks.resetSessionToDefaults).not.toHaveBeenCalled();
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.agent.apiKeyMissing);
  });

  it('首条 slash 带 consumePendingOpener: 首个文本回复 patch 开场白卡, 不另发', async () => {
    const { handlers } = makeHarness();
    const withMarkdown = vi.fn(async () => true);
    const withCard = vi.fn(async () => true);

    const handled = await handlers.handleSlashCommand('/help', {
      botContextId: 'bot',
      userId: 'ou_user',
      consumePendingOpener: { withMarkdown, withCard },
    });

    expect(handled).toBe(true);
    expect(withMarkdown).toHaveBeenCalledWith('ou_user', ui.slash.help);
    expect(mocks.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('首条 slash 消费失败时回落正常发送', async () => {
    const { handlers } = makeHarness();
    const withMarkdown = vi.fn(async () => false);

    const handled = await handlers.handleSlashCommand('/help', {
      botContextId: 'bot',
      userId: 'ou_user',
      consumePendingOpener: { withMarkdown, withCard: vi.fn(async () => false) },
    });

    expect(handled).toBe(true);
    expect(withMarkdown).toHaveBeenCalledTimes(1);
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.help);
  });

  it('opener patch 失败时回落正常发送(用户仍收到回复)', async () => {
    const { handlers } = makeHarness();
    const withMarkdown = vi.fn(async () => {
      throw new Error('patch failed');
    });

    const handled = await handlers.handleSlashCommand('/help', {
      botContextId: 'bot',
      userId: 'ou_user',
      consumePendingOpener: { withMarkdown, withCard: vi.fn(async () => false) },
    });

    expect(handled).toBe(true);
    expect(withMarkdown).toHaveBeenCalledTimes(1);
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.help);
  });

  it('opener 卡片替换失败时回落正常发卡', async () => {
    const { handlers } = makeHarness();
    const withCard = vi.fn(async () => {
      throw new Error('patch failed');
    });

    const handled = await handlers.handleSlashCommand('/ctr', {
      botContextId: 'bot',
      userId: 'ou_user',
      consumePendingOpener: { withMarkdown: vi.fn(async () => false), withCard },
    });

    expect(handled).toBe(true);
    expect(withCard).toHaveBeenCalledTimes(1);
    expect(mocks.sendInteractiveCard).toHaveBeenCalled();
  });

  it.each(['/ctr', '/exctr', '/session', '/project', '/workspace'])(
    '公共对话(服务器频道)里 %s 不接入本机任务，私聊同一命令不受影响',
    async (command) => {
      const { enterControl } = await import('../controlState');
      const { handlers } = makeHarness({
        adapterOverrides: {
          blocksLocalTaskAccess: (userId) => userId.startsWith('g/'),
          ui: { ...ui, slash: { ...ui.slash, localTaskAccessUnavailable: (cmd) => `blocked ${cmd}` } },
        },
      });

      await handlers.handleSlashCommand(command, { botContextId: 'bot', userId: 'g/1/2' });

      expect(enterControl).not.toHaveBeenCalled();
      expect(mocks.sendInteractiveCard).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('g/1/2', expect.stringContaining('blocked'));
    },
  );

  it('私聊 /ctr 在声明了 blocksLocalTaskAccess 的渠道里照常发卡', async () => {
    const { enterControl } = await import('../controlState');
    const { handlers } = makeHarness({
      adapterOverrides: { blocksLocalTaskAccess: (userId) => userId.startsWith('g/') },
    });

    await handlers.handleSlashCommand('/ctr', SLASH_CTX);

    expect(enterControl).toHaveBeenCalledWith('bot', 'ou_user');
  });

  it('/ctr 发卡失败时不 enterControl(用户不会被锁死)', async () => {
    const { enterControl } = await import('../controlState');
    mocks.sendInteractiveCard.mockRejectedValueOnce(new Error('send failed'));
    const { handlers } = makeHarness();

    await handlers.handleSlashCommand('/ctr', SLASH_CTX);

    expect(enterControl).not.toHaveBeenCalled();
  });

  it('/ctr 发卡成功才 enterControl', async () => {
    const { enterControl } = await import('../controlState');
    const { handlers } = makeHarness();

    await handlers.handleSlashCommand('/ctr', SLASH_CTX);

    expect(enterControl).toHaveBeenCalledWith('bot', 'ou_user');
  });

  it('explains the persisted provider when /new defaults are unauthenticated', async () => {
    const prepared = { ...defaultRow, agentKind: 'codex' as const, model: 'gpt-5.5' };
    const repo = makeRepo({ prepareNewSession: vi.fn(async () => prepared) });
    const turnRunner = makeTurnRunner({
      getAuthStatusForRoute: vi.fn(async () => ({
        ok: false,
        missing: 'provider-key' as const,
        providerId: 'custom-openai',
        providerLabel: '我的 OpenAI',
      })),
    });
    const { handlers } = makeHarness({ repo, turnRunner });

    await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'ou_user' });

    expect(mocks.sendMarkdownText).toHaveBeenCalledWith(
      'ou_user',
      ui.agent.authMissing?.({
        agentKind: 'codex',
        model: 'gpt-5.5',
        providerId: 'custom-openai',
        providerLabel: '我的 OpenAI',
        missing: 'provider-key',
      }),
    );
    expect(mocks.resetSessionToDefaults).not.toHaveBeenCalled();
  });

  it('creates a distinct Telegram task from the current Pi, Grok, provider, and Full access defaults after /new', async () => {
    const { bindingStore } = await import('../../binding');
    vi.mocked(bindingStore.get).mockReturnValueOnce('attached-desktop-task');
    vi.mocked(bindingStore.applyPersistedDetach).mockResolvedValueOnce(true);
    const prepared = {
      ...defaultRow,
      agentKind: 'pi' as const,
      model: 'grok-4.6',
      providerId: 'xai',
      permissionMode: 'bypassPermissions' as const,
    };
    const fresh = { ...prepared, id: 'telegram-new-task' };
    const createFreshSession = vi.fn(async () => ({ current: fresh, previous: defaultRow }));
    const repo = makeRepo({
      prepareNewSession: vi.fn(async () => prepared),
      createFreshSession,
    });
    const { handlers, turnRunner } = makeHarness({
      repo,
      adapterOverrides: {
        channel: 'telegram',
        sessions: {
          source: 'telegram',
          sessionIdFor: () => 'telegram-legacy-task',
          createTaskOnNew: true,
          defaultTitle: () => 'Telegram',
          ensureWorkingDir: () => '/tmp/telegram',
          extraInsertColumns: () => ({}),
        },
      },
    });

    await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'ou_user' });

    const identity = { channel: 'telegram', botContextId: 'bot', userId: 'ou_user' };
    expect(createFreshSession).toHaveBeenCalledWith(
      'bot',
      'ou_user',
      undefined,
      prepared,
      { identity, targetSessionId: 'attached-desktop-task' },
    );
    expect(createFreshSession.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(bindingStore.applyPersistedDetach).mock.invocationCallOrder[0]!,
    );
    expect(bindingStore.applyPersistedDetach).toHaveBeenCalledWith(
      identity,
      'attached-desktop-task',
    );
    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(mocks.resetSessionToDefaults).not.toHaveBeenCalled();
    expect(turnRunner.disposeOneSession).toHaveBeenCalledWith(defaultRow.id);
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.new);
  });

  it('keeps /ctr attached when Telegram task rotation fails', async () => {
    const createFreshSession = vi.fn(async () => {
      throw new Error('db unavailable');
    });
    const repo = makeRepo({ createFreshSession });
    const { handlers } = makeHarness({
      repo,
      adapterOverrides: {
        channel: 'telegram',
        sessions: {
          source: 'telegram',
          sessionIdFor: () => 'telegram-legacy-task',
          createTaskOnNew: true,
          defaultTitle: () => 'Telegram',
          ensureWorkingDir: () => '/tmp/telegram',
          extraInsertColumns: () => ({}),
        },
      },
    });

    await expect(
      handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'ou_user' }),
    ).rejects.toThrow('db unavailable');
    expect(mocks.executeDetach).not.toHaveBeenCalled();
    const { bindingStore } = await import('../../binding');
    expect(bindingStore.applyPersistedDetach).not.toHaveBeenCalled();
  });

  it('does not send /model picker when creating the target session would fail auth', async () => {
    const turnRunner = makeTurnRunner({
      resolveRouteTarget: vi.fn(async () => null),
    });
    const { handlers, cards } = makeHarness({ turnRunner });

    await handlers.handleSlashCommand('/model', {
      botContextId: 'bot',
      userId: 'ou_user',
    });

    expect(cards.buildModelPickerCard).not.toHaveBeenCalled();
    expect(mocks.sendInteractiveCard).not.toHaveBeenCalled();
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.agent.apiKeyMissing);
  });

  it('lists a remote plugin engine’s models from the computer it runs on', async () => {
    const engine = { providerId: 'acp-plugin:agy:agy', name: 'Antigravity', models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }] };
    mocks.readRemotePluginEngines.mockResolvedValueOnce([engine]);
    mocks.listPluginEngineViews.mockReturnValue([{ ...engine, models: [{ id: 'local-only', displayName: 'Local' }] }]);
    const row = { ...defaultRow, agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', agentDeviceId: 'studio' };
    const turnRunner = makeTurnRunner({ resolveRouteTarget: vi.fn(async () => ({ row, attached: false })) as never });
    const { handlers, cards } = makeHarness({ turnRunner });
    await handlers.handleSlashCommand('/model', { botContextId: 'bot', userId: 'ou_user' });
    expect(mocks.readRemotePluginEngines).toHaveBeenCalledWith('studio', true);
    expect(mocks.listPluginEngineViews).not.toHaveBeenCalled();
    expect(cards.buildModelPickerCard).toHaveBeenCalledWith(expect.objectContaining({
      currentProviderId: 'acp-plugin:agy:agy',
      sections: [expect.objectContaining({ models: [expect.objectContaining({ id: 'gemini-3-pro' })] })],
    }));
  });

  it('refreshes an expired local plugin engine catalog before listing models', async () => {
    const engine = { providerId: 'acp-plugin:agy:agy', name: 'Antigravity', models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }] };
    mocks.listPluginEngineViews.mockReturnValue([{ ...engine, models: [] }]);
    mocks.listPluginEngineViewsForAdmission.mockResolvedValueOnce([engine]);
    const row = { ...defaultRow, agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' };
    const turnRunner = makeTurnRunner({ resolveRouteTarget: vi.fn(async () => ({ row, attached: false })) as never });
    const { handlers, cards } = makeHarness({ turnRunner });
    await handlers.handleSlashCommand('/model', { botContextId: 'bot', userId: 'ou_user' });
    expect(mocks.listPluginEngineViewsForAdmission).toHaveBeenCalledWith({ selection: 'all', providerId: 'acp-plugin:agy:agy' });
    expect(cards.buildModelPickerCard).toHaveBeenCalledWith(expect.objectContaining({
      currentProviderId: 'acp-plugin:agy:agy',
      sections: [expect.objectContaining({ models: [expect.objectContaining({ id: 'gemini-3-pro' })] })],
    }));
  });

  it('waits for model preferences before constructing the IM picker', async () => {
    let release!: () => void;
    mocks.waitForModelVisibilityMirror.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const { handlers, cards } = makeHarness();
    const pending = handlers.handleSlashCommand('/model', { botContextId: 'bot', userId: 'ou_user' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(cards.buildModelPickerCard).not.toHaveBeenCalled();
    release();
    await pending;
    expect(cards.buildModelPickerCard).toHaveBeenCalledOnce();
  });

  it('does not send /permission picker when creating the target session would fail auth', async () => {
    const turnRunner = makeTurnRunner({
      resolveRouteTarget: vi.fn(async () => null),
    });
    const { handlers, cards } = makeHarness({ turnRunner });

    await handlers.handleSlashCommand('/permission', {
      botContextId: 'bot',
      userId: 'ou_user',
    });

    expect(cards.buildPermissionModePickerCard).not.toHaveBeenCalled();
    expect(mocks.sendInteractiveCard).not.toHaveBeenCalled();
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.agent.apiKeyMissing);
  });

  describe('connection handed to a companion bot', () => {
    it('/new in a group rotates the bot lane instead of creating a channel task', async () => {
      const repo = makeRepo();
      const rotateCompanionLane = vi.fn(async () => 'rotated' as const);
      const turnRunner = makeTurnRunner({ rotateCompanionLane } as Partial<ImTurnRunner>);
      const { handlers } = makeHarness({ repo, turnRunner });

      await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'g/oc_chat' });

      expect(rotateCompanionLane).toHaveBeenCalledWith('bot', 'g/oc_chat');
      expect(repo.prepareNewSession).not.toHaveBeenCalled();
      expect(repo.createSession).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('g/oc_chat', ui.slash.companionLaneNew);
    });

    it('/new in the owner DM keeps the bot’s main conversation and explains why', async () => {
      const repo = makeRepo();
      const turnRunner = makeTurnRunner({
        rotateCompanionLane: vi.fn(async () => 'owner-dm' as const),
      } as Partial<ImTurnRunner>);
      const { handlers } = makeHarness({ repo, turnRunner });

      await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'ou_user' });

      expect(repo.prepareNewSession).not.toHaveBeenCalled();
      expect(mocks.resetSessionToDefaults).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.companionDmNew);
    });

    it('/new answers with the companion notice and creates nothing when the bot is unavailable', async () => {
      const repo = makeRepo();
      const turnRunner = makeTurnRunner({
        rotateCompanionLane: vi.fn(async () => ({ unavailable: 'companion paused notice' })),
      } as Partial<ImTurnRunner>);
      const { handlers } = makeHarness({ repo, turnRunner });

      await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'g/oc_chat' });

      expect(repo.prepareNewSession).not.toHaveBeenCalled();
      expect(repo.createSession).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('g/oc_chat', 'companion paused notice');
    });

    it('/new falls back to the channel’s own behaviour when the connection is not handed over', async () => {
      const repo = makeRepo();
      const turnRunner = makeTurnRunner({
        rotateCompanionLane: vi.fn(async () => 'unbound' as const),
      } as Partial<ImTurnRunner>);
      const { handlers } = makeHarness({ repo, turnRunner });

      await handlers.handleSlashCommand('/new', { botContextId: 'bot', userId: 'ou_user' });

      expect(repo.prepareNewSession).toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.new);
    });

    it.each(['/model', '/permission', '/project'])('%s points to the bot settings instead of changing the bot task', async (cmd) => {
      const turnRunner = makeTurnRunner({
        companionBotIdFor: vi.fn(() => 'bot-mimi'),
      } as Partial<ImTurnRunner>);
      const { handlers, cards } = makeHarness({ turnRunner, adapterOverrides: { projectSwitching: true } });

      await handlers.handleSlashCommand(cmd, { botContextId: 'bot', userId: 'ou_user' });

      expect(turnRunner.resolveRouteTarget).not.toHaveBeenCalled();
      expect(cards.buildModelPickerCard).not.toHaveBeenCalled();
      expect(mocks.sendInteractiveCard).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.companionManagedCommand);
    });
  });

  it('/stop 与 !stop 同语义 — 中止当前 turn 并回执', async () => {
    const stopActiveTurn = vi.fn(async () => ({ stopped: true, droppedQueued: 2 }));
    const turnRunner = makeTurnRunner({ stopActiveTurn } as Partial<ImTurnRunner>);
    const { handlers } = makeHarness({ turnRunner });

    await handlers.handleSlashCommand('/stop', { botContextId: 'bot', userId: 'ou_user' });

    expect(stopActiveTurn).toHaveBeenCalledWith({ botContextId: 'bot', userId: 'ou_user' });
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.agent.stopDone(2));
  });

  it('/exitctr 隐藏别名与 /exctr 同路径 — 归一化后仍走 executeDetach', async () => {
    const { executeDetach } = await import('../../binding');
    vi.mocked(executeDetach).mockResolvedValue({ wasAttached: true } as never);
    const { handlers } = makeHarness();

    await handlers.handleSlashCommand('/exitctr', { botContextId: 'bot', userId: 'ou_user' });

    expect(executeDetach).toHaveBeenCalledWith(
      { channel: 'feishu', botContextId: 'bot', userId: 'ou_user' },
      'feishu-slash',
    );
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', ui.slash.detachedBySlash);
  });

  it('/start 有欢迎语的渠道回欢迎语, 否则回未知命令', async () => {
    const { handlers } = makeHarness({
      adapterOverrides: {
        ui: { ...ui, slash: { ...ui.slash, start: 'WELCOME' } },
      } as Partial<ImChannelAdapter>,
    });
    await handlers.handleSlashCommand('/start', { botContextId: 'bot', userId: 'ou_user' });
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', 'WELCOME');

    vi.clearAllMocks();
    mocks.sendMarkdownText.mockResolvedValue(undefined);
    const { handlers: plain } = makeHarness();
    await plain.handleSlashCommand('/start', { botContextId: 'bot', userId: 'ou_user' });
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith(
      'ou_user',
      ui.slash.unknownCommand('/start'),
    );
  });

  it('keeps card-only commands unsupported but exposes /permission on a text channel', async () => {
    const textIm = {
      sendMarkdownText: mocks.sendMarkdownText,
    } as unknown as TextChannelIM;
    const turnRunner = makeTurnRunner();
    const { handlers } = makeHarness({
      turnRunner,
      adapterOverrides: {
        channel: 'wecom',
        im: textIm,
        output: {
          kind: 'chunked-text',
          im: textIm,
          commitFinal: vi.fn(),
        },
      },
    });

    for (const command of ['/model', '/ctr', '/session', '/permission']) {
      await handlers.handleSlashCommand(command, {
        botContextId: 'bot',
        userId: 'owner',
      });
    }

    expect(mocks.sendInteractiveCard).not.toHaveBeenCalled();
    expect(turnRunner.resolveRouteTarget).toHaveBeenCalledOnce();
    expect(mocks.sendMarkdownText.mock.calls.slice(0, 3).map(([, text]) => text)).toEqual(
      ['/model', '/ctr', '/session'].map((command) => ui.slash.unknownCommand(command)),
    );
    expect(mocks.sendMarkdownText.mock.calls[3]?.[1]).toContain('/permission auto');
  });

  it.each([
    ['WeCom pack', wecomUi, () => wecomUi.slash.companionManagedCommand],
    ['a pack without the hint', { ...wecomUi, slash: { ...wecomUi.slash, companionManagedCommand: undefined } }, () => companionManagedCommandFallback()],
  ])('intercepts /permission on a WeCom companion lane (%s)', async (_label, packUi, expectedText) => {
    const expected = expectedText();
    const textIm = { sendMarkdownText: mocks.sendMarkdownText } as unknown as TextChannelIM;
    const changePermissionMode = vi.fn();
    const turnRunner = makeTurnRunner({
      changePermissionMode,
      companionBotIdFor: vi.fn(() => 'bot-mimi'),
    } as Partial<ImTurnRunner>);
    const { handlers } = makeHarness({
      turnRunner,
      adapterOverrides: {
        channel: 'wecom',
        ui: packUi,
        im: textIm,
        output: { kind: 'chunked-text', im: textIm, commitFinal: vi.fn() },
      },
    });

    expect(await handlers.handleSlashCommand('/permission bypass', { botContextId: 'bot', userId: 'owner' })).toBe(true);

    expect(expected).toBeTruthy();
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith('owner', expected);
    expect(changePermissionMode).not.toHaveBeenCalled();
    expect(turnRunner.resolveRouteTarget).not.toHaveBeenCalled();
  });

  it('requires text-channel Full Access to pass through the shared confirmation flow', async () => {
    const textIm = { sendMarkdownText: mocks.sendMarkdownText } as unknown as TextChannelIM;
    const changePermissionMode = vi.fn(async () => ({
      kind: 'confirmation-required' as const,
      mode: 'bypassPermissions' as const,
      label: 'Full Access',
    }));
    const turnRunner = makeTurnRunner({
      getPermissionModes: vi.fn(async () => [
        { id: 'auto' as const, displayName: 'Auto' },
        { id: 'bypassPermissions' as const, displayName: 'Full Access' },
      ]),
      changePermissionMode,
    });
    const { handlers } = makeHarness({
      turnRunner,
      adapterOverrides: {
        channel: 'wecom',
        im: textIm,
        output: { kind: 'chunked-text', im: textIm, commitFinal: vi.fn() },
      },
    });

    await handlers.handleSlashCommand('/permission bypass', {
      botContextId: 'bot',
      userId: 'owner',
    });

    expect(changePermissionMode).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'feishu-session',
        mode: 'bypassPermissions',
        confirmedFullAccess: false,
      }),
    );
    expect(mocks.sendMarkdownText).toHaveBeenCalledWith(
      'owner',
      expect.stringContaining('/permission bypassPermissions confirm'),
    );
  });

  it('text-only channels explain and skip slash commands that require cards', async () => {
    const unsupported = (cmd: string) => `unsupported:${cmd}`;
    const outputIm = {
      sendMarkdownText: mocks.sendMarkdownText,
    } as unknown as TextChannelIM;
    const { handlers, cards, turnRunner } = makeHarness({
      adapterOverrides: {
        output: {
          kind: 'chunked-text',
          im: outputIm,
          commitFinal: vi.fn(),
        },
        ui: {
          ...ui,
          slash: { ...ui.slash, interactiveCommandUnsupported: unsupported },
        },
      },
    });

    for (const cmd of ['/model', '/permission', '/ctr', '/session', '/project']) {
      await handlers.handleSlashCommand(cmd, {
        botContextId: 'bot',
        userId: 'ou_user',
      });
    }

    expect(mocks.sendMarkdownText.mock.calls).toEqual(
      ['/model', '/permission', '/ctr', '/session', '/project'].map((cmd) => [
        'ou_user',
        unsupported(cmd),
      ]),
    );
    expect(mocks.sendInteractiveCard).not.toHaveBeenCalled();
    expect(cards.buildModelPickerCard).not.toHaveBeenCalled();
    expect(cards.buildPermissionModePickerCard).not.toHaveBeenCalled();
    expect(cards.buildControlPickerCard).not.toHaveBeenCalled();
    expect(cards.buildProjectPickerCard).not.toHaveBeenCalled();
    expect(turnRunner.resolveRouteTarget).not.toHaveBeenCalled();
  });

  const SLASH_CTX = { botContextId: 'bot', userId: 'ou_user' };

  describe('/settings', () => {
    it('Telegram: 按官方 bot 的同一结构给出五项配置', async () => {
      const repo = makeRepo({
        peekSession: vi.fn(async () => ({ ...defaultRow, workingDir: 'D:\\work\\XDMaker' })),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      expect(await handlers.handleSlashCommand('/settings', SLASH_CTX)).toBe(true);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：XDMaker');
      expect(text).toContain('Agent：claude-code');
      expect(text).toContain('模型：claude-opus-4-8');
      expect(text).toContain('推理强度：xhigh');
      expect(text).toContain('权限：auto');
    });

    it('没有该文案的渠道回未知命令 —— 不硬造一个配置概念', async () => {
      const { handlers } = makeHarness();
      expect(await handlers.handleSlashCommand('/settings', SLASH_CTX)).toBe(true);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('/settings');
      expect(text).not.toContain('claude-opus-4-8');
    });

    it('只读: 不建会话、不复活软删行', async () => {
      const repo = makeRepo();
      const turnRunner = makeTurnRunner();
      const { handlers } = makeHarness({ repo, turnRunner, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      expect(repo.peekSession).toHaveBeenCalledOnce();
      expect(repo.createSession).not.toHaveBeenCalled();
      expect(repo.prepareNewSession).not.toHaveBeenCalled();
      expect(repo.findActiveSession).not.toHaveBeenCalled();
      expect(turnRunner.resolveRouteTarget).not.toHaveBeenCalled();
    });

    it('连接交给伙伴后报伙伴那条任务实际在用的模型, 不报渠道自己的默认值', async () => {
      const repo = makeRepo({ peekSession: vi.fn(async () => ({ ...defaultRow })) });
      const turnRunner = makeTurnRunner({
        companionBotIdFor: vi.fn(() => 'bot-mimi'),
        peekCompanionRouteTarget: vi.fn(async () => ({
          ...defaultRow,
          id: 'companion-canonical',
          agentKind: 'codex',
          model: 'gpt-6.1-sol',
          effort: 'medium',
        })),
      } as Partial<ImTurnRunner>);
      const { handlers } = makeHarness({ repo, turnRunner, adapterOverrides: { ui: telegramUi } });
      expect(await handlers.handleSlashCommand('/settings', SLASH_CTX)).toBe(true);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('Agent：codex');
      expect(text).toContain('模型：gpt-6.1-sol');
      expect(text).not.toContain('claude-opus-4-8');
      expect(text).toContain('伙伴设置');
      expect(text).not.toContain('/model');
      expect(repo.peekSession).not.toHaveBeenCalled();
      expect(repo.prepareNewSession).not.toHaveBeenCalled();
    });

    it('连接交给伙伴但任务还没建起来时指回伙伴设置, 不报一份跑不到的默认值', async () => {
      const repo = makeRepo({ peekSession: vi.fn(async () => ({ ...defaultRow })) });
      const turnRunner = makeTurnRunner({
        companionBotIdFor: vi.fn(() => 'bot-mimi'),
        peekCompanionRouteTarget: vi.fn(async () => null),
      } as Partial<ImTurnRunner>);
      const { handlers } = makeHarness({ repo, turnRunner, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toBe(telegramUi.slash.companionManagedCommand);
      expect(repo.peekSession).not.toHaveBeenCalled();
    });

    it('还没有会话行时报渠道默认值, 项目名不是空串', async () => {
      const repo = makeRepo({ peekSession: vi.fn(async () => null) });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：对话（托管目录）');
      expect(text).toContain('Agent：claude-code');
      expect(text).not.toContain('项目：\n');
    });

    it('无会话时的默认值走建会话那条解析, 不读静态 adapter.config', async () => {
      const prepared: ImSessionRow = {
        ...defaultRow,
        agentKind: 'codex',
        model: 'gpt-5.6-sol',
        effort: 'medium',
        permissionMode: 'plan',
      };
      const repo = makeRepo({
        peekSession: vi.fn(async () => null),
        prepareNewSession: vi.fn(async () => prepared),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      expect(repo.prepareNewSession).toHaveBeenCalledOnce();
      expect(repo.createSession).not.toHaveBeenCalled();
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('Agent：codex');
      expect(text).toContain('模型：gpt-5.6-sol');
      expect(text).toContain('推理强度：medium');
      expect(text).toContain('权限：plan');
    });

    it('/ctr 接管中: 报的是被接管那条会话, 不是接管前的配置', async () => {
      const { bindingStore } = await import('../../binding');
      (bindingStore.get as ReturnType<typeof vi.fn>).mockReturnValueOnce('attached-session');
      const attached: ImSessionRow = {
        ...defaultRow,
        id: 'attached-session',
        workingDir: 'D:\\work\\Attached',
        model: 'claude-sonnet-5',
        permissionMode: 'plan',
      };
      const repo = makeRepo({ peekSessionById: vi.fn(async () => attached) });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      expect(repo.peekSessionById).toHaveBeenCalledWith('attached-session');
      expect(repo.peekSession).not.toHaveBeenCalled();
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：Attached');
      expect(text).toContain('模型：claude-sonnet-5');
      expect(text).toContain('权限：plan');
    });

    it('POSIX 根目录的项目仍显示成项目, 不被改判成「对话」', async () => {
      const repo = makeRepo({
        peekSession: vi.fn(async () => ({
          ...defaultRow,
          workingDir: '/',
          workspaceKind: 'project' as const,
        })),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：/');
      expect(text).not.toContain('项目：对话');
    });

    it('Windows 盘符根目录显示成 C:/, 不缩成 C:', async () => {
      const repo = makeRepo({
        peekSession: vi.fn(async () => ({
          ...defaultRow,
          workingDir: 'C:/',
          workspaceKind: 'project' as const,
        })),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：C:/');
      expect(text).not.toContain('项目：对话');
    });

    it('Windows 项目目录仍取末段, 不受盘符段影响', async () => {
      const repo = makeRepo({
        peekSession: vi.fn(async () => ({
          ...defaultRow,
          workingDir: 'C:\\Users\\chris\\cindy',
          workspaceKind: 'project' as const,
        })),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：cindy');
    });

    it('接管的是 desktop 对话会话 → 显示「对话」, 不把内部 UUID 当项目名', async () => {
      const { bindingStore } = await import('../../binding');
      (bindingStore.get as ReturnType<typeof vi.fn>).mockReturnValueOnce('attached-dialogue');
      const repo = makeRepo({
        peekSessionById: vi.fn(async () => ({
          ...defaultRow,
          id: 'attached-dialogue',
          workingDir: 'D:\\dialogues\\9f1c2b7e-0a44-4c1d-9b3e-77d0f2a1c8e5',
          workspaceKind: 'dialogue' as const,
        })),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：对话（托管目录）');
      expect(text).not.toContain('9f1c2b7e');
    });

    it('binding 指向的会话已失效 → 回落到渠道自己那行, 只读不 detach', async () => {
      const { bindingStore } = await import('../../binding');
      (bindingStore.get as ReturnType<typeof vi.fn>).mockReturnValueOnce('gone-session');
      const repo = makeRepo({
        peekSessionById: vi.fn(async () => null),
        peekSession: vi.fn(async () => ({ ...defaultRow, workingDir: 'D:\\work\\XDMaker' })),
      });
      const { handlers } = makeHarness({ repo, adapterOverrides: { ui: telegramUi } });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      expect(repo.peekSession).toHaveBeenCalledOnce();
      expect(bindingStore.detach).not.toHaveBeenCalled();
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：XDMaker');
    });

    it('目录是渠道托管目录时显示「对话」, 不露内部路径名', async () => {
      const repo = makeRepo({
        peekSession: vi.fn(async () => ({ ...defaultRow, workingDir: 'F:\\XDMaker' })),
      });
      const { handlers } = makeHarness({
        repo,
        adapterOverrides: {
          ui: telegramUi,
          sessions: {
            source: 'feishu',
            sessionIdFor: () => 'feishu-session',
            defaultTitle: () => 'Feishu',
            ensureWorkingDir: () => 'F:\\XDMaker',
            extraInsertColumns: () => ({}),
          },
        },
      });
      await handlers.handleSlashCommand('/settings', SLASH_CTX);
      const [, text] = mocks.sendMarkdownText.mock.calls.at(-1)!;
      expect(text).toContain('项目：对话（托管目录）');
      expect(text).not.toContain('XDMaker');
    });
  });

  describe('/project (projectSwitching channels)', () => {
    const projectUi = {
      title: 'P',
      hint: (name: string) => `hint:${name}`,
      emptyBody: 'empty',
      btnDialogue: 'dialogue',
      btnCancel: 'cancel',
      resolvedPick: (n: string) => `picked:${n}`,
      resolvedDialogue: 'back',
      resolvedCancel: 'cancelled',
      switchFailed: (r: string) => `failed:${r}`,
      attachedUnsupported: 'attached-unsupported',
      dialogueName: '对话',
    };
    const projectAdapterOverrides = {
      projectSwitching: true,
      ui: { ...ui, cards: { ...ui.cards, project: projectUi } },
    } as Partial<ImChannelAdapter>;

    it('keeps the picker in the direct chat whose task it switches', async () => {
      const { handlers, repo } = makeHarness({ adapterOverrides: projectAdapterOverrides });

      await handlers.handleSlashCommand('/project', { botContextId: 'bot', userId: 'ou_user', scopeKey: 'topic' });

      expect(repo.findActiveSession).toHaveBeenCalledWith('bot', 'ou_user');
      expect(mocks.sendInteractiveCard).toHaveBeenCalledTimes(1);
      expect(mocks.sendInteractiveCard.mock.calls[0]?.[2]?.threadTs).toBeUndefined();
    });

    it('falls back to unknown-command on channels without projectSwitching', async () => {
      const { handlers, cards } = makeHarness();

      await handlers.handleSlashCommand('/project', { botContextId: 'bot', userId: 'ou_user' });

      expect(cards.buildProjectPickerCard).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith(
        'ou_user',
        ui.slash.unknownCommand('/project'),
      );
    });

    it('sends the project picker card with the current directory name', async () => {
      const { handlers, cards } = makeHarness({ adapterOverrides: projectAdapterOverrides });

      await handlers.handleSlashCommand('/project', { botContextId: 'bot', userId: 'ou_user' });

      expect(cards.buildProjectPickerCard).toHaveBeenCalledWith(
        expect.objectContaining({ botAppId: 'bot', currentName: '对话' }),
      );
      expect(mocks.sendInteractiveCard).toHaveBeenCalledWith('ou_user', { card: 'project' });
    });

    it('refuses /project while a /ctr takeover is attached', async () => {
      const { bindingStore } = await import('../../binding');
      (bindingStore.get as ReturnType<typeof vi.fn>).mockReturnValueOnce('attached-session');
      const { handlers, cards } = makeHarness({ adapterOverrides: projectAdapterOverrides });

      await handlers.handleSlashCommand('/project', { botContextId: 'bot', userId: 'ou_user' });

      expect(cards.buildProjectPickerCard).not.toHaveBeenCalled();
      expect(mocks.sendMarkdownText).toHaveBeenCalledWith('ou_user', 'attached-unsupported');
    });
  });
});
