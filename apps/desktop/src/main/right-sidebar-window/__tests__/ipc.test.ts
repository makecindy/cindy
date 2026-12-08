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
import { registerRsbWindowIpc } from '../ipc.js';
import type { RsbWindowController } from '../controller.js';

type RsbWindowControllerMock = RsbWindowController & {
  getState: ReturnType<typeof vi.fn>;
  getContext: ReturnType<typeof vi.fn>;
  getSidebarWebContents: ReturnType<typeof vi.fn>;
  getVisibleSidebarWebContents: ReturnType<typeof vi.fn>;
  routeCommand: ReturnType<typeof vi.fn>;
};

function makeController() {
  return {
    getState: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
    setDetached: vi.fn(),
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
  it('routes global plugin views without inventing a task scope', async () => {
    const controller = makeController(); const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-plugin-view', instanceId: 'planner', resourceViewId: 'board', resourceInput: { selected: 'one' } };
    await handler({ sender: mainWebContents }, { command, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true });
    for (const patch of [{ sessionId: 'wrong-task' }, { resourceViewId: '../bad' }, { resourceInput: [] }])
      await expect(handler({ sender: mainWebContents }, { command: { ...command, ...patch }, allowOpen: true })).rejects.toThrow();
  });
  it('preserves a named plugin resource in the original window command', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-plugin-task', sessionId: 's1', instanceId: 'planner', resourceViewId: 'board', resourceInput: { filter: 'open' }, resourceWorkingDir: '/repo/worktrees/selected' };
    await handler({ sender: mainWebContents }, { command, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true });
    await expect(handler({ sender: mainWebContents }, { command: { ...command, resourceInput: [] }, allowOpen: true })).rejects.toThrow();

    const fileOpenerAuth = {
      filePath: '/repo/docs/report.docx',
      workingDir: '/repo',
      ownerStamp: getActiveDataOwnerPushStamp(),
      approvalToken: 'approved:rev-1',
    };
    const fileOpenerCommand = {
      ...command,
      resourceInput: { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      fileOpenerAuth,
    };
    await handler({ sender: mainWebContents }, { command: fileOpenerCommand, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenLastCalledWith({
      command: fileOpenerCommand,
      allowOpen: true,
    });
    await expect(
      handler(
        { sender: mainWebContents },
        { command: { ...command, fileOpenerAuth }, allowOpen: true },
      ),
    ).rejects.toThrow();
    await expect(
      handler(
        { sender: mainWebContents },
        {
          command: {
            ...fileOpenerCommand,
            resourceInput: { path: '/etc/passwd', filePath: '/etc/passwd' },
          },
          allowOpen: true,
        },
      ),
    ).rejects.toThrow();
    await expect(
      handler(
        { sender: mainWebContents },
        { command: { type: 'open-plugin-task', sessionId: 's1', instanceId: 'planner', fileOpenerAuth }, allowOpen: true },
      ),
    ).rejects.toThrow();
    await expect(
      handler(
        { sender: mainWebContents },
        { command: { ...fileOpenerCommand, fileOpenerAuth: { ...fileOpenerAuth, filePath: '' } }, allowOpen: true },
      ),
    ).rejects.toThrow();
  });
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

  it('validates pluginFilePreviews in tab handoff and rejects mismatched inputs or invalid scope/session pairs', () => {
    const controller = makeController();
    const sidebarWebContents = { id: 3 };
    controller.getState.mockReturnValue({ detached: true, lastOpen: true, open: true });
    controller.getSidebarWebContents.mockReturnValue(sidebarWebContents);
    registerController(controller);
    const handlers = (
      ipcMain as unknown as {
        __handlers: Map<string, (e: unknown, p: unknown, h?: unknown) => unknown>;
      }
    ).__handlers;
    const setDetached = handlers.get(MAKER_INVOKE.RSB_WINDOW_SET_DETACHED);
    if (!setDetached) throw new Error('RSB_WINDOW_SET_DETACHED handler not registered');
    const fileOpenerAuth = {
      filePath: '/repo/docs/spec.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 2 },
      approvalToken: 'approved:v1',
      prefRevision: 4,
    };
    const validHandoff = {
      snapshots: [],
      pluginFilePreviews: [
        {
          sessionId: 's1',
          instanceId: 'sim',
          resourceViewId: 'board',
          scope: 'task' as const,
          resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
          fileOpenerAuth,
        },
        {
          sessionId: null,
          instanceId: 'sim',
          resourceViewId: 'viewer',
          scope: 'global' as const,
          resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
          fileOpenerAuth,
        },
      ],
    };

    setDetached({ sender: sidebarWebContents }, false, validHandoff);
    expect(controller.setDetached).toHaveBeenCalledWith(false, validHandoff);

    expect(() =>
      setDetached({ sender: sidebarWebContents }, false, {
        snapshots: [],
        pluginFilePreviews: [
          {
            ...validHandoff.pluginFilePreviews[0],
            resourceInput: { path: 'docs/spec.docx', filePath: '/etc/passwd' },
          },
        ],
      }),
    ).toThrow(/authorized filePath/);

    expect(() =>
      setDetached({ sender: sidebarWebContents }, false, {
        snapshots: [],
        pluginFilePreviews: [
          {
            ...validHandoff.pluginFilePreviews[0],
            sessionId: null,
          },
        ],
      }),
    ).toThrow(/sessionId/);

    expect(() =>
      setDetached({ sender: sidebarWebContents }, false, {
        snapshots: [],
        pluginFilePreviews: [
          {
            ...validHandoff.pluginFilePreviews[1],
            sessionId: 's1',
          },
        ],
      }),
    ).toThrow(/sessionId/);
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
});
