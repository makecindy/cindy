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

vi.mock('../../rsb-browser-bridge/native-popup-surfaces.js', () => ({
  hasActiveRsbNativePopupSurfaces: vi.fn(() => false),
}));

import { ipcMain, type BrowserWindow } from 'electron';

import { beginAppSessionBoundary, getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { hasActiveRsbNativePopupSurfaces } from '../../rsb-browser-bridge/native-popup-surfaces.js';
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
  it.each([false, true])('blocks closing or changing sidebar placement with an active native popup, detached=%s', detached => {
    const controller = makeController();
    controller.getState.mockReturnValue({ detached });
    const { mainWebContents } = registerController(controller);
    const handlers = (ipcMain as unknown as {
      __handlers: Map<string, (event: { sender: unknown }, payload?: unknown) => unknown>;
    }).__handlers;
    const close = handlers.get(MAKER_INVOKE.RSB_WINDOW_CLOSE)!;
    const setDetached = handlers.get(MAKER_INVOKE.RSB_WINDOW_SET_DETACHED)!;
    const event = { sender: mainWebContents };
    const active = vi.mocked(hasActiveRsbNativePopupSurfaces);
    active.mockReturnValue(true);
    try {
      expect(() => close(event)).toThrow(/active browser popup/);
      expect(() => setDetached(event, !detached)).toThrow(/active browser popup/);
      expect(controller.close).not.toHaveBeenCalled();
      expect(controller.setDetached).not.toHaveBeenCalled();

      active.mockReturnValue(false);
      setDetached(event, !detached);
      close(event);
      expect(controller.setDetached).toHaveBeenCalledExactlyOnceWith(!detached, undefined);
      expect(controller.close).toHaveBeenCalledOnce();
    } finally {
      active.mockReturnValue(false);
    }
  });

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
  });
  it('preserves embedded plugin task and device together through the detached-window parser', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = { type: 'open-plugin-task', sessionId: 'parent', instanceId: 'sim', targetSessionId: 'child' };
    const send = (targetDeviceId: unknown) => handler({ sender: mainWebContents }, {
      command: { ...command, targetDeviceId },
      allowOpen: true,
    });
    await send('other-mac');
    expect(controller.routeCommand).toHaveBeenLastCalledWith({ command: { ...command, targetDeviceId: 'other-mac' }, allowOpen: true });
    await send(null);
    expect(controller.routeCommand).toHaveBeenLastCalledWith({ command: { ...command, targetDeviceId: null }, allowOpen: true });
    await expect(send(undefined)).rejects.toThrow('Invalid embedded plugin task target');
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

  it('routes bounded media references and playback positions to the detached sidebar', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const preview = { kind: 'video', src: 'cindy-media://blobs/clip.webm', name: 'Clip', time: 7.25 };
    const command = { type: 'open-media-preview', sessionId: 's1', preview };
    const send = (patch: Record<string, unknown>) => handler(
      { sender: mainWebContents },
      { command: { ...command, preview: { ...preview, ...patch } }, allowOpen: true },
    );
    await send({ extra: 'ignored' });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true });
    await send({ kind: 'audio', src: 'xdt-audio://local/?path=clip.mp3' });
    await send({ kind: 'model', src: 'cindy-media://blobs/model.glb', poster: 'cindy-media://blobs/poster.webp', time: undefined });
    for (const patch of [
      { kind: 'file' }, { src: 'file:///tmp/video' }, { src: 'data:video/webm;base64,AA==' },
      { kind: 'model', src: 'https://example.test/model.glb', time: undefined },
      { kind: 'model', src: 'cindy-media://blobs/model.glb', poster: 'data:image/png;base64,AA==', time: undefined },
      { poster: 'cindy-media://blobs/poster.webp' },
      { kind: 'image' }, { src: 'xdt-audio://local/?path=clip.mp3' },
      { src: 'https://example.test/' + '字'.repeat(6000) }, { time: -1 }, { time: Infinity },
    ]) {
      await expect(send(patch)).rejects.toThrow(/Invalid media preview/);
    }
    expect(controller.routeCommand).toHaveBeenCalledTimes(3);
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

  it('forwards the relay marker to the detached renderer under the current account only', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const ownerStamp = getActiveDataOwnerPushStamp();
    const command = {
      type: 'open-web-browser', sessionId: 's1', url: 'http://127.0.0.1:5555/relay/',
      pluginPreview: { instanceId: 'preview', ownerStamp, remoteCard: 'relay' },
    };
    const send = (pluginPreview: Record<string, unknown>) =>
      handler({ sender: mainWebContents }, { command: { ...command, pluginPreview }, allowOpen: true });

    await expect(send(command.pluginPreview)).resolves.toBe('routed');
    await expect(send({ ...command.pluginPreview, remoteCard: 'unknown' })).rejects.toThrow(/Invalid plugin preview context/);
    await expect(send({ ...command.pluginPreview, slot: 'bad slot!' })).rejects.toThrow(/Invalid plugin preview context/);
    await expect(send({ ...command.pluginPreview, reload: 'yes' })).rejects.toThrow(/Invalid plugin preview context/);
    await expect(send({ ...command.pluginPreview, ownerStamp: {
      ...ownerStamp, ownerGeneration: ownerStamp.ownerGeneration + 1,
    } })).resolves.toBe('stale-context');
    expect(controller.routeCommand).toHaveBeenCalledExactlyOnceWith({ command, allowOpen: true, userInitiated: false });
  });

  it('forwards validated slot, reload and pause flags in pluginPreview to detached sidebar window', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const ownerStamp = getActiveDataOwnerPushStamp();
    const command = {
      type: 'open-web-browser',
      sessionId: 's1',
      url: 'http://localhost:8792/_studio/?view=single',
      pluginPreview: { instanceId: '_root__taptap-play', ownerStamp, reuseExisting: true as const, slot: 'studio', reload: true as const, pauseWhenHidden: true as const },
    };
    await expect(handler({ sender: mainWebContents }, { command, allowOpen: true })).resolves.toBe('routed');
    expect(controller.routeCommand).toHaveBeenCalledWith({ command, allowOpen: true, userInitiated: false });
    const invalid = { ...command, pluginPreview: { ...command.pluginPreview, pauseWhenHidden: 'yes' } };
    await expect(handler({ sender: mainWebContents }, { command: invalid, allowOpen: true })).rejects.toThrow('INVALID_PARAMS');
  });

  it('routes ACP child focus once and drops the same request while switching accounts', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const command = {
      type: 'open-subagents-tab', sessionId: 'parent', focusRunId: 'child', focusProvider: 'acp', focusTab: true,
    };
    const click = () => handler({ sender: mainWebContents }, { command, allowOpen: true });
    await expect(click()).resolves.toBe('routed');
    const finish = beginAppSessionBoundary();
    try {
      await expect(click()).resolves.toBe('stale-context');
    } finally {
      finish();
    }
    expect(controller.routeCommand).toHaveBeenCalledExactlyOnceWith({ command, allowOpen: true });
  });

  it.each(['claude-code', 'codex', 'pi', 'acp'])('forwards the %s Subagent focus pair together', async (focusProvider) => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const request = {
      command: {
        type: 'open-subagents-tab',
        sessionId: 's1',
        focusRunId: 'shared-native-id',
        focusProvider,
        focusTab: true,
      },
      allowOpen: true,
    };
    await expect(handler({ sender: mainWebContents }, request)).resolves.toBe('routed');
    expect(controller.routeCommand).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('rejects incomplete or unknown Subagent focus pairs before routing', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);
    const send = (focus: Record<string, unknown>) => handler({ sender: mainWebContents }, {
      command: { type: 'open-subagents-tab', sessionId: 's1', ...focus },
      allowOpen: true,
    });
    await expect(send({ focusRunId: 'shared-native-id' })).rejects.toThrow(/focusRunId and command.focusProvider/);
    await expect(send({ focusProvider: 'acp' })).rejects.toThrow(/focusRunId and command.focusProvider/);
    await expect(send({ focusProvider: 'acp', focusRunId: '' })).rejects.toThrow(/focusRunId and command.focusProvider/);
    await expect(send({ focusProvider: 'other-harness', focusRunId: 'child' })).rejects.toThrow(/focusProvider/);
    expect(controller.routeCommand).not.toHaveBeenCalled();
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

  it('preserves, clips, and validates background task focus hints', async () => {
    const controller = makeController();
    const { handler, mainWebContents } = registerController(controller);

    const legacy = { type: 'open-background-tasks-tab', sessionId: 's1', focusTaskId: 'wf-1' };
    await handler({ sender: mainWebContents }, { command: legacy, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenCalledWith({ command: legacy, allowOpen: true });

    const bashCommand = {
      type: 'open-background-tasks-tab',
      sessionId: 's1',
      focusTaskId: 'bash-1',
      focusTaskKind: 'bash',
      focusTaskTitle: '运行单测',
      focusTaskCommand: 'pnpm test:unit',
    };
    await handler({ sender: mainWebContents }, { command: bashCommand, allowOpen: true });
    expect(controller.routeCommand).toHaveBeenLastCalledWith({
      command: bashCommand,
      allowOpen: true,
    });

    const longTitle = '标'.repeat(400);
    const longCmd = 'x'.repeat(6000);
    await handler(
      { sender: mainWebContents },
      {
        command: {
          type: 'open-background-tasks-tab',
          sessionId: 's1',
          focusTaskId: 'bash-long',
          focusTaskKind: 'bash',
          focusTaskTitle: longTitle,
          focusTaskCommand: longCmd,
        },
        allowOpen: true,
      },
    );
    expect(controller.routeCommand).toHaveBeenLastCalledWith({
      command: {
        type: 'open-background-tasks-tab',
        sessionId: 's1',
        focusTaskId: 'bash-long',
        focusTaskKind: 'bash',
        focusTaskTitle: longTitle.slice(0, 256),
        focusTaskCommand: longCmd.slice(0, 4096),
      },
      allowOpen: true,
    });

    for (const bad of [
      { focusTaskId: 'a'.repeat(300) },
      { focusTaskKind: 'workflow' },
      { focusTaskKind: 123 },
      { focusTaskTitle: 123 },
      { focusTaskCommand: { cmd: 'ls' } },
    ]) {
      await expect(
        handler(
          { sender: mainWebContents },
          {
            command: { type: 'open-background-tasks-tab', sessionId: 's1', focusTaskId: 'b-1', ...bad },
            allowOpen: true,
          },
        ),
      ).rejects.toThrow();
    }
  });
});
