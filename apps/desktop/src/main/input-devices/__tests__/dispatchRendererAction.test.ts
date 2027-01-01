import { describe, expect, it, vi } from 'vitest';

import { WORKLOUDER_CODEX_ACTION_CHANNEL } from '../../../shared/workLouderCodex.js';
import {
  createInputDeviceRendererActionDispatcher,
  type SendableInputDeviceWindow,
} from '../dispatchRendererAction.js';

function createFakeWindow(overrides: { destroyed?: boolean; loading?: boolean } = {}) {
  const send = vi.fn();
  const win: SendableInputDeviceWindow = {
    isDestroyed: () => overrides.destroyed ?? false,
    webContents: {
      isDestroyed: () => overrides.destroyed ?? false,
      isLoading: () => overrides.loading ?? false,
      send,
    },
  };
  return { win, send };
}

describe('createInputDeviceRendererActionDispatcher', () => {
  it('attaches ownerStamp and focuses the main window when dispatching a bot action', () => {
    const { win, send } = createFakeWindow();
    const focusMainWindow = vi.fn();
    const onUndelivered = vi.fn();
    const dispatch = createInputDeviceRendererActionDispatcher({
      resolveWindow: () => win,
      canDispatchBot: () => true,
      getOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 4 }),
      focusMainWindow,
      openExternalUrl: vi.fn(async () => undefined),
      onExternalUrlError: vi.fn(),
      onUndelivered,
    });

    dispatch({ type: 'bot', botId: 'bot-alpha', deviceId: 'mac-mini' });

    expect(send).toHaveBeenCalledWith(WORKLOUDER_CODEX_ACTION_CHANNEL, {
      type: 'bot',
      botId: 'bot-alpha',
      deviceId: 'mac-mini',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 4 },
    });
    expect(focusMainWindow).toHaveBeenCalledTimes(1);
    expect(onUndelivered).not.toHaveBeenCalled();
  });

  it('drops bot actions during account switch boundary and never falls back to system input', () => {
    const { win, send } = createFakeWindow();
    const focusMainWindow = vi.fn();
    const onUndelivered = vi.fn();
    const dispatch = createInputDeviceRendererActionDispatcher({
      resolveWindow: () => win,
      canDispatchBot: () => false,
      getOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 4 }),
      focusMainWindow,
      openExternalUrl: vi.fn(async () => undefined),
      onExternalUrlError: vi.fn(),
      onUndelivered,
    });

    dispatch({ type: 'bot', botId: 'bot-alpha' });

    expect(send).not.toHaveBeenCalled();
    expect(focusMainWindow).not.toHaveBeenCalled();
    expect(onUndelivered).not.toHaveBeenCalled();
  });

  it('skips focusing when the target window is still loading or focus is false', () => {
    const loading = createFakeWindow({ loading: true });
    const ready = createFakeWindow();
    const focusMainWindow = vi.fn();
    const dispatchLoading = createInputDeviceRendererActionDispatcher({
      resolveWindow: () => loading.win,
      canDispatchBot: () => true,
      getOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      focusMainWindow,
      openExternalUrl: vi.fn(async () => undefined),
      onExternalUrlError: vi.fn(),
    });

    dispatchLoading({ type: 'bot', botId: 'bot-alpha' });
    expect(loading.send).not.toHaveBeenCalled();
    expect(focusMainWindow).not.toHaveBeenCalled();

    const dispatchReady = createInputDeviceRendererActionDispatcher({
      resolveWindow: () => ready.win,
      canDispatchBot: () => true,
      getOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      focusMainWindow,
      openExternalUrl: vi.fn(async () => undefined),
      onExternalUrlError: vi.fn(),
    });
    dispatchReady({ type: 'bot', botId: 'bot-alpha' }, false);
    expect(ready.send).toHaveBeenCalledTimes(1);
    expect(focusMainWindow).not.toHaveBeenCalled();
  });

  it('routes non-bot actions to the resolved window and falls back to onUndelivered when absent', () => {
    const { win, send } = createFakeWindow();
    const onUndelivered = vi.fn();
    let target: SendableInputDeviceWindow | null = win;
    const dispatch = createInputDeviceRendererActionDispatcher({
      resolveWindow: () => target,
      canDispatchBot: () => true,
      getOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      focusMainWindow: vi.fn(),
      openExternalUrl: vi.fn(async () => undefined),
      onExternalUrlError: vi.fn(),
      onUndelivered,
    });

    dispatch({ type: 'command', commandId: 'composer.submit' });
    expect(send).toHaveBeenCalledWith(WORKLOUDER_CODEX_ACTION_CHANNEL, {
      type: 'command',
      commandId: 'composer.submit',
    });
    expect(onUndelivered).not.toHaveBeenCalled();

    target = null;
    dispatch({ type: 'command', commandId: 'toggleTerminal' });
    expect(onUndelivered).toHaveBeenCalledWith({ type: 'command', commandId: 'toggleTerminal' });
  });

  it('opens external-url actions through openExternalUrl and reports failures', async () => {
    const onExternalUrlError = vi.fn();
    const openExternalUrl = vi.fn(async () => {
      throw new Error('blocked');
    });
    const dispatch = createInputDeviceRendererActionDispatcher({
      resolveWindow: () => null,
      canDispatchBot: () => true,
      getOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      focusMainWindow: vi.fn(),
      openExternalUrl,
      onExternalUrlError,
    });

    dispatch({ type: 'external-url', url: 'https://example.com' });
    await Promise.resolve();
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com');
    expect(onExternalUrlError).toHaveBeenCalledTimes(1);
  });
});
