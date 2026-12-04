import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const ipcMainHandlers = new Map<string, (e: unknown, payload: unknown) => unknown>();
  return {
    ipcMain: {
      handle: vi.fn((channel: string, fn: (e: unknown, payload: unknown) => unknown) => {
        ipcMainHandlers.set(channel, fn);
      }),
      on: vi.fn(),
      __handlers: ipcMainHandlers,
    },
  };
});
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));

import { ipcMain, type BrowserWindow } from 'electron';

import { getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { MAKER_INVOKE, MAKER_SEND } from '../../maker-ipc/channels.js';
import {
  RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL,
  RSB_WINDOW_MERGE_BACK_READY_CHANNEL,
  RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL,
} from '../../../shared/rightSidebarWindow.js';
import { registerRsbWindowIpc } from '../ipc.js';
import type { RsbWindowController } from '../controller.js';

type RsbWindowControllerMock = RsbWindowController & {
  getState: ReturnType<typeof vi.fn>;
  getContext: ReturnType<typeof vi.fn>;
  getSidebarWebContents: ReturnType<typeof vi.fn>;
  getVisibleSidebarWebContents: ReturnType<typeof vi.fn>;
  routeCommand: ReturnType<typeof vi.fn>;
  prepareMergeBack: ReturnType<typeof vi.fn>;
  cancelMergeBackPrepare: ReturnType<typeof vi.fn>;
  markMergeBackReady: ReturnType<typeof vi.fn>;
};

function makeController() {
  return {
    getState: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
    setDetached: vi.fn(),
    prepareMergeBack: vi.fn(async () => undefined),
    cancelMergeBackPrepare: vi.fn(),
    markMergeBackReady: vi.fn(() => true),
    getContext: vi.fn(),
    getSidebarWebContents: vi.fn(),
    getVisibleSidebarWebContents: vi.fn(),
    markReady: vi.fn(),
    markRendererReady: vi.fn(),
    markPresentationReady: vi.fn(),
    refreshContext: vi.fn(),
    setContext: vi.fn(),
    routeCommand: vi.fn(async () => 'routed'),
  } as unknown as RsbWindowControllerMock;
}

function getSendCommandHandler() {
  const handlers = (
    ipcMain as unknown as {
      __handlers: Map<string, (e: unknown, payload: unknown) => unknown>;
    }
  ).__handlers;
  const handler = handlers.get(MAKER_INVOKE.RSB_WINDOW_SEND_COMMAND);
  if (!handler) throw new Error('RSB_WINDOW_SEND_COMMAND handler not registered');
  return handler;
}

function registerController(controller: RsbWindowController) {
  const mainWebContents = { id: 1 };
  const mainWindow = {
    isDestroyed: () => false,
    webContents: mainWebContents,
  } as unknown as BrowserWindow;
  registerRsbWindowIpc({ controller, getMainWindow: () => mainWindow });
  return { handler: getSendCommandHandler(), mainWebContents };
}

beforeEach(() => {
  (ipcMain as unknown as { __handlers: Map<string, unknown> }).__handlers.clear();
  (ipcMain.handle as ReturnType<typeof vi.fn>).mockClear();
  (ipcMain.on as ReturnType<typeof vi.fn>).mockClear();
});

describe('right-sidebar-window IPC', () => {
  // Global named views have no task binding; reject extra task identity and
  // preserve the resource payload through the real IPC validator. tier: unit.
  it('routes global plugin views without inventing a task scope', async () => {
    const controller = makeController(); const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-plugin-view', instanceId: 'planner', resourceViewId: 'board', resourceInput: { selected: 'one' } };
    await handler({ sender: mainWebContents }, { command, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true });
    for (const patch of [{ sessionId: 'wrong-task' }, { resourceViewId: '../bad' }, { resourceInput: [] }])
      await expect(handler({ sender: mainWebContents }, { command: { ...command, ...patch }, allowOpen: true })).rejects.toThrow();
  });
  // 具名视图必须进入已有分离侧栏路由，不能在 Main 校验时丢失目标或启动参数。
  it('preserves a named plugin resource in the original window command', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-plugin-task', sessionId: 's1', instanceId: 'planner', resourceViewId: 'board', resourceInput: { filter: 'open' }, resourceWorkingDir: '/repo/worktrees/selected' };
    await handler({ sender: mainWebContents }, { command, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true });
    await expect(handler({ sender: mainWebContents }, { command: { ...command, resourceInput: [] }, allowOpen: true })).rejects.toThrow();
  });
  // D2: the existing resource test does not carry a Host acceptance event. A mismatched
  // event must not attach to another plugin, or prevent that plugin tab opening. tier: unit.
  it('forwards matching task-view metadata through the actual IPC parser', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-plugin-task', sessionId: 's1', instanceId: 'planner' };
    const owner = getActiveDataOwnerPushStamp();
    const usageActivation = { eventId: '78b1bb39-21ef-46fd-b525-5c38ab3ea4dc', instanceId: 'planner',
      kind: 'task-view', source: 'user', revision: 'd11380ed-5774-459d-b93e-b7ab6779c18f', owner };
    const send = (activation: typeof usageActivation) =>
      handler({ sender: mainWebContents }, { command: { ...command, usageActivation: activation }, allowOpen: true });

    await send(usageActivation);
    expect(controller.routeCommand).toHaveBeenLastCalledWith({ command: { ...command, usageActivation }, allowOpen: true });
    await send({ ...usageActivation, instanceId: 'other' });
    expect(controller.routeCommand).toHaveBeenLastCalledWith({ command, allowOpen: true });
    await send({ ...usageActivation, eventId: 'malformed' });
    expect(controller.routeCommand).toHaveBeenLastCalledWith({ command, allowOpen: true });
    await send({ ...usageActivation, owner: { ...owner, ownerGeneration: owner.ownerGeneration + 1 } });
    expect(controller.routeCommand).toHaveBeenLastCalledWith({ command, allowOpen: true });
  });
  // The mail card gesture must survive detached-window routing without mail content.
  it('routes a mail card by ID and rejects malformed card references', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-mail-card', sessionId: 's1', callId: 'card-1' };
    await handler({ sender: mainWebContents }, { command, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true });
    await expect(handler({ sender: mainWebContents }, { command: { ...command, callId: '' }, allowOpen: true })).rejects.toThrow(/callId/);
  });
  it('forwards the optional device-link origin, Subagents eligibility and Bot identity', () => {
    const controller = makeController();
    const { mainWebContents } = registerController(controller);
    const setContextCall = (ipcMain.on as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === MAKER_SEND.RSB_WINDOW_SET_CONTEXT,
    );
    const setContext = setContextCall?.[1] as
      | ((event: { sender: unknown }, payload: unknown) => void)
      | undefined;
    if (!setContext) throw new Error('RSB_WINDOW_SET_CONTEXT handler not registered');

    setContext(
      { sender: mainWebContents },
      {
        sessionId: 's1',
        workdir: '/remote/workdir',
        remoteHostId: null,
        deviceLinkDeviceId: 'device-1',
        subagentsAvailable: true,
        botOwner: { botId: 'bot-1', canonical: false },
        available: true,
      },
    );

    expect(controller.setContext).toHaveBeenCalledWith({
      sessionId: 's1',
      workdir: '/remote/workdir',
      remoteHostId: null,
      deviceLinkDeviceId: 'device-1',
      subagentsAvailable: true,
      botOwner: { botId: 'bot-1', canonical: false },
      available: true,
    });
  });

  it('drops oversized setContext strings before they reach the controller', () => {
    const controller = makeController();
    const { mainWebContents } = registerController(controller);
    const setContextCall = (ipcMain.on as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === MAKER_SEND.RSB_WINDOW_SET_CONTEXT,
    );
    const setContext = setContextCall?.[1] as
      | ((event: { sender: unknown }, payload: unknown) => void)
      | undefined;
    if (!setContext) throw new Error('RSB_WINDOW_SET_CONTEXT handler not registered');

    setContext(
      { sender: mainWebContents },
      {
        sessionId: 'x'.repeat(129),
        workdir: '/workspace',
        remoteHostId: null,
        available: true,
      },
    );
    setContext(
      { sender: mainWebContents },
      {
        sessionId: 's1',
        workdir: `/${'a'.repeat(4096)}`,
        remoteHostId: null,
        available: true,
      },
    );
    expect(controller.setContext).not.toHaveBeenCalled();
  });

  it('preserves unknown Subagents eligibility so cold Pi restore cannot auto-collapse', () => {
    const controller = makeController();
    const { mainWebContents } = registerController(controller);
    const setContextCall = (ipcMain.on as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === MAKER_SEND.RSB_WINDOW_SET_CONTEXT,
    );
    const setContext = setContextCall?.[1] as
      | ((event: { sender: unknown }, payload: unknown) => void)
      | undefined;
    if (!setContext) throw new Error('RSB_WINDOW_SET_CONTEXT handler not registered');

    setContext(
      { sender: mainWebContents },
      {
        sessionId: 's1',
        workdir: '/workspace',
        remoteHostId: null,
        available: true,
      },
    );

    expect(controller.setContext).toHaveBeenCalledWith({
      sessionId: 's1',
      workdir: '/workspace',
      remoteHostId: null,
      available: true,
    });
  });

  it('preserves missing vs explicit null worker focus hints in ensure commands', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    await handler(
      { sender: mainWebContents },
      {
        command: { type: 'ensure-orca-workers-tab', sessionId: 's1', focusTab: true },
        allowOpen: true,
      },
    );
    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'ensure-orca-workers-tab',
          sessionId: 's1',
          focusWorkerSessionId: null,
          focusTab: true,
        },
        allowOpen: false,
      },
    );
    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'ensure-orca-workers-tab',
          sessionId: 's1',
          focusWorkerSessionId: undefined,
          focusTab: true,
        },
        allowOpen: true,
      },
    );

    expect(controller.routeCommand).toHaveBeenNthCalledWith(1, {
      command: { type: 'ensure-orca-workers-tab', sessionId: 's1', focusTab: true },
      allowOpen: true,
    });
    expect(controller.routeCommand).toHaveBeenNthCalledWith(2, {
      command: {
        type: 'ensure-orca-workers-tab',
        sessionId: 's1',
        focusWorkerSessionId: null,
        focusTab: true,
      },
      allowOpen: false,
    });
    expect(controller.routeCommand).toHaveBeenNthCalledWith(3, {
      command: { type: 'ensure-orca-workers-tab', sessionId: 's1', focusTab: true },
      allowOpen: true,
    });
  });

  it('validates and forwards worker search jumps and web-browser open commands', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const searchJump = {
      kind: 'conversation-search',
      sessionId: 'worker-1',
      messageId: 'message-1',
      messageIdKind: 'clientId',
      messageClientId: 'message-1',
    };

    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'ensure-orca-workers-tab',
          sessionId: 'lead-1',
          focusWorkerSessionId: 'worker-1',
          searchJump,
          focusTab: true,
        },
        allowOpen: true,
      },
    );
    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'open-web-browser',
          sessionId: 'lead-1',
          url: 'https://example.com/',
        },
        allowOpen: true,
      },
    );

    expect(controller.routeCommand).toHaveBeenNthCalledWith(1, {
      command: {
        type: 'ensure-orca-workers-tab',
        sessionId: 'lead-1',
        focusWorkerSessionId: 'worker-1',
        searchJump,
        focusTab: true,
      },
      allowOpen: true,
    });
    expect(controller.routeCommand).toHaveBeenNthCalledWith(2, {
      command: {
        type: 'open-web-browser',
        sessionId: 'lead-1',
        url: 'https://example.com/',
      },
      allowOpen: true,
    });

    await expect(
      handler(
        { sender: mainWebContents },
        {
          command: {
            type: 'ensure-orca-workers-tab',
            sessionId: 'lead-1',
            searchJump: { kind: 'conversation-search' },
          },
          allowOpen: true,
        },
      ),
    ).rejects.toThrow(/searchJump/);
  });

  it('validates and forwards the turn-review host bucket session', async () => {
    // 协同面板里 worker 流的审查入口带宿主(lead)桶。sanitizer 重建命令对象,
    // 漏透传 hostSessionId 会让 detached 窗口路径退回 worker 的不可见桶。
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);

    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'open-turn-review',
          sessionId: 'worker-1',
          changeSetIds: ['change-1'],
          requestNonce: 1,
          hostSessionId: 'lead-1',
        },
        allowOpen: true,
      },
    );
    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'open-turn-review',
          sessionId: 'worker-1',
          changeSetIds: ['change-1'],
          requestNonce: 2,
        },
        allowOpen: true,
      },
    );

    expect(controller.routeCommand).toHaveBeenNthCalledWith(1, {
      command: {
        type: 'open-turn-review',
        sessionId: 'worker-1',
        changeSetIds: ['change-1'],
        selectedDiffId: null,
        selectedPath: null,
        requestNonce: 1,
        hostSessionId: 'lead-1',
      },
      allowOpen: true,
    });
    expect(controller.routeCommand).toHaveBeenNthCalledWith(2, {
      command: {
        type: 'open-turn-review',
        sessionId: 'worker-1',
        changeSetIds: ['change-1'],
        selectedDiffId: null,
        selectedPath: null,
        requestNonce: 2,
        hostSessionId: null,
      },
      allowOpen: true,
    });

    await expect(
      handler(
        { sender: mainWebContents },
        {
          command: {
            type: 'open-turn-review',
            sessionId: 'worker-1',
            changeSetIds: ['change-1'],
            requestNonce: 3,
            hostSessionId: 42,
          },
          allowOpen: true,
        },
      ),
    ).rejects.toThrow(/hostSessionId/);
  });

  it('validates and forwards external-file browser commands', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);

    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'open-file-browser',
          sessionId: 's1',
          absPath: 'C:\\tmp\\note.md',
          targetKind: 'external-file',
        },
        allowOpen: true,
      },
    );

    expect(controller.routeCommand).toHaveBeenCalledWith({
      command: {
        type: 'open-file-browser',
        sessionId: 's1',
        absPath: 'C:\\tmp\\note.md',
        targetKind: 'external-file',
      },
      allowOpen: true,
    });

    await expect(
      handler(
        { sender: mainWebContents },
        {
          command: {
            type: 'open-file-browser',
            sessionId: 's1',
            targetKind: 'external-file',
          },
          allowOpen: true,
        },
      ),
    ).rejects.toThrow(/command.absPath required/);
  });

  it('drops commands from secondary renderers but still validates their payloads', async () => {
    const controller = makeController();
    const { handler } = registerController(controller);

    await expect(
      handler(
        { sender: { id: 2 } },
        {
          command: { type: 'open-terminal', sessionId: 'secondary-session' },
          allowOpen: true,
        },
      ),
    ).resolves.toBe('stale-context');
    expect(controller.routeCommand).not.toHaveBeenCalled();

    await expect(
      handler(
        { sender: { id: 2 } },
        { command: { type: 'open-terminal', sessionId: '' }, allowOpen: true },
      ),
    ).rejects.toThrow(/command.sessionId must be a 1–128 character string/);
    await expect(
      handler(
        { sender: { id: 2 } },
        { command: { type: 'open-terminal', sessionId: 'x'.repeat(129) }, allowOpen: true },
      ),
    ).rejects.toThrow(/1–128/);
  });

  it('forwards userInitiated when present and omits it when absent', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-web-browser', sessionId: 's1', url: 'https://x.test/' };

    await handler({ sender: mainWebContents }, { command, allowOpen: true, userInitiated: false });
    await handler({ sender: mainWebContents }, { command, allowOpen: true });

    expect(controller.routeCommand).toHaveBeenNthCalledWith(1, {
      command,
      allowOpen: true,
      userInitiated: false,
    });
    // 缺省不注入字段 —— controller 侧自己按 "!== false" 兜到用户手势语义。
    expect(controller.routeCommand).toHaveBeenNthCalledWith(2, { command, allowOpen: true });

    await expect(
      handler({ sender: mainWebContents }, { command, allowOpen: true, userInitiated: 'yes' }),
    ).rejects.toThrow(/request.userInitiated/);
  });

  it('requires a provider-scoped Subagent focus and forwards the pair together', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);

    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'open-subagents-tab',
          sessionId: 's1',
          focusRunId: 'shared-native-id',
          focusProvider: 'codex',
          focusTab: true,
        },
        allowOpen: true,
      },
    );

    expect(controller.routeCommand).toHaveBeenCalledWith({
      command: {
        type: 'open-subagents-tab',
        sessionId: 's1',
        focusRunId: 'shared-native-id',
        focusProvider: 'codex',
        focusTab: true,
      },
      allowOpen: true,
    });

    await expect(
      handler(
        { sender: mainWebContents },
        {
          command: {
            type: 'open-subagents-tab',
            sessionId: 's1',
            focusRunId: 'shared-native-id',
          },
          allowOpen: true,
        },
      ),
    ).rejects.toThrow(/focusRunId and command.focusProvider/);
    await expect(
      handler(
        { sender: mainWebContents },
        {
          command: {
            type: 'open-subagents-tab',
            sessionId: 's1',
            focusRunId: 'shared-native-id',
            focusProvider: 'other-harness',
          },
          allowOpen: true,
        },
      ),
    ).rejects.toThrow(/focusProvider/);
  });

  it('open payload:缺省/空 = 用户手势;显式 false 透传;野值拒绝', async () => {
    const controller = makeController();
    const { mainWebContents } = registerController(controller);
    const handlers = (
      ipcMain as unknown as { __handlers: Map<string, (e: unknown, p: unknown) => unknown> }
    ).__handlers;
    const open = handlers.get(MAKER_INVOKE.RSB_WINDOW_OPEN);
    if (!open) throw new Error('RSB_WINDOW_OPEN handler not registered');
    const mainEvent = { sender: mainWebContents };

    open(mainEvent, undefined);
    open(mainEvent, {});
    open(mainEvent, { userInitiated: false });
    open(mainEvent, { userInitiated: false, sessionId: 'agent-session' });

    expect(controller.open).toHaveBeenNthCalledWith(1, { userInitiated: true });
    expect(controller.open).toHaveBeenNthCalledWith(2, { userInitiated: true });
    expect(controller.open).toHaveBeenNthCalledWith(3, { userInitiated: false });
    expect(controller.open).toHaveBeenNthCalledWith(4, {
      userInitiated: false,
      sessionId: 'agent-session',
    });

    expect(() => open(mainEvent, { userInitiated: 1 })).toThrow(/options.userInitiated/);
    expect(() => open(mainEvent, { sessionId: '' })).toThrow(/options.sessionId/);
    expect(() => open(mainEvent, { sessionId: 'x'.repeat(129) })).toThrow(/1–128/);

    (controller.open as ReturnType<typeof vi.fn>).mockClear();
    open({ sender: { id: 99 } }, { userInitiated: false, sessionId: 'other-session' });
    expect(controller.open).not.toHaveBeenCalled();
  });

  it('accepts a memory-only tab handoff only from the detached sidebar sender', () => {
    const controller = makeController();
    const sidebarWebContents = { id: 3 };
    controller.getState.mockReturnValue({ detached: true, lastOpen: true, open: true });
    controller.getSidebarWebContents.mockReturnValue(sidebarWebContents);
    registerController(controller);
    const handlers = (
      ipcMain as unknown as { __handlers: Map<string, (e: unknown, p: unknown, h?: unknown) => unknown> }
    ).__handlers;
    const setDetached = handlers.get(MAKER_INVOKE.RSB_WINDOW_SET_DETACHED);
    if (!setDetached) throw new Error('RSB_WINDOW_SET_DETACHED handler not registered');
    const handoff = {
      snapshots: [
        {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'web-browser', state: { url: 'https://example.com' } }],
          activeTabId: 't1',
          persistable: false,
        },
      ],
    };

    setDetached({ sender: sidebarWebContents }, false, handoff);
    expect(controller.setDetached).toHaveBeenCalledWith(false, handoff);

    expect(() => setDetached({ sender: { id: 4 } }, false, handoff)).toThrow(/sender/);
    expect(() => setDetached({ sender: sidebarWebContents }, false, {
      snapshots: [{ sessionId: 's1', tabs: [], activeTabId: null, persistable: true }],
    })).toThrow(/non-persistable/);
  });

  it('accepts a memory-only tab handoff for detach only from the main window sender', () => {
    const controller = makeController();
    const sidebarWebContents = { id: 3 };
    controller.getState.mockReturnValue({ detached: false, lastOpen: false, open: false });
    controller.getSidebarWebContents.mockReturnValue(sidebarWebContents);
    const { mainWebContents } = registerController(controller);
    const handlers = (
      ipcMain as unknown as {
        __handlers: Map<string, (e: unknown, p: unknown, h?: unknown) => unknown>;
      }
    ).__handlers;
    const setDetached = handlers.get(MAKER_INVOKE.RSB_WINDOW_SET_DETACHED);
    if (!setDetached) throw new Error('RSB_WINDOW_SET_DETACHED handler not registered');
    const handoff = {
      snapshots: [
        {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'web-browser', state: { url: 'about:blank' } }],
          activeTabId: 't1',
          persistable: false,
        },
      ],
    };

    setDetached({ sender: mainWebContents }, true, handoff);
    expect(controller.setDetached).toHaveBeenCalledWith(true, handoff);
    expect(() => setDetached({ sender: sidebarWebContents }, true, handoff)).toThrow(/main window/);
  });

  it('requires an explicit allowOpen boolean in the IPC envelope', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);

    await expect(
      handler(
        { sender: mainWebContents },
        { command: { type: 'open-terminal', sessionId: 's1' } },
      ),
    ).rejects.toThrow(/request.allowOpen/);
  });

  // 测试价值:
  // - 生产入口与可观察结果: RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL / RSB_WINDOW_MERGE_BACK_READY_CHANNEL IPC
  //   授权边界；验证仅主窗可发起 prepareMergeBack、仅分离侧栏窗可回执 mergeBackReady，且非法 requestId 抛 INVALID_PARAMS。
  // - Bug／规则依据: electron-security-and-process-boundaries.md §5 与 PR #15325 (#4793121216)。
  // - 现有覆盖缺口: 新增整栏合并握手通道，需锁定 sender 归属与参数校验。
  // - 最小失败输入: 非主窗调用 prepareMergeBack、非子窗或空字符串调用 mergeBackReady。
  // - tier: unit。
  it('enforces main-window and detached-sidebar sender boundaries on merge-back handshake IPC', async () => {
    const controller = makeController();
    const sidebarWebContents = { id: 3 };
    controller.getSidebarWebContents.mockReturnValue(sidebarWebContents);
    const { mainWebContents } = registerController(controller);
    const handlers = (
      ipcMain as unknown as {
        __handlers: Map<string, (e: unknown, payload?: unknown) => unknown>;
      }
    ).__handlers;
    const prepare = handlers.get(RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL);
    const cancel = handlers.get(RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL);
    const ready = handlers.get(RSB_WINDOW_MERGE_BACK_READY_CHANNEL);
    if (!prepare || !cancel || !ready) throw new Error('merge-back handshake IPC handlers not registered');

    await prepare({ sender: sidebarWebContents });
    expect(controller.prepareMergeBack).not.toHaveBeenCalled();

    await prepare({ sender: mainWebContents });
    expect(controller.prepareMergeBack).toHaveBeenCalledTimes(1);

    await prepare({ sender: mainWebContents }, { tabIds: ['g_mivo'], reason: 'popout' });
    expect(controller.prepareMergeBack).toHaveBeenLastCalledWith({
      tabIds: ['g_mivo'],
      reason: 'popout',
    });
    expect(() =>
      prepare({ sender: mainWebContents }, { reason: 'bogus' }),
    ).toThrow(/prepareMergeBack reason/);
    expect(() =>
      prepare({ sender: mainWebContents }, { tabIds: [''] }),
    ).toThrow(/prepareMergeBack tabIds/);

    await cancel({ sender: sidebarWebContents });
    expect(controller.cancelMergeBackPrepare).not.toHaveBeenCalled();

    await cancel({ sender: mainWebContents });
    expect(controller.cancelMergeBackPrepare).toHaveBeenCalledTimes(1);

    expect(() => ready({ sender: sidebarWebContents }, '')).toThrow(/requestId/);
    expect(() => ready({ sender: sidebarWebContents }, 123)).toThrow(/requestId/);
    ready({ sender: mainWebContents }, 'rsb-merge-back-1');
    expect(controller.markMergeBackReady).not.toHaveBeenCalled();

    ready({ sender: sidebarWebContents }, 'rsb-merge-back-1');
    expect(controller.markMergeBackReady).toHaveBeenCalledWith(sidebarWebContents, 'rsb-merge-back-1');
  });
});
