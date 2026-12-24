import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  trusted: true,
  ownerScope: 'owner-a',
  predict: vi.fn(async (params: unknown): Promise<string | null> => {
    void params;
    return '下一步做什么';
  }),
  drainPersistQueue: vi.fn<() => Promise<void>>(async () => undefined),
  regenerateMaterial: vi.fn(
    async (
      _sessionId: string,
      _limit: number,
      _latestTurnIsInFlight?: boolean | (() => boolean),
    ) => {
      void _sessionId;
      void _limit;
      void _latestTurnIsInFlight;
      return {
        opening: { text: '', createdAt: null, rowid: null },
        recent: [
          { role: 'user' as const, text: '帮我写一个函数', createdAt: 1, rowid: 1 },
          { role: 'assistant' as const, text: '好的，这是一个函数...', createdAt: 2, rowid: 2 },
        ],
      };
    },
  ),
  sessionRow: {
    remoteHostId: null,
    agentKind: null,
    scheduledModelBaseline: null,
    updatedAt: 1,
    activeTurnStartedAt: 1,
    lastTurnEndedAt: 2,
  } as
    | {
        remoteHostId: string | null;
        source?: string | null;
        agentKind: string | null;
        providerId?: string | null;
        scheduledModelBaseline?: string | null;
        workingDir?: string | null;
        status?: string | null;
        updatedAt?: number;
        userSendAt?: number | null;
        clearedAt?: number | null;
        activeTurnStartedAt?: number | null;
        lastTurnEndedAt?: number | null;
      }
    | undefined,
  sessionRowAfterDrain: undefined as
    | {
        remoteHostId: string | null;
        source?: string | null;
        agentKind: string | null;
        providerId?: string | null;
        scheduledModelBaseline?: string | null;
        workingDir?: string | null;
        status?: string | null;
        updatedAt?: number;
        userSendAt?: number | null;
        clearedAt?: number | null;
        activeTurnStartedAt?: number | null;
        lastTurnEndedAt?: number | null;
      }
    | undefined,
  dbReads: 0,
}));

