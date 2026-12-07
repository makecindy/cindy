import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createXboxGamepadDefaultLayout,
  GAMEPAD_FAMILIES,
} from '../../../shared/xboxGamepad.js';

const state = vi.hoisted(() => ({
  root: '',
  owner: 'owner-a',
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  ownerScopedUserDataPath: (fileName: string) => path.join(state.root, state.owner, fileName),
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

import {
  inspectXboxGamepadSettings,
  readXboxGamepadSettings,
  writeXboxGamepadSettingsPatch,
} from '../settingsStore.js';

describe('xbox-gamepad settingsStore', () => {
  beforeEach(() => {
    state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gamepad-settings-store-'));
    state.owner = 'owner-a';
  });

  afterEach(() => {
    fs.rmSync(state.root, { recursive: true, force: true });
  });

  it.each(GAMEPAD_FAMILIES)(
    'round-trips local and cross-computer bot bindings for %s while keeping legacy defaults intact',
    (family) => {
      const layout = createXboxGamepadDefaultLayout();
      layout.buttons.a = { type: 'bot', botId: 'bot-local' };
      layout.buttons.rb = { type: 'bot', botId: 'bot-remote', deviceId: 'mac-studio' };

      const saved = writeXboxGamepadSettingsPatch(family, { layout });
      expect(saved.layout.buttons.a).toEqual({ type: 'bot', botId: 'bot-local' });
      expect(saved.layout.buttons.rb).toEqual({
        type: 'bot',
        botId: 'bot-remote',
        deviceId: 'mac-studio',
      });
      expect(saved.layout.buttons.lt).toEqual({ type: 'voice' });

      const reloaded = readXboxGamepadSettings(family);
      expect(reloaded.layout.buttons.a).toEqual({ type: 'bot', botId: 'bot-local' });
      expect(reloaded.layout.buttons.rb).toEqual({
        type: 'bot',
        botId: 'bot-remote',
        deviceId: 'mac-studio',
      });
    },
  );

  it('strips bot bindings on stick directions during normalization without breaking legacy button bindings', () => {
    const ownerDir = path.join(state.root, state.owner);
    fs.mkdirSync(ownerDir, { recursive: true });
    fs.writeFileSync(
      path.join(ownerDir, 'xbox-gamepad-settings.json'),
      JSON.stringify({
        deviceEnabled: true,
        layout: {
          version: 1,
          buttons: {
            a: { type: 'command', commandId: 'newTask' },
            b: { type: 'bot', botId: 'bot-saved' },
          },
          sticks: {
            left: {
              mode: 'custom',
              directions: {
                up: { type: 'bot', botId: 'should-strip' },
                down: { type: 'command', commandId: 'session.selectNext' },
              },
            },
          },
        },
      }),
    );

    const inspected = inspectXboxGamepadSettings(ownerDir, 'xbox');
    expect(inspected.status).toBe('ready');
    if (inspected.status === 'ready') {
      expect(inspected.value.layout.buttons.a).toEqual({ type: 'command', commandId: 'newTask' });
      expect(inspected.value.layout.buttons.b).toEqual({ type: 'bot', botId: 'bot-saved' });
      expect(inspected.value.layout.sticks.left.directions.up).toBeNull();
      expect(inspected.value.layout.sticks.left.directions.down).toEqual({
        type: 'command',
        commandId: 'session.selectNext',
      });
    }
  });

  it('isolates cached gamepad bot bindings when the active account owner changes', () => {
    const layout = createXboxGamepadDefaultLayout();
    layout.buttons.a = { type: 'bot', botId: 'owner-a-bot' };
    writeXboxGamepadSettingsPatch('playstation', { layout });
    expect(readXboxGamepadSettings('playstation').layout.buttons.a).toEqual({
      type: 'bot',
      botId: 'owner-a-bot',
    });

    state.owner = 'owner-b';
    expect(readXboxGamepadSettings('playstation').layout.buttons.a).toEqual({
      type: 'command',
      commandId: 'composer.submit',
    });
  });
});
