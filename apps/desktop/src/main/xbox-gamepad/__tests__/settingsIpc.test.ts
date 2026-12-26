import { describe, expect, it, vi } from 'vitest';

import {
  createXboxGamepadDefaultSettings,
  emptyGamepadDevice,
  GAMEPAD_FAMILIES,
  type GamepadAccessoriesState,
  type XboxGamepadSettings,
} from '../../../shared/xboxGamepad.js';
import { createXboxGamepadSettingsIpc } from '../settingsIpc.js';

function accessories(settings: XboxGamepadSettings): GamepadAccessoriesState {
  return Object.fromEntries(
    GAMEPAD_FAMILIES.map((family) => [
      family,
      {
        connectionStatus: 'disabled' as const,
        devicePresent: true,
        deviceName: family,
        device: emptyGamepadDevice(family),
        settings,
      },
    ]),
  ) as GamepadAccessoriesState;
}

describe('Xbox gamepad settings IPC', () => {
  it('enables one accessory through a trusted sender', () => {
    let settings = createXboxGamepadDefaultSettings();
    const applySettings = vi.fn();
    const handlers = createXboxGamepadSettingsIpc({
      assertTrustedSender: vi.fn(),
      getState: () => accessories(settings),
      writeSettings: (_family, patch) => {
        settings = { ...settings, ...patch, layout: patch.layout ?? settings.layout };
        return settings;
      },
      resetSettings: () => {
        settings = createXboxGamepadDefaultSettings();
        return settings;
      },
      applySettings,
      probeDevice: vi.fn(),
      setLayoutPreviewActive: vi.fn(),
    });

    const next = handlers.set({}, 'playstation', { deviceEnabled: true });
    expect(next.playstation.settings.deviceEnabled).toBe(true);
    expect(applySettings).toHaveBeenCalledWith(
      'playstation',
      expect.objectContaining({ deviceEnabled: true }),
    );
  });

  it('accepts a remapped layout', () => {
    let settings = createXboxGamepadDefaultSettings();
    const handlers = createXboxGamepadSettingsIpc({
      assertTrustedSender: vi.fn(),
      getState: () => accessories(settings),
      writeSettings: (_family, patch) => {
        settings = { ...settings, ...patch, layout: patch.layout ?? settings.layout };
        return settings;
      },
      resetSettings: () => settings,
      applySettings: vi.fn(),
      probeDevice: vi.fn(),
      setLayoutPreviewActive: vi.fn(),
    });
    const layout = createXboxGamepadDefaultSettings().layout;
    layout.buttons.a = { type: 'command', commandId: 'newTask' };
    const next = handlers.set({}, 'xbox', { layout });
    expect(next.xbox.settings.layout.buttons.a).toEqual({ type: 'command', commandId: 'newTask' });
  });

  it.each(GAMEPAD_FAMILIES)(
    'accepts local and cross-computer bot bindings on buttons for %s',
    (family) => {
      let settings = createXboxGamepadDefaultSettings();
      const handlers = createXboxGamepadSettingsIpc({
        assertTrustedSender: vi.fn(),
        getState: () => accessories(settings),
        writeSettings: (_family, patch) => {
          settings = { ...settings, ...patch, layout: patch.layout ?? settings.layout };
          return settings;
        },
        resetSettings: () => settings,
        applySettings: vi.fn(),
        probeDevice: vi.fn(),
        setLayoutPreviewActive: vi.fn(),
      });
      const layout = createXboxGamepadDefaultSettings().layout;
      layout.buttons.a = { type: 'bot', botId: 'bot-local' };
      layout.buttons.ls = { type: 'bot', botId: 'bot-remote', deviceId: 'mac-studio' };
      const next = handlers.set({}, family, { layout });
      expect(next[family].settings.layout.buttons.a).toEqual({ type: 'bot', botId: 'bot-local' });
      expect(next[family].settings.layout.buttons.ls).toEqual({
        type: 'bot',
        botId: 'bot-remote',
        deviceId: 'mac-studio',
      });
    },
  );

  it('rejects malformed bot bindings and bot bindings on analog stick directions', () => {
    const writeSettings = vi.fn();
    const handlers = createXboxGamepadSettingsIpc({
      assertTrustedSender: vi.fn(),
      getState: vi.fn(),
      writeSettings,
      resetSettings: vi.fn(),
      applySettings: vi.fn(),
      probeDevice: vi.fn(),
      setLayoutPreviewActive: vi.fn(),
    });

    const badBotLayout = createXboxGamepadDefaultSettings().layout;
    badBotLayout.buttons.a = { type: 'bot', botId: '' };
    expect(() => handlers.set({}, 'xbox', { layout: badBotLayout })).toThrow('[INVALID_PARAMS]');

    const badDeviceLayout = createXboxGamepadDefaultSettings().layout;
    badDeviceLayout.buttons.a = { type: 'bot', botId: 'bot-1', deviceId: '' };
    expect(() => handlers.set({}, 'playstation', { layout: badDeviceLayout })).toThrow(
      '[INVALID_PARAMS]',
    );

    const extraKeyLayout = createXboxGamepadDefaultSettings().layout;
    (extraKeyLayout.buttons as Record<string, unknown>).a = {
      type: 'bot',
      botId: 'bot-1',
      prompt: 'never',
    };
    expect(() => handlers.set({}, 'nintendo', { layout: extraKeyLayout })).toThrow(
      '[INVALID_PARAMS]',
    );

    const stickBotLayout = createXboxGamepadDefaultSettings().layout;
    stickBotLayout.sticks.left.directions.up = { type: 'bot', botId: 'bot-1' };
    expect(() => handlers.set({}, 'generic', { layout: stickBotLayout })).toThrow(
      '[INVALID_PARAMS]',
    );
    expect(writeSettings).not.toHaveBeenCalled();
  });

  it('rejects unknown settings keys', () => {
    const handlers = createXboxGamepadSettingsIpc({
      assertTrustedSender: vi.fn(),
      getState: vi.fn(),
      writeSettings: vi.fn(),
      resetSettings: vi.fn(),
      applySettings: vi.fn(),
      probeDevice: vi.fn(),
      setLayoutPreviewActive: vi.fn(),
    });
    expect(() => handlers.set({}, 'xbox', { rumble: true })).toThrow('[INVALID_PARAMS]');
  });

  it('forwards the renderer event when toggling layout preview', () => {
    const setLayoutPreviewActive = vi.fn();
    const event = { sender: { id: 9 } };
    const handlers = createXboxGamepadSettingsIpc({
      assertTrustedSender: vi.fn(),
      getState: vi.fn(),
      writeSettings: vi.fn(),
      resetSettings: vi.fn(),
      applySettings: vi.fn(),
      probeDevice: vi.fn(),
      setLayoutPreviewActive,
    });

    handlers.setLayoutPreviewActive(event, true);
    expect(setLayoutPreviewActive).toHaveBeenCalledWith(true, 'xbox', event);
    handlers.setLayoutPreviewActive(event, { active: true, family: 'nintendo' });
    expect(setLayoutPreviewActive).toHaveBeenCalledWith(true, 'nintendo', event);
  });
});