function nativeImageEmpty() {
  return {
    isEmpty: () => true,
    toPNG: () => Buffer.from(''),
    toJPEG: () => Buffer.from(''),
    toBitmap: () => Buffer.from(''),
    resize: () => nativeImageEmpty(),
    getSize: () => ({ width: 0, height: 0 }),
  };
}

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/xdt-maker-vitest-electron',
    isReady: () => true,
    whenReady: async () => undefined,
    commandLine: {
      appendSwitch: () => undefined,
      appendArgument: () => undefined,
      hasSwitch: () => false,
      getSwitchValue: () => '',
    },
    dock: {
      setBadge: () => undefined,
      bounce: () => 0,
      cancelBounce: () => undefined,
      hide: () => undefined,
      show: async () => undefined,
    },
    getName: () => 'XDMaker Test',
    getVersion: () => '0.0.0-test',
    setName: () => undefined,
    setPath: () => undefined,
    getAppPath: () => '/tmp',
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock: () => undefined,
    setAsDefaultProtocolClient: () => true,
    removeAsDefaultProtocolClient: () => true,
    isDefaultProtocolClient: () => true,
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: () => undefined,
    setBadgeCount: () => true,
    getBadgeCount: () => 0,
    addRecentDocument: () => undefined,
    clearRecentDocuments: () => undefined,
    quit: () => undefined,
    exit: () => undefined,
    relaunch: () => undefined,
    focus: () => undefined,
    configureWebAuthn: () => undefined,
    setAppUserModelId: () => undefined,
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
  shell: {
    openExternal: async () => undefined,
    openPath: async () => '',
    showItemInFolder: () => undefined,
    trashItem: async () => undefined,
    beep: () => undefined,
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  net: { fetch },
  protocol: {
    registerSchemesAsPrivileged: () => undefined,
    handle: () => undefined,
    unhandle: () => undefined,
    isProtocolHandled: async () => false,
  },
  clipboard: {
    readText: () => '',
    writeText: () => undefined,
    readImage: () => ({ isEmpty: () => true, toPNG: () => Buffer.from('') }),
    writeImage: () => undefined,
    clear: () => undefined,
  },
  nativeTheme: { shouldUseDarkColors: false, themeSource: 'system' },
  powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' },
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1024, height: 768 },
      workArea: { x: 0, y: 0, width: 1024, height: 768 },
      scaleFactor: 1,
    }),
    getAllDisplays: () => [],
    getDisplayNearestPoint: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1024, height: 768 },
      workArea: { x: 0, y: 0, width: 1024, height: 768 },
      scaleFactor: 1,
    }),
    getDisplayMatching: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1024, height: 768 },
      workArea: { x: 0, y: 0, width: 1024, height: 768 },
      scaleFactor: 1,
    }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
    static getFocusedWindow() {
      return null;
    }
    static fromWebContents() {
      return null;
    }
    static fromId() {
      return null;
    }
  },
  session: {
    defaultSession: { protocol: { registerSchemesAsPrivileged: () => undefined } },
    fromPartition: () => ({ protocol: { registerSchemesAsPrivileged: () => undefined } }),
  },
  utilityProcess: { fork: () => ({ pid: 0, postMessage: () => undefined, kill: () => true }) },
  contextBridge: { exposeInMainWorld: () => undefined },
  webUtils: { getPathForFile: () => '' },
  powerSaveBlocker: { start: () => 1, stop: () => undefined, isStarted: () => false },
  systemPreferences: {
    getMediaAccessStatus: () => 'not-determined',
    askForMediaAccess: async () => false,
    isTrustedAccessibilityClient: () => false,
    getUserDefault: () => undefined,
    setUserDefault: () => undefined,
  },
  globalShortcut: {
    register: () => true,
    registerAll: () => undefined,
    isRegistered: () => false,
    unregister: () => undefined,
    unregisterAll: () => undefined,
  },
  webContents: { fromId: () => null, fromFrame: () => null, getAllWebContents: () => [] },
  crashReporter: {
    start: () => undefined,
    addExtraParameter: () => undefined,
    removeExtraParameter: () => undefined,
    getParameters: () => ({}),
  },
  nativeImage: {
    createEmpty: () => nativeImageEmpty(),
    createFromPath: () => nativeImageEmpty(),
    createFromBuffer: () => nativeImageEmpty(),
    createFromDataURL: () => nativeImageEmpty(),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
    showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
    showErrorBox: () => undefined,
  },
  Menu: {
    buildFromTemplate: () => ({ popup: () => undefined, closePopup: () => undefined }),
    setApplicationMenu: () => undefined,
    getApplicationMenu: () => null,
  },
  Notification: class {
    static isSupported() {
      return true;
    }
    show() {}
    close() {}
  },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../appSessionState.js', () => ({ getDataOwnerLifetime: () => 0, activeOwnerScopeKey: () => h.ownerScope }));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => {
            h.dbReads += 1;
            const row =
              h.dbReads >= 2 && h.sessionRowAfterDrain !== undefined
                ? h.sessionRowAfterDrain
                : h.sessionRow;
            return Promise.resolve(
              row ? [{ activeTurnStartedAt: 1, lastTurnEndedAt: 2, ...row }] : [],
            );
          },
        }),
      }),
    },
  }),
}));
vi.mock('../promptPrediction.js', () => ({
  generatePromptPrediction: h.predict,
}));
vi.mock('../../maker-host/index.js', () => ({
  getMaker: vi.fn(() => ({})),
}));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({
  drainPersistQueue: h.drainPersistQueue,
}));
vi.mock('../../localDb/latestMessageText.js', () => ({
  regenerateTitleMaterial: h.regenerateMaterial,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {
    if (!h.trusted) {
      const err = new Error('[PERMISSION_DENIED] 此操作只能从 Cindy 主页面发起');
      throw err;
    }
  },
}));

