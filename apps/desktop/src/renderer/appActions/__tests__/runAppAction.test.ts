// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appActionHandlers, previewAppAction, runAppAction } from '..';
import { APP_ACTIONS } from '../../../shared/appActions';
import { appActionConfirmKey, appActionRisk, type AppActionDefinition } from '../../../shared/appActions/define';
import zhCN from '../../i18n/locales/zh-CN/common.json';

const behavior = {
  getLoginItem: vi.fn(async () => ({ available: true, enabled: false, requiresApproval: false })),
  setLoginItem: vi.fn(async () => undefined),
  getMenubarState: vi.fn(async () => ({ available: true, enabled: true })),
  setMenubarEnabled: vi.fn(async () => undefined),
  setWindowsCloseBehavior: vi.fn(async () => undefined),
  getAwayGuardState: vi.fn(async () => ({ available: true, enabled: false, delaySeconds: null, appearance: 'default', permission: 'granted' })),
  setAwayGuardAppearance: vi.fn(async () => undefined),
};
const playlist = vi.fn<(request: unknown) => Promise<unknown>>(async () => ({ entries: [] }));

beforeEach(() => {
  Object.assign(window, { electronAPI: { platform: 'darwin', windowBehavior: behavior, appearanceSettings: { wallpaperPlaylist: playlist } } });
});
afterEach(() => { vi.clearAllMocks(); localStorage.clear(); });

describe('running an app action in the window', () => {
  it('makes the same change as the Settings control and returns what is now in effect', async () => {
    await expect(runAppAction({ id: 'window.update', args: { openAtLogin: true } })).resolves
      .toMatchObject({ ok: true, result: { menuBar: { enabled: true } } });
    expect(behavior.setLoginItem).toHaveBeenCalledExactlyOnceWith(true);
    expect(behavior.setMenubarEnabled).not.toHaveBeenCalled();
    await expect(runAppAction({ id: 'chat-appearance.update', args: { vimMode: true, userBubble: 'sage' } })).resolves
      .toMatchObject({ ok: true, result: { vimMode: true, userBubble: 'sage' } });
    expect(localStorage.getItem('appearance.userBubbleColor')).toBe('sage');
  });

  it('refuses what this computer cannot do before changing anything', async () => {
    await expect(runAppAction({ id: 'window.update', args: { openAtLogin: true, closeBehavior: 'tray' } })).resolves
      .toMatchObject({ ok: false, code: 'NOT_AVAILABLE' });
    expect(behavior.setLoginItem).not.toHaveBeenCalled();
    await expect(runAppAction({ id: 'away.update', args: { cover: 'custom' } })).resolves
      .toMatchObject({ ok: false, code: 'COVER_IMAGE_REQUIRED' });
    expect(behavior.setAwayGuardAppearance).not.toHaveBeenCalled();
  });

  it('reports a failed call by its code and never passes its raw text on', async () => {
    playlist.mockRejectedValueOnce(new Error('/Users/someone/private.png could not be opened'));
    const reply = await runAppAction({ id: 'wallpaper.playlist', args: { type: 'next' } });
    expect(reply).toEqual({ ok: false, code: 'ACTION_FAILED' });
  });

  it('runs only registered actions with valid arguments', async () => {
    for (const request of [undefined, { id: 'toString', args: {} }, { id: 'window.update', args: {} }])
      await expect(runAppAction(request)).resolves.toMatchObject({ ok: false, code: 'ACTION_UNAVAILABLE' });
  });
});

describe('what the user sees before confirming', () => {
  it('asks before anything that lets other people do more, and not when the same setting is tightened', () => {
    const risk = (id: string, args: Record<string, unknown>) => {
      const definition = APP_ACTIONS[id as keyof typeof APP_ACTIONS] as AppActionDefinition;
      return appActionRisk(definition, definition.input.parse(args));
    };
    const companion = { groupId: 'group', actorId: 'actor' };
    for (const [id, opens, tightens] of [
      ['group.update-companion', { ...companion, idleGuestLimitEnabled: false }, { ...companion, idleGuestLimitEnabled: true }],
      ['group.update-companion', { ...companion, idleGuestLimitMax: 50 }, { ...companion, idleGuestLimitMax: 1 }],
      ['personal-bots.update', { channel: 'telegram', projectDir: '/work' }, { channel: 'telegram', projectDir: null }],
      ['official-bots.update', { defaultProject: 'work' }, { defaultProject: null }],
      ['plugin-engine.update', { key: 'engine', suspended: false }, { key: 'engine', suspended: true }],
      ['share.run-limits.update', { loosen: false, idleMinutes: 0 }, { loosen: false, idleMinutes: 30 }],
      ['share.run-limits.update', { loosen: false, guestHistoryDays: null }, { loosen: false, perDevice: 1 }],
    ] as const) {
      expect(risk(id, opens), id).toBe('confirm');
      expect(risk(id, tightens), id).toBe('change');
    }
  });

  it('names the real target instead of its id, and keeps the id when it cannot be found', async () => {
    Object.assign(window.electronAPI, { deviceLink: { listDevices: async () => ({ devices: [{ deviceId: 'dev-1', name: '书房 Mac' }] }) } });
    await expect(previewAppAction({ id: 'device.delete', args: { deviceId: 'dev-1' } })).resolves
      .toEqual({ ok: true, result: { deviceId: '书房 Mac (dev-1)' } });
    await expect(previewAppAction({ id: 'device.delete', args: { deviceId: 'dev-2' } })).resolves
      .toEqual({ ok: true, result: { deviceId: 'dev-2' } });
  });
});

describe('the action list', () => {
  const text = (key: string) => key.split('.').reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], zhCN);

  it('gives every action one owner, one implementation and a sentence to confirm', () => {
    expect(Object.keys(appActionHandlers).sort()).toEqual(Object.keys(APP_ACTIONS).sort());
    for (const [id, definition] of Object.entries(APP_ACTIONS)) {
      if (definition.risk === 'read' || definition.risk === 'change') continue;
      const states = definition.confirmSwitch ? [{ [definition.confirmSwitch]: true }, { [definition.confirmSwitch]: false }] : [{}];
      for (const args of states) expect(typeof text(appActionConfirmKey(id, definition, args)), id).toBe('string');
    }
  });
});