import { _resetPromptPredictionCacheForTests, registerMakerTitleIpc } from '../title.js';
import {
  clearPromptPredictionSessionStopped,
  notePromptPredictionSessionStopped,
  resetPromptPredictionStopLedgerForTests,
} from '../promptPredictionStopLedger.js';

const EVENT = {} as Electron.IpcMainInvokeEvent;

function invokePredict(request: unknown): Promise<unknown> {
  const handler = h.handlers.get('maker:predict-prompt');
  if (!handler) throw new Error('predict-prompt handler not registered');
  return Promise.resolve(handler(EVENT, request));
}

const VALID_REQUEST = {
  sessionId: 'session-1',
  agentKind: 'claude-code',
  turnGen: 0,
  completionRevision: 2,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.predict.mockReset();
  h.drainPersistQueue.mockReset();
  h.drainPersistQueue.mockResolvedValue(undefined);
  h.handlers.clear();
  h.trusted = true;
  h.ownerScope = 'owner-a';
  h.sessionRow = {
    remoteHostId: null,
    agentKind: 'cc',
    updatedAt: 1,
    activeTurnStartedAt: 1,
    lastTurnEndedAt: 2,
  };
  h.sessionRowAfterDrain = undefined;
  _resetPromptPredictionCacheForTests();
  resetPromptPredictionStopLedgerForTests();
  h.dbReads = 0;
  h.predict.mockResolvedValue('下一步做什么');
  registerMakerTitleIpc();
});

describe('maker:predict-prompt — sender 断言', () => {
  it.each(['win32', 'darwin', 'ios', 'android'])('trusted %s controllers can request host predictions', async (controllerPlatform) => {
    h.trusted = false;
    const result = await runDeviceLinkInvokeContext({
      controllerDeviceId: 'controller-a', controllerPlatform, channel: 'maker:predict-prompt',
    }, () => invokePredict(VALID_REQUEST));
    expect(result).toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('非受信来源(子 frame / WebView)被拒,且不调用付费模型', async () => {
    h.trusted = false;

    await expect(invokePredict(VALID_REQUEST)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('受信来源正常执行预测', async () => {
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        agentKind: 'claude-code',
      }),
    );
  });
});

describe('maker:predict-prompt — payload 运行期校验', () => {
  // unit: only the matching local task turn can supply a cached group suggestion.
  it('reuses a task result, falls back to bounded group text and rejects remote group material', async () => {
    await invokePredict(VALID_REQUEST);
    const request = { groupContext: [{ role: 'assistant', content: '余票两张' }],
      completedTask: { id: VALID_REQUEST.sessionId, revision: VALID_REQUEST.completionRevision } };
    await expect(invokePredict(request)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
    await invokePredict({ ...request, completedTask: { ...request.completedTask, revision: 3 } });
    expect(h.predict).toHaveBeenLastCalledWith({ group: true, messages: request.groupContext });
    await expect(invokePredict({ groupContext: Array(7).fill(request.groupContext[0]) })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(invokePredict({ ...request, workingDir: '/private' })).rejects.toThrow(/INVALID_PARAMS/);
    h.trusted = false;
    await expect(runDeviceLinkInvokeContext({
      controllerDeviceId: 'controller-a', controllerPlatform: 'win32', channel: 'maker:predict-prompt',
    }, () => invokePredict(request))).rejects.toThrow(/PERMISSION_DENIED/);
    expect(h.predict).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, 0, -1, 1.5, '2'])('取消请求拒绝无效完成轮次 %s', async (completionRevision) => {
    await expect(invokePredict({ sessionId: 'session-1', cancel: true, completionRevision })).rejects.toThrow(/INVALID_PARAMS/);
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('取消仍校验来源，且取消本身不读取素材或调用模型', async () => {
    const request = { sessionId: 'session-1', completionRevision: 2, cancel: true };
    h.trusted = false;
    await expect(invokePredict(request)).rejects.toThrow(/PERMISSION_DENIED/);
    h.trusted = true;
    await expect(invokePredict(request)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
    expect(h.regenerateMaterial).not.toHaveBeenCalled();
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('远控取消沿原通道执行，迟到的旧轮取消不阻塞下一完成轮', async () => {
    h.trusted = false;
    await runDeviceLinkInvokeContext({
      controllerDeviceId: 'controller-a', controllerPlatform: 'win32', channel: 'maker:predict-prompt',
    }, () => invokePredict({ sessionId: 'session-1', completionRevision: 1, cancel: true }));
    h.trusted = true;
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('取消当前轮后不再复用已缓存的成功结果', async () => {
    await invokePredict(VALID_REQUEST);
    await invokePredict({ sessionId: 'session-1', completionRevision: 2, cancel: true });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['非对象', null],
    ['数组', []],
    ['缺 sessionId', { agentKind: 'claude-code', turnGen: 0 }],
    ['sessionId 非字符串', { sessionId: 1, agentKind: 'claude-code', turnGen: 0 }],
    ['sessionId 空串', { sessionId: '', agentKind: 'claude-code', turnGen: 0 }],
    ['sessionId 超长', { sessionId: 'a'.repeat(200), agentKind: 'claude-code', turnGen: 0 }],
    ['agentKind 非枚举值', { sessionId: 's1', agentKind: 'gpt', turnGen: 0 }],
    ['缺 turnGen', { sessionId: 's1', agentKind: 'claude-code' }],
    ['turnGen 非数字', { sessionId: 's1', agentKind: 'claude-code', turnGen: 'abc' }],
    ['turnGen 负数', { sessionId: 's1', agentKind: 'claude-code', turnGen: -1 }],
    ['turnGen NaN', { sessionId: 's1', agentKind: 'claude-code', turnGen: NaN }],
    ['缺 completionRevision', { sessionId: 's1', agentKind: 'claude-code', turnGen: 0 }],
    ['completionRevision 非数字', { ...VALID_REQUEST, completionRevision: 'abc' }],
    ['completionRevision 非整数', { ...VALID_REQUEST, completionRevision: 1.5 }],
    ['completionRevision 非正数', { ...VALID_REQUEST, completionRevision: 0 }],
  ])('%s → INVALID_PARAMS 且不调用付费模型', async (_label, payload) => {
    await expect(invokePredict(payload)).rejects.toThrow(/INVALID_PARAMS/);
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('素材从 DB 读取,不采用 renderer 上报的 messages / workingDir', async () => {
    h.sessionRow = { remoteHostId: null, agentKind: 'pi', workingDir: '/db/workdir', updatedAt: 1 };
    await invokePredict({
      ...VALID_REQUEST,
      agentKind: 'pi',
      messages: [{ role: 'user', content: '外部注入的伪造内容' }],
      workingDir: '/spoofed/path',
    });

    const forwarded = h.predict.mock.calls[0]?.[0] as {
      messages: Array<{ role: string; content: string }>;
      workingDir?: string;
    };
    expect(forwarded.messages).toEqual([
      { role: 'user', content: '帮我写一个函数' },
      { role: 'assistant', content: '好的，这是一个函数...' },
    ]);
    expect(forwarded.workingDir).toBe('/db/workdir');
    expect(h.predict).toHaveBeenCalledTimes(1);
  });
});

describe('maker:predict-prompt — DB 防御纵深(远程会话拒绝)', () => {
  it('session 不存在时静默返回 null,不触发付费调用', async () => {
    h.sessionRow = undefined;

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('session 为远程会话(remoteHostId 非空)时静默返回 null', async () => {
    h.sessionRow = { remoteHostId: 'ssh-host-1', agentKind: 'cc', updatedAt: 1 };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('completionRevision 与 DB lastTurnEndedAt 不一致时不调用付费模型', async () => {
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'cc',
      updatedAt: 1,
      activeTurnStartedAt: 1,
      lastTurnEndedAt: 3,
    };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('完成后同毫秒开始新 turn 时也不返回旧轮推荐', async () => {
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'cc',
      updatedAt: 2,
      activeTurnStartedAt: 2,
      lastTurnEndedAt: 2,
    };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('Main 记录显式 Stop 后所有窗口与 Device Link 请求都跳过预测，下一 turn 可清除', async () => {
    notePromptPredictionSessionStopped('session-1');

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();

    clearPromptPredictionSessionStopped('session-1');
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('本地 session(remoteHostId=null, agentKind 匹配)正常执行预测', async () => {
    h.sessionRow = { remoteHostId: null, agentKind: 'cc', updatedAt: 1 };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('agentKind 不匹配时静默返回 null,不触发付费调用', async () => {
    h.sessionRow = { remoteHostId: null, agentKind: 'codex', updatedAt: 1 };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('session 为已删除(soft-deleted)时静默返回 null,不触发付费调用', async () => {
    h.sessionRow = { remoteHostId: null, agentKind: 'cc', status: 'deleted', updatedAt: 1 };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('drain 等待期间 session 被软删除时,排空后重新校验并静默返回 null', async () => {
    h.sessionRow = { remoteHostId: null, agentKind: 'cc', updatedAt: 1 };
    h.sessionRowAfterDrain = {
      remoteHostId: null,
      agentKind: 'cc',
      status: 'deleted',
      updatedAt: 1,
    };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('drain 等待期间 session 被切换 agent 时,排空后重新校验 agentKind 并静默返回 null', async () => {
    h.sessionRow = { remoteHostId: null, agentKind: 'cc', updatedAt: 1 };
    h.sessionRowAfterDrain = { remoteHostId: null, agentKind: 'codex', updatedAt: 1 };

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'claude-code 基线 + acp DB',
      dbAgentKind: 'acp',
      baselineAgentKind: 'claude-code',
      baselineProviderId: 'anthropic',
      rendererAgentKind: 'claude-code',
      staleDbAgentKind: 'acp',
    },
    {
      label: 'acp 基线 + cc DB',
      dbAgentKind: 'cc',
      baselineAgentKind: 'acp',
      baselineProviderId: 'acp-plugin:dsh-acp:dsh',
      rendererAgentKind: 'acp',
      staleDbAgentKind: 'claude-code',
    },
    {
      label: 'codex 基线 + acp DB',
      dbAgentKind: 'acp',
      baselineAgentKind: 'codex',
      baselineProviderId: 'openai',
      rendererAgentKind: 'codex',
      staleDbAgentKind: 'acp',
    },
    {
      label: 'pi 基线 + cc DB',
      dbAgentKind: 'cc',
      baselineAgentKind: 'pi',
      baselineProviderId: 'openrouter',
      rendererAgentKind: 'pi',
      staleDbAgentKind: 'claude-code',
    },
  ])(
    '存在 scheduledModelBaseline（$label）时按投影引擎放行，拒绝原始 DB 引擎请求',
    async ({ dbAgentKind, baselineAgentKind, baselineProviderId, rendererAgentKind, staleDbAgentKind }) => {
      const scheduledModelBaseline = JSON.stringify({
        scopeId: 'sched-1',
        agentKind: baselineAgentKind,
        model: 'model-base',
        providerId: baselineProviderId,
        effort: null,
        fastMode: false,
      });
      h.sessionRow = {
        remoteHostId: null,
        agentKind: dbAgentKind,
        scheduledModelBaseline,
        updatedAt: 1,
      };

      await expect(
        invokePredict({ ...VALID_REQUEST, agentKind: staleDbAgentKind }),
      ).resolves.toEqual({ prompt: null });
      expect(h.predict).not.toHaveBeenCalled();

      await expect(
        invokePredict({ ...VALID_REQUEST, agentKind: rendererAgentKind }),
      ).resolves.toEqual({ prompt: '下一步做什么' });
      expect(h.predict).toHaveBeenCalledTimes(1);
      expect(h.predict).toHaveBeenCalledWith(
        expect.objectContaining({ agentKind: rendererAgentKind }),
      );
    },
  );

  it('损坏的 scheduledModelBaseline 或 plugin-page 来源回落到原始 DB agentKind 校验', async () => {
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: '{broken-json',
      updatedAt: 1,
    };
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    await expect(invokePredict({ ...VALID_REQUEST, agentKind: 'acp' })).resolves.toEqual({
      prompt: '下一步做什么',
    });

    _resetPromptPredictionCacheForTests();
    h.predict.mockClear();
    h.sessionRow = {
      remoteHostId: null,
      source: 'plugin-page',
      agentKind: 'acp',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-1',
        agentKind: 'claude-code',
        model: 'claude-sonnet',
        providerId: 'anthropic',
        effort: null,
        fastMode: false,
      }),
      updatedAt: 1,
    };
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('drain 期间清除 scheduledModelBaseline 使投影引擎变更时拒绝发起预测', async () => {
    const baseline = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      providerId: 'anthropic',
      effort: null,
      fastMode: false,
    });
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: baseline,
      updatedAt: 1,
    };
    h.sessionRowAfterDrain = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: null,
      updatedAt: 1,
    };
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('预测在途期间清除 scheduledModelBaseline 使投影引擎变更时拒绝交付旧结果', async () => {
    const baseline = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      providerId: 'anthropic',
      effort: null,
      fastMode: false,
    });
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: baseline,
      updatedAt: 1,
    };
    let resolveInFlight!: (value: string) => void;
    h.predict.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveInFlight = resolve; }),
    );
    const inFlight = invokePredict(VALID_REQUEST);
    await vi.waitFor(() => expect(h.predict).toHaveBeenCalledTimes(1));
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: null,
      updatedAt: 1,
    };
    resolveInFlight('过期的基线建议');
    await expect(inFlight).resolves.toEqual({ prompt: null });
  });

  it('drain 期间 scheduledModelBaseline 仅改模型且投影引擎不变、updatedAt 变化时保留重试', async () => {
    const baselineA = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      providerId: 'anthropic',
      effort: null,
      fastMode: false,
    });
    const baselineB = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'claude-code',
      model: 'claude-opus',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
    });
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: baselineA,
      updatedAt: 1,
    };
    h.drainPersistQueue.mockImplementationOnce(async () => {
      h.sessionRow = { ...h.sessionRow!, scheduledModelBaseline: baselineB, updatedAt: 2 };
    });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null, retryable: true });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('drain 期间 scheduledModelBaseline 未变仅 updatedAt 变化时保留重试', async () => {
    const baselineA = JSON.stringify({
      scopeId: 'sched-1',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      providerId: 'anthropic',
      effort: null,
      fastMode: false,
    });
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'acp',
      scheduledModelBaseline: baselineA,
      updatedAt: 1,
    };
    h.drainPersistQueue.mockImplementationOnce(async () => {
      h.sessionRow = { ...h.sessionRow!, updatedAt: 2 };
    });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null, retryable: true });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });
});

describe('maker:predict-prompt — 多窗口同轮幂等', () => {
  it.each(['desktop', 'bot'])('%s 同轮落盘期间更新时间变化，稳定后只生成一次建议', async source => {
    const request = { ...VALID_REQUEST, agentKind: 'codex' };
    h.sessionRow = { ...h.sessionRow!, source, agentKind: 'codex' };
    h.drainPersistQueue.mockImplementationOnce(async () => {
      h.sessionRow = { ...h.sessionRow!, updatedAt: 3 };
    });

    const pending = await invokePredict(request);
    expect(h.regenerateMaterial).not.toHaveBeenCalled();
    expect(h.predict).not.toHaveBeenCalled();
    const retries = await Promise.all([invokePredict(request), invokePredict(request)]);
    expect(retries).toEqual([{ prompt: '下一步做什么' }, { prompt: '下一步做什么' }]);
    expect(pending).toEqual({ prompt: null, retryable: true });
    expect(h.predict).toHaveBeenCalledTimes(1);
    expect(h.predict).toHaveBeenCalledWith(expect.objectContaining({ materialDrainUpdatedAt: 3 }));
  });

  it.each([
    { userSendAt: 3 }, { clearedAt: 3 }, { activeTurnStartedAt: 3 }, { lastTurnEndedAt: 4 },
    { workingDir: '/other' }, { agentKind: 'codex' }, { providerId: 'other' }, { status: 'deleted' },
  ])('落盘期间会话发生变更 %j 时不重试旧轮', async change => {
    h.drainPersistQueue.mockImplementationOnce(async () => {
      h.sessionRow = { ...h.sessionRow!, ...change, updatedAt: 3 };
    });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('等待同轮落盘重试时关闭建议，迟到的重试不会发起预测', async () => {
    h.sessionRowAfterDrain = { ...h.sessionRow!, updatedAt: 3 };
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null, retryable: true });
    await invokePredict({ sessionId: 'session-1', completionRevision: 2, cancel: true });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it.each(['before-read', 'during-drain'])('reports an unsealed host completion as retryable: %s', async phase => {
    let pending = phase === 'before-read';
    registerMakerTitleIpc({ isSessionTurnPendingCompletion: () => pending });
    if (phase === 'during-drain') h.drainPersistQueue.mockImplementationOnce(async () => { pending = true; });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null, retryable: true });
    expect(h.predict).not.toHaveBeenCalled();
    pending = false;
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it.each(['new-turn', 'owner-change'])('revalidates both the original request and its retry after %s', async reason => {
    let resolve!: (value: string) => void;
    h.predict.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const result = invokePredict(VALID_REQUEST);
    await vi.waitFor(() => expect(h.predict).toHaveBeenCalledTimes(1));
    const retry = invokePredict(VALID_REQUEST);
    await Promise.resolve();
    if (reason === 'new-turn') h.sessionRow = { ...h.sessionRow!, activeTurnStartedAt: 3 };
    else h.ownerScope = 'owner-b';
    resolve('stale result');
    await expect(result).resolves.toEqual({ prompt: null });
    await expect(retry).resolves.toEqual({ prompt: null });
    expect(h.predict).toHaveBeenCalledTimes(1);
    if (reason === 'owner-change') {
      await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
      expect(h.predict).toHaveBeenCalledTimes(2);
    }
  });
  it('cache-only navigation never starts a prediction and can reuse a later live result', async () => {
    await expect(invokePredict({ ...VALID_REQUEST, cacheOnly: true })).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
    expect(h.drainPersistQueue).not.toHaveBeenCalled();

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    await expect(invokePredict({ ...VALID_REQUEST, cacheOnly: true })).resolves.toEqual({ prompt: '下一步做什么' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('cache-only requests still reject a cached result after a new turn starts', async () => {
    await invokePredict(VALID_REQUEST);
    h.sessionRow = { ...h.sessionRow!, activeTurnStartedAt: 3 };
    await expect(invokePredict({ ...VALID_REQUEST, cacheOnly: true })).resolves.toEqual({ prompt: null });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('cold desktop and mobile opens share one generation and reopen from the same host cache', async () => {
    const open = (controllerPlatform: string) => runDeviceLinkInvokeContext({
      controllerDeviceId: controllerPlatform, controllerPlatform, channel: 'maker:predict-prompt',
    }, () => invokePredict({ ...VALID_REQUEST, cacheOnly: false }));
    const expected = [{ prompt: '下一步做什么' }, { prompt: '下一步做什么' }];
    await expect(Promise.all([open('darwin'), open('ios')])).resolves.toEqual(expected);
    expect(h.predict).toHaveBeenCalledTimes(1);
    await expect(Promise.all([open('ios'), open('darwin')])).resolves.toEqual(expected);
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('rejects recovery after a new user message has landed in the durable transcript', async () => {
    h.regenerateMaterial.mockResolvedValueOnce({
      opening: { text: '', createdAt: null, rowid: null },
      recent: [{ role: 'user', text: 'new message', createdAt: 3, rowid: 3 }],
    });
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    expect(h.predict).not.toHaveBeenCalled();
  });

  it('同一 session 同一 completion revision 并发时共享 Promise 和结果', async () => {
    let resolveFirst!: (value: string) => void;
    h.predict.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const first = invokePredict(VALID_REQUEST);
    await vi.waitFor(() => expect(h.predict).toHaveBeenCalledTimes(1));
    const second = invokePredict({ ...VALID_REQUEST, turnGen: 9 });

    resolveFirst('预测结果');
    await expect(first).resolves.toEqual({ prompt: '预测结果' });
    await expect(second).resolves.toEqual({ prompt: '预测结果' });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('同一 completion revision 结算后即使 updatedAt 因非轮次字段变化也复用结果', async () => {
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'cc',
      updatedAt: 9,
      activeTurnStartedAt: 1,
      lastTurnEndedAt: 2,
    };
    await expect(invokePredict({ ...VALID_REQUEST, turnGen: 3 })).resolves.toEqual({
      prompt: '下一步做什么',
    });

    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('同一 completion revision 改过 workingDir 后不复用旧目录上下文', async () => {
    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'cc',
      workingDir: '/project-a',
      updatedAt: 1,
      activeTurnStartedAt: 1,
      lastTurnEndedAt: 2,
    };
    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: '下一步做什么' });

    h.sessionRow = {
      ...h.sessionRow,
      workingDir: '/project-b',
      updatedAt: 2,
    };
    await expect(invokePredict({ ...VALID_REQUEST, turnGen: 3 })).resolves.toEqual({
      prompt: null,
    });
    expect(h.predict).toHaveBeenCalledTimes(1);
  });

  it('新 completion revision 即使 updatedAt 相同也允许新预测，旧结果不覆盖新缓存', async () => {
    let resolveFirst!: (value: string) => void;
    h.predict.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const first = invokePredict(VALID_REQUEST);
    await vi.waitFor(() => expect(h.predict).toHaveBeenCalledTimes(1));

    h.sessionRow = {
      remoteHostId: null,
      agentKind: 'cc',
      updatedAt: 1,
      activeTurnStartedAt: 2,
      lastTurnEndedAt: 3,
    };
    let resolveSecond!: (value: string) => void;
    h.predict.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveSecond = resolve;
        }),
    );
    const second = invokePredict({
      ...VALID_REQUEST,
      turnGen: 1,
      completionRevision: 3,
    });
    await vi.waitFor(() => expect(h.predict).toHaveBeenCalledTimes(2));

    resolveFirst('旧轮预测');
    await expect(first).resolves.toEqual({ prompt: null });
    resolveSecond('新轮预测');
    await expect(second).resolves.toEqual({ prompt: '新轮预测' });

    await expect(
      invokePredict({ ...VALID_REQUEST, turnGen: 2, completionRevision: 3 }),
    ).resolves.toEqual({ prompt: '新轮预测' });
    expect(h.predict).toHaveBeenCalledTimes(2);
  });

  it('不同 session 可以并发预测', async () => {
    let resolveFirst!: (value: string) => void;
    h.predict.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const first = invokePredict(VALID_REQUEST);
    await vi.waitFor(() => expect(h.predict).toHaveBeenCalledTimes(1));

    const second = invokePredict({
      ...VALID_REQUEST,
      sessionId: 'session-2',
    });
    await expect(second).resolves.toEqual({ prompt: '下一步做什么' });

    resolveFirst('预测结果A');
    await expect(first).resolves.toEqual({ prompt: '预测结果A' });
  });

  it('同一 completion revision 的 null 结果也缓存，避免反复付费重试', async () => {
    h.predict.mockResolvedValueOnce(null);

    await expect(invokePredict(VALID_REQUEST)).resolves.toEqual({ prompt: null });
    await expect(invokePredict({ ...VALID_REQUEST, turnGen: 8 })).resolves.toEqual({
      prompt: null,
    });

    expect(h.predict).toHaveBeenCalledTimes(1);
  });
});
