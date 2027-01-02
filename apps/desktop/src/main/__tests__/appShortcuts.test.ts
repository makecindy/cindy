import { describe, expect, it, vi } from 'vitest';

const shortcutBroadcast = vi.hoisted(() => vi.fn());
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const waylandConfigureShortcuts = vi.hoisted(() =>
  vi.fn(async () => ({
    ok: true,
    status: { isWayland: true, portalAvailable: true, triggers: {}, boundShortcuts: {} },
  })),
);
const voiceShortcutState = vi.hoisted(() => ({
  shortcut: null as {
    trigger: 'keyboard' | 'modifier';
    code: string;
    key: string;
    modifiers: { ctrl: boolean; alt: boolean; shift: boolean; meta: boolean; fn: boolean };
  } | null,
}));
vi.mock('electron', () => ({
  app: { getPath: () => '', isPackaged: false, getAppPath: () => '/app' },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: shortcutBroadcast } }] },
  ipcMain: {
    on: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
  },
}));
vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));
vi.mock('../i18n.desktop.js', () => ({
  t: (key: string) => key,
}));
vi.mock('../voice-input/VoiceInputDataStore.js', () => ({
  voiceInputDataStore: {
    getSnapshot: () => ({ settings: { shortcut: voiceShortcutState.shortcut } }),
  },
}));
vi.mock('../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js', () => ({
  waylandGlobalShortcutsService: {
    subscribeStatus: vi.fn(() => () => {}),
    getStatus: vi.fn(() => ({ isWayland: true, portalAvailable: true, triggers: {}, boundShortcuts: {} })),
    configureShortcuts: waylandConfigureShortcuts,
  },
}));
vi.mock('../app-shortcuts/AppShortcutStore.js', () => ({
  APP_SHORTCUTS_FILE_NAME: 'unused.json',
  AppShortcutStore: class { getOverrides() { return {}; } },
}));
import { registerAppShortcutIpc, setGlobalShortcutRegistrationFailures } from '../app-shortcuts';

import {
  APP_SHORTCUT_DEFINITIONS,
  appShortcutCombosEqual,
  appShortcutScopesOverlap,
  comboToElectronAccelerator,
  createAppShortcutComboFromEvent,
  findAppShortcutConflict,
  findInteractiveAppShortcutConflict,
  findYieldedAppShortcutReason,
  formatAppShortcutCombo,
  getAppShortcutDefinition,
  getEffectiveAppShortcuts,
  isAppShortcutAvailableOnPlatform,
  isAppShortcutComboBindable,
  isAppShortcutModifierCode,
  matchesAppShortcutComboQuery,
  matchesAppShortcutSearch,
  matchesElectronInput,
  matchesKeyboardEvent,
  normalizeAppShortcutCombo,
  normalizeAppShortcutOverrides,
  SWITCH_SESSION_SHORTCUT_IDS,
  tokenizeAppShortcutCombo,
  tokenizeAppShortcutModifiers,
  type AppShortcutCombo,
} from '../../shared/appShortcuts';
import { isMacReservedShortcut, isWindowsReservedShortcut } from '../../shared/keyboardReserved';

function combo(code: string, mods: Partial<AppShortcutCombo> = {}): AppShortcutCombo {
  return {
    code,
    meta: Boolean(mods.meta),
    ctrl: Boolean(mods.ctrl),
    alt: Boolean(mods.alt),
    shift: Boolean(mods.shift),
  };
}

function keyboardEvent(code: string, mods: Partial<AppShortcutCombo> = {}) {
  return {
    code,
    metaKey: Boolean(mods.meta),
    ctrlKey: Boolean(mods.ctrl),
    altKey: Boolean(mods.alt),
    shiftKey: Boolean(mods.shift),
  };
}

function electronInput(code: string, mods: Partial<AppShortcutCombo> = {}) {
  return {
    code,
    meta: Boolean(mods.meta),
    control: Boolean(mods.ctrl),
    alt: Boolean(mods.alt),
    shift: Boolean(mods.shift),
  };
}

describe('matching', () => {
  it('defaults to a main-window shortcut only on Windows and respects explicit bindings on every supported platform', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const effective = (overrides = {}, voice: AppShortcutCombo[] = []) =>
        getEffectiveAppShortcuts(overrides, platform, voice, true).get('show-main-window');
      const binding = combo('KeyC', { alt: true, meta: platform === 'darwin', ctrl: platform === 'win32' });
      expect(effective()).toEqual(platform === 'win32' ? [binding] : []);
      expect(effective({ 'show-main-window': binding })).toEqual([binding]);
      expect(effective({ 'region-screenshot': binding })).toEqual([]);
      expect(effective({}, [binding])).toEqual([]);
      expect(effective({ 'show-main-window': null })).toEqual([]);
      const custom = { 'show-main-window': combo('F17') };
      expect(effective(custom)).toEqual([custom['show-main-window']]);
      expect(effective(custom, [combo('F17')])).toEqual([]);
      expect(findYieldedAppShortcutReason('show-main-window', custom, platform, [combo('F17')], true)).toEqual({ kind: 'voice' });
    }
  });
  it('matches exact modifier state only', () => {
    const c = combo('KeyB', { meta: true });
    expect(matchesKeyboardEvent(keyboardEvent('KeyB', { meta: true }), c)).toBe(true);
    expect(matchesKeyboardEvent(keyboardEvent('KeyB', { meta: true, shift: true }), c)).toBe(false);
    expect(matchesKeyboardEvent(keyboardEvent('KeyB', { ctrl: true }), c)).toBe(false);
    expect(matchesKeyboardEvent(keyboardEvent('KeyC', { meta: true }), c)).toBe(false);
  });

  it('KeyboardEvent and Electron Input forms are symmetric for all registry defaults', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      for (const def of APP_SHORTCUT_DEFINITIONS) {
        if (!isAppShortcutAvailableOnPlatform(def.id, platform)) continue;
        for (const c of def.getDefaultCombos(platform)) {
          const pressedVariants: Array<Partial<AppShortcutCombo>> = [
            { meta: c.meta, ctrl: c.ctrl, alt: c.alt, shift: c.shift },
            { meta: !c.meta, ctrl: c.ctrl, alt: c.alt, shift: c.shift },
            { meta: c.meta, ctrl: c.ctrl, alt: c.alt, shift: !c.shift },
          ];
          for (const pressed of pressedVariants) {
            expect(matchesKeyboardEvent(keyboardEvent(c.code, pressed), c)).toBe(
              matchesElectronInput(electronInput(c.code, pressed), c),
            );
          }
        }
      }
    }
  });
});

describe('comboToElectronAccelerator', () => {
  it('maps letters, digits, punctuation and named keys', () => {
    expect(comboToElectronAccelerator(combo('KeyB', { meta: true }), 'darwin')).toBe('Command+B');
    expect(comboToElectronAccelerator(combo('KeyN', { ctrl: true }), 'win32')).toBe('Ctrl+N');
    expect(comboToElectronAccelerator(combo('Comma', { meta: true }), 'darwin')).toBe('Command+,');
    expect(comboToElectronAccelerator(combo('Digit0', { ctrl: true }), 'win32')).toBe('Ctrl+0');
    expect(comboToElectronAccelerator(combo('F5'), 'win32')).toBe('F5');
    expect(comboToElectronAccelerator(combo('ArrowLeft', { alt: true }), 'win32')).toBe('Alt+Left');
    expect(comboToElectronAccelerator(combo('Tab', { shift: true }), 'darwin')).toBe('Shift+Tab');
  });

  it('meta maps to Super on non-darwin', () => {
    expect(comboToElectronAccelerator(combo('KeyB', { meta: true }), 'win32')).toBe('Super+B');
  });

  it('returns null for unmappable codes', () => {
    expect(comboToElectronAccelerator(combo('IntlYen', { ctrl: true }), 'win32')).toBeNull();
    expect(comboToElectronAccelerator(combo('NumpadAdd', { ctrl: true }), 'win32')).toBeNull();
  });
});

describe('formatAppShortcutCombo', () => {
  it('formats mac with symbol modifiers and no separator', () => {
    expect(formatAppShortcutCombo(combo('KeyB', { meta: true }), 'darwin')).toBe('⌘B');
    expect(formatAppShortcutCombo(combo('Tab', { shift: true }), 'darwin')).toBe('⇧Tab');
    expect(formatAppShortcutCombo(combo('KeyF', { meta: true, shift: true }), 'darwin')).toBe('⇧⌘F');
    expect(formatAppShortcutCombo(combo('Comma', { meta: true }), 'darwin')).toBe('⌘,');
  });

  it('formats windows with + separator', () => {
    expect(formatAppShortcutCombo(combo('KeyB', { ctrl: true }), 'win32')).toBe('Ctrl+B');
    expect(formatAppShortcutCombo(combo('Tab', { shift: true }), 'win32')).toBe('Shift+Tab');
    expect(formatAppShortcutCombo(combo('Equal', { ctrl: true }), 'win32')).toBe('Ctrl+=');
    expect(formatAppShortcutCombo(combo('F5'), 'win32')).toBe('F5');
  });
});

describe('overrides normalization and effective merge', () => {
  it('defines right sidebar tab cycling defaults with primary and fallback combos', () => {
    const mac = getEffectiveAppShortcuts({}, 'darwin');
    expect(mac.get('right-tab-prev')).toEqual([
      combo('BracketLeft', { meta: true, shift: true }),
      combo('Tab', { ctrl: true, shift: true }),
    ]);
    expect(mac.get('right-tab-next')).toEqual([
      combo('BracketRight', { meta: true, shift: true }),
      combo('Tab', { ctrl: true }),
    ]);

    for (const platform of ['win32', 'linux']) {
      const effective = getEffectiveAppShortcuts({}, platform);
      expect(effective.get('right-tab-prev')).toEqual([
        combo('PageUp', { ctrl: true }),
        combo('Tab', { ctrl: true, shift: true }),
      ]);
      expect(effective.get('right-tab-next')).toEqual([
        combo('PageDown', { ctrl: true }),
        combo('Tab', { ctrl: true }),
      ]);
    }
  });

  it('registers reopen-closed-tab with Mod+Shift+T default, rebindable, yielding to user bindings', () => {
    const def = getAppShortcutDefinition('reopen-closed-tab');
    expect(def.rebindable).toBe(true);
    expect(def.yieldsToUserBindings).toBe(true);
    expect(def.group).toBe('workspace');
    expect(getEffectiveAppShortcuts({}, 'darwin').get('reopen-closed-tab')).toEqual([
      combo('KeyT', { meta: true, shift: true }),
    ]);
    for (const platform of ['win32', 'linux']) {
      expect(getEffectiveAppShortcuts({}, platform).get('reopen-closed-tab')).toEqual([
        combo('KeyT', { ctrl: true, shift: true }),
      ]);
    }
    expect(
      getEffectiveAppShortcuts({ 'open-browser-tab': combo('KeyT', { meta: true, shift: true }) }, 'darwin')
        .get('reopen-closed-tab'),
    ).toEqual([]);
  });

  it('drops unknown ids, invalid combos and platform-unavailable ids', () => {
    const normalized = normalizeAppShortcutOverrides(
      {
        'toggle-sidebar': combo('KeyJ', { meta: true }),
        'not-a-real-id': combo('KeyX', { meta: true }),
        'save-file': { code: '' },
        'zoom-in': combo('Equal', { ctrl: true, shift: true }),
      },
      'darwin',
    );
    expect(Object.keys(normalized)).toEqual(['toggle-sidebar']);
  });

  it('keeps platform-specific ids on their platform', () => {
    const normalized = normalizeAppShortcutOverrides(
      { 'zoom-in': combo('KeyK', { ctrl: true }) },
      'win32',
    );
    expect(normalized['zoom-in']).toBeTruthy();
  });

  it('drops stale overrides colliding with a non-rebindable default (mod+W)', () => {
    const win = normalizeAppShortcutOverrides(
      {
        'browser-reload': combo('KeyW', { ctrl: true }),
        'toggle-sidebar': combo('KeyJ', { ctrl: true }),
      },
      'win32',
    );
    expect('browser-reload' in win).toBe(false);
    expect(win['toggle-sidebar']).toBeTruthy();

    const mac = normalizeAppShortcutOverrides(
      { 'open-terminal': combo('KeyW', { meta: true }) },
      'darwin',
    );
    expect('open-terminal' in mac).toBe(false);
    const effective = getEffectiveAppShortcuts(mac, 'darwin');
    expect(effective.get('open-terminal')!.length).toBeGreaterThan(0);
  });

  it('null override (deleted binding) yields an empty effective combo list', () => {
    const normalized = normalizeAppShortcutOverrides({ 'find-in-page': null }, 'darwin');
    expect('find-in-page' in normalized).toBe(true);
    expect(normalized['find-in-page']).toBeNull();
    const effective = getEffectiveAppShortcuts(normalized, 'darwin');
    expect(effective.get('find-in-page')).toEqual([]);
  });

  it('override replaces the whole default combo list', () => {
    const effective = getEffectiveAppShortcuts(
      { 'browser-reload': combo('KeyR', { ctrl: true, shift: true }) },
      'win32',
    );
    expect(effective.get('browser-reload')).toHaveLength(1);
    expect(effective.get('zoom-in')!.length).toBeGreaterThan(1);
  });

  it('excludes ids not available on the platform', () => {
    const mac = getEffectiveAppShortcuts({}, 'darwin');
    expect(mac.has('zoom-in')).toBe(false);
    expect(mac.has('open-settings')).toBe(true);
    const win = getEffectiveAppShortcuts({}, 'win32');
    expect(win.has('zoom-in')).toBe(true);
    expect(win.has('open-settings')).toBe(false);
  });

  it('normalizeAppShortcutCombo rejects modifier-only codes', () => {
    expect(normalizeAppShortcutCombo({ code: 'ShiftLeft', shift: true })).toBeNull();
    expect(normalizeAppShortcutCombo(combo('KeyA', { ctrl: true }))).toEqual(
      expect.objectContaining({ code: 'KeyA', ctrl: true }),
    );
  });
});

describe('recording and bindability', () => {
  it('createAppShortcutComboFromEvent returns null for modifier-only presses', () => {
    expect(
      createAppShortcutComboFromEvent({
        code: 'MetaLeft',
        key: 'Meta',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
    expect(
      createAppShortcutComboFromEvent({
        code: 'KeyK',
        key: 'k',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toEqual(expect.objectContaining({ code: 'KeyK', meta: true }));
  });

  it('isAppShortcutComboBindable enforces bare-key rules', () => {
    expect(isAppShortcutComboBindable(combo('KeyB', { meta: true }))).toBe(true);
    expect(isAppShortcutComboBindable(combo('F6'))).toBe(true);
    expect(isAppShortcutComboBindable(combo('KeyB'))).toBe(false);
    expect(isAppShortcutComboBindable(combo('Tab', { shift: true }))).toBe(true);
    expect(isAppShortcutComboBindable(combo('KeyB', { shift: true }))).toBe(false);
  });
});

describe('scopes and equality', () => {
  it('app scope overlaps everything and workdir-doc overlaps contexts it can coexist with', () => {
    expect(appShortcutScopesOverlap('app', 'browser')).toBe(true);
    expect(appShortcutScopesOverlap('workdir-doc', 'app')).toBe(true);
    expect(appShortcutScopesOverlap('browser', 'workdir-doc')).toBe(true);
    expect(appShortcutScopesOverlap('workdir-doc', 'browser')).toBe(true);
    expect(appShortcutScopesOverlap('composer', 'workdir-doc')).toBe(true);
    expect(appShortcutScopesOverlap('workdir-doc', 'composer')).toBe(true);
    expect(appShortcutScopesOverlap('composer', 'browser')).toBe(false);
    expect(appShortcutScopesOverlap('composer', 'composer')).toBe(true);
  });

  it('appShortcutCombosEqual ignores display key', () => {
    expect(
      appShortcutCombosEqual(
        { ...combo('KeyB', { meta: true }), key: 'b' },
        { ...combo('KeyB', { meta: true }), key: 'B' },
      ),
    ).toBe(true);
  });
});

describe('shared reserved-shortcut tables (extracted from voice-input)', () => {
  it('keeps the same mac verdicts as the pre-extraction implementation', () => {
    expect(isMacReservedShortcut({ code: 'KeyC', meta: true, ctrl: false, alt: false, shift: false })).toBe(true);
    expect(isMacReservedShortcut({ code: 'Comma', meta: true, ctrl: false, alt: false, shift: false })).toBe(true);
    expect(isMacReservedShortcut({ code: 'KeyZ', meta: true, ctrl: false, alt: false, shift: true })).toBe(true);
    expect(isMacReservedShortcut({ code: 'KeyB', meta: true, ctrl: false, alt: false, shift: false })).toBe(false);
  });

  it('reserves mac native menu role accelerators (they fire before renderer keydown)', () => {
    for (const code of ['KeyQ', 'KeyH', 'KeyM', 'KeyW', 'Digit0', 'Equal', 'Minus']) {
      expect(isMacReservedShortcut({ code, meta: true, ctrl: false, alt: false, shift: false })).toBe(true);
    }
    expect(isMacReservedShortcut({ code: 'Equal', meta: true, ctrl: false, alt: false, shift: true })).toBe(true);
    expect(isMacReservedShortcut({ code: 'KeyH', meta: true, ctrl: false, alt: true, shift: false })).toBe(true);
    expect(isMacReservedShortcut({ code: 'KeyF', meta: true, ctrl: true, alt: false, shift: false })).toBe(true);
    expect(isMacReservedShortcut({ code: 'KeyF', meta: true, ctrl: false, alt: false, shift: false })).toBe(false);
    expect(isMacReservedShortcut({ code: 'KeyJ', meta: true, ctrl: false, alt: false, shift: false })).toBe(false);
  });

  it('keeps the same windows verdicts as the pre-extraction implementation', () => {
    expect(isWindowsReservedShortcut({ code: 'Space', meta: false, ctrl: true, alt: false, shift: false })).toBe(true);
    expect(isWindowsReservedShortcut({ code: 'Tab', meta: false, ctrl: false, alt: true, shift: false })).toBe(true);
    expect(isWindowsReservedShortcut({ code: 'KeyL', meta: true, ctrl: false, alt: false, shift: false })).toBe(true);
    expect(isWindowsReservedShortcut({ code: 'KeyB', meta: false, ctrl: true, alt: false, shift: false })).toBe(false);
  });

  it('does not reserve right sidebar tab cycling defaults', () => {
    expect(isMacReservedShortcut({ code: 'BracketLeft', meta: true, ctrl: false, alt: false, shift: true })).toBe(false);
    expect(isMacReservedShortcut({ code: 'BracketRight', meta: true, ctrl: false, alt: false, shift: true })).toBe(false);
    expect(isMacReservedShortcut({ code: 'Tab', meta: false, ctrl: true, alt: false, shift: false })).toBe(false);
    expect(isMacReservedShortcut({ code: 'Tab', meta: false, ctrl: true, alt: false, shift: true })).toBe(false);
    expect(isWindowsReservedShortcut({ code: 'PageUp', meta: false, ctrl: true, alt: false, shift: false })).toBe(false);
    expect(isWindowsReservedShortcut({ code: 'PageDown', meta: false, ctrl: true, alt: false, shift: false })).toBe(false);
    expect(isWindowsReservedShortcut({ code: 'Tab', meta: false, ctrl: true, alt: false, shift: false })).toBe(false);
    expect(isWindowsReservedShortcut({ code: 'Tab', meta: false, ctrl: true, alt: false, shift: true })).toBe(false);
  });
});

describe('switch-session slots (mod+1..9)', () => {
  it('binds the nine slots to Digit1..9 in order with mod per platform', () => {
    expect(SWITCH_SESSION_SHORTCUT_IDS).toHaveLength(9);
    SWITCH_SESSION_SHORTCUT_IDS.forEach((id, index) => {
      const def = getAppShortcutDefinition(id);
      expect(def.scope).toBe('app');
      expect(def.rebindable).toBe(true);
      expect(def.hiddenInSettings).toBe(true);
      expect(def.getDefaultCombos('darwin')).toEqual([combo(`Digit${index + 1}`, { meta: true })]);
      expect(def.getDefaultCombos('win32')).toEqual([combo(`Digit${index + 1}`, { ctrl: true })]);
      expect(def.getDefaultCombos('linux')).toEqual([combo(`Digit${index + 1}`, { ctrl: true })]);
    });
  });

  it('default combos convert to accelerators and display labels', () => {
    const mac = getAppShortcutDefinition('switch-session-1').getDefaultCombos('darwin')[0];
    expect(comboToElectronAccelerator(mac, 'darwin')).toBe('Command+1');
    expect(formatAppShortcutCombo(mac, 'darwin')).toBe('⌘1');
    const win = getAppShortcutDefinition('switch-session-9').getDefaultCombos('win32')[0];
    expect(comboToElectronAccelerator(win, 'win32')).toBe('Ctrl+9');
    expect(formatAppShortcutCombo(win, 'win32')).toBe('Ctrl+9');
  });

  it('default combos are not reserved on either platform', () => {
    for (const id of SWITCH_SESSION_SHORTCUT_IDS) {
      const def = getAppShortcutDefinition(id);
      expect(isMacReservedShortcut(def.getDefaultCombos('darwin')[0])).toBe(false);
      expect(isWindowsReservedShortcut(def.getDefaultCombos('win32')[0])).toBe(false);
    }
  });

  it('stale user override wins over a hidden slot default (upgrade path)', () => {
    const stale = combo('Digit1', { meta: true });
    const effective = getEffectiveAppShortcuts({ 'toggle-sidebar': stale }, 'darwin');
    expect(effective.get('toggle-sidebar')).toEqual([stale]);
    expect(effective.get('switch-session-1')).toEqual([]);
    expect(effective.get('switch-session-2')).toEqual([combo('Digit2', { meta: true })]);
  });

  it('binding onto an un-overridden hidden slot default is not a conflict', () => {
    expect(findAppShortcutConflict('toggle-sidebar', combo('Digit1', { meta: true }), {}, 'darwin')).toBeNull();
  });

  it('hidden slot defaults yield to external combos (voice input shortcut)', () => {
    const voiceCombo = combo('Digit3', { ctrl: true });
    const effective = getEffectiveAppShortcuts({}, 'win32', [voiceCombo]);
    expect(effective.get('switch-session-3')).toEqual([]);
    expect(effective.get('switch-session-4')).toEqual([combo('Digit4', { ctrl: true })]);
    expect(effective.get('toggle-sidebar')).toEqual([combo('KeyB', { ctrl: true })]);
  });

  it('visible defaults still conflict as before', () => {
    expect(findAppShortcutConflict('toggle-sidebar', combo('KeyF', { meta: true }), {}, 'darwin')).toBe(
      'find-in-page',
    );
  });

  it('conventional hidden defaults (save-file / open-settings) neither yield nor stop conflicting', () => {
    const sCombo = combo('KeyS', { meta: true });
    expect(findAppShortcutConflict('find-in-page', sCombo, {}, 'darwin')).toBe('save-file');
    expect(findAppShortcutConflict('find-in-page', combo('Comma', { meta: true }), {}, 'darwin')).toBe(
      'open-settings',
    );
    const effective = getEffectiveAppShortcuts({ 'find-in-page': sCombo }, 'darwin');
    expect(effective.get('save-file')).toEqual([sCombo]);
  });
});

describe('session history defaults', () => {
  it('yields ⌘[ / ⌘] to an existing user binding on the same combo', () => {
    const bracketLeft = combo('BracketLeft', { meta: true });
    const bracketRight = combo('BracketRight', { meta: true });
    const effective = getEffectiveAppShortcuts(
      { 'toggle-sidebar': bracketLeft, 'find-in-page': bracketRight },
      'darwin',
    );

    expect(effective.get('session-history-back')).toEqual([]);
    expect(effective.get('session-history-forward')).toEqual([]);
    expect(effective.get('toggle-sidebar')).toEqual([bracketLeft]);
    expect(effective.get('find-in-page')).toEqual([bracketRight]);
  });

  it('keeps the defaults when nothing else claims them', () => {
    const effective = getEffectiveAppShortcuts({}, 'darwin');
    expect(effective.get('session-history-back')).toEqual([combo('BracketLeft', { meta: true })]);
    expect(effective.get('session-history-forward')).toEqual([combo('BracketRight', { meta: true })]);
  });
});

it('keeps each global registration failure until its own source clears it', () => {
  setGlobalShortcutRegistrationFailures(['region-screenshot']);
  setGlobalShortcutRegistrationFailures(['away-guard'], 'away-guard');
  setGlobalShortcutRegistrationFailures([], 'away-guard');
  expect(shortcutBroadcast).toHaveBeenLastCalledWith('app-shortcuts:changed', expect.objectContaining({
    overrides: {}, globalFailures: ['region-screenshot'],
  }));
  setGlobalShortcutRegistrationFailures([]);
  expect(shortcutBroadcast).toHaveBeenLastCalledWith('app-shortcuts:changed', expect.objectContaining({
    overrides: {}, globalFailures: [],
  }));
});

describe('expanded desktop shortcuts & backward compatibility', () => {
  it('keeps every default combo non-reserved and conflict-free on macOS, Windows, and Linux', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const effective = getEffectiveAppShortcuts({}, platform);
      const seenByScope: Array<{ id: string; scope: string; combo: AppShortcutCombo }> = [];
      for (const def of APP_SHORTCUT_DEFINITIONS) {
        if (!isAppShortcutAvailableOnPlatform(def.id, platform)) continue;
        const combos = effective.get(def.id) ?? [];
        for (const c of combos) {
          if (def.rebindable && !def.hiddenInSettings) {
            if (platform === 'darwin') {
              expect(isMacReservedShortcut(c), `${def.id} reserved on darwin`).toBe(false);
            } else if (platform === 'win32') {
              expect(isWindowsReservedShortcut(c), `${def.id} reserved on win32`).toBe(false);
            }
          }
          const collision = seenByScope.find(
            (other) =>
              other.id !== def.id &&
              appShortcutScopesOverlap(
                def.scope,
                getAppShortcutDefinition(other.id as typeof def.id).scope,
              ) &&
              appShortcutCombosEqual(other.combo, c),
          );
          expect(
            collision,
            `${def.id} collides with ${collision?.id} on ${platform}`,
          ).toBeUndefined();
          seenByScope.push({ id: def.id, scope: def.scope, combo: c });
        }
      }
    }
  });

  it('preserves existing legacy default shortcuts including global region-screenshot', () => {
    expect(getAppShortcutDefinition('region-screenshot').getDefaultCombos('darwin')).toEqual([
      combo('KeyA', { ctrl: true, shift: true }),
    ]);
    expect(getAppShortcutDefinition('region-screenshot').getDefaultCombos('win32')).toEqual([
      combo('KeyA', { alt: true, shift: true }),
    ]);
    expect(getAppShortcutDefinition('new-maker').getDefaultCombos('darwin')).toEqual([
      combo('KeyN', { meta: true }),
    ]);
    expect(getAppShortcutDefinition('toggle-sidebar').getDefaultCombos('darwin')).toEqual([
      combo('KeyB', { meta: true }),
    ]);
    expect(getAppShortcutDefinition('open-terminal').getDefaultCombos('darwin')).toEqual([
      combo('Backquote', { ctrl: true }),
    ]);
    expect(getAppShortcutDefinition('close-tab-or-window').rebindable).toBe(false);
  });

  it('yields new defaults to existing user overrides and voice shortcuts and reports the reason', () => {
    const cmdE = combo('KeyE', { meta: true });
    const cmdK = combo('KeyK', { meta: true });
    const overrides = { 'toggle-sidebar': cmdE };
    const effective = getEffectiveAppShortcuts(overrides, 'darwin', [cmdK]);
    expect(effective.get('toggle-sidebar')).toEqual([cmdE]);
    expect(effective.get('archive-or-complete-task')).toEqual([]);
    expect(effective.get('command-palette')).toEqual([]);

    expect(findYieldedAppShortcutReason('archive-or-complete-task', overrides, 'darwin', [cmdK])).toEqual({
      kind: 'shortcut',
      ownerId: 'toggle-sidebar',
    });
    expect(findYieldedAppShortcutReason('command-palette', overrides, 'darwin', [cmdK])).toEqual({
      kind: 'voice',
    });
  });

  it.each([
    'toggle-plan-mode',
    'toggle-fast-mode',
    'increase-reasoning-effort',
    'decrease-reasoning-effort',
  ] as const)('detects the browser address shortcut when rebinding %s', (id) => {
    const addressBar = combo('KeyL', { meta: true });
    expect(findInteractiveAppShortcutConflict(id, addressBar, {}, 'darwin')).toBe(
      'browser-focus-url',
    );
    expect(findAppShortcutConflict(id, addressBar, {}, 'darwin')).toBe('browser-focus-url');
  });

  it('detects interactive conflicts against visible yielding defaults while reserving ⌥⌘D on macOS', () => {
    const cmdE = combo('KeyE', { meta: true });
    expect(findAppShortcutConflict('toggle-sidebar', cmdE, {}, 'darwin')).toBeNull();
    expect(findInteractiveAppShortcutConflict('toggle-sidebar', cmdE, {}, 'darwin')).toBe(
      'archive-or-complete-task',
    );
    expect(isMacReservedShortcut(combo('KeyD', { meta: true, alt: true }))).toBe(true);
    expect(formatAppShortcutCombo(combo('Backspace', { meta: true, shift: true }), 'darwin')).toBe(
      '⇧⌘⌫',
    );
  });

  it('uses 2-key defaults for high-frequency actions and yields them to existing overrides', () => {
    const mac = getEffectiveAppShortcuts({}, 'darwin');
    const win = getEffectiveAppShortcuts({}, 'win32');
    const expected: Array<[string, string, string]> = [
      ['toggle-inbox', '⌘I', 'Ctrl+I'],
      ['edit-task-tags', '⌘T', 'Ctrl+T'],
      ['toggle-review-tab', '⌘D', 'Ctrl+D'],
      ['session-next-attention', '⌘U', 'Ctrl+U'],
      ['open-model-picker', '⌘.', 'Ctrl+.'],
    ];
    for (const [id, macLabel, winLabel] of expected) {
      const macCombo = mac.get(id as keyof typeof mac extends never ? never : Parameters<typeof getAppShortcutDefinition>[0])?.[0];
      const winCombo = win.get(id as Parameters<typeof getAppShortcutDefinition>[0])?.[0];
      expect(macCombo).toBeDefined();
      expect(winCombo).toBeDefined();
      expect(formatAppShortcutCombo(macCombo!, 'darwin')).toBe(macLabel);
      expect(formatAppShortcutCombo(winCombo!, 'win32')).toBe(winLabel);
    }

    const cmdDot = combo('Period', { meta: true });
    const upgraded = getEffectiveAppShortcuts({ 'toggle-sidebar': cmdDot }, 'darwin');
    expect(upgraded.get('toggle-sidebar')).toEqual([cmdDot]);
    expect(upgraded.get('open-model-picker')).toEqual([]);
  });

  it('tokenizes combos into discrete keycaps and matches modifier/key queries without alias substring leaks', () => {
    const macDelete = combo('Backspace', { meta: true, shift: true });
    expect(tokenizeAppShortcutCombo(macDelete, 'darwin')).toEqual([
      { label: '⇧', isSymbol: true },
      { label: '⌘', isSymbol: true },
      { label: '⌫', isSymbol: true },
    ]);
    expect(tokenizeAppShortcutCombo(combo('KeyP', { ctrl: true, shift: true }), 'win32')).toEqual([
      { label: 'Ctrl', isSymbol: false },
      { label: 'Shift', isSymbol: false },
      { label: 'P', isSymbol: false },
    ]);

    const cmdK = combo('KeyK', { meta: true });
    const cmdM = combo('KeyM', { meta: true });
    const optUp = combo('ArrowUp', { alt: true });
    const ctrlBackquote = combo('Backquote', { ctrl: true });
    const ctrlSlash = combo('Slash', { ctrl: true });
    const ctrlEqual = combo('Equal', { ctrl: true });
    const ctrlHome = combo('Home', { ctrl: true });

    expect(matchesAppShortcutComboQuery(cmdK, '⌘K', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(cmdK, 'cmd k', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(cmdK, 'command+k', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(cmdK, 'cmd', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(cmdK, 'cmd m', 'darwin')).toBe(false);
    expect(matchesAppShortcutComboQuery(cmdK, 'cmd c', 'darwin')).toBe(false);
    expect(matchesAppShortcutComboQuery(cmdM, 'cmd m', 'darwin')).toBe(true);
    expect(matchesAppShortcutSearch('cmd m', 'Command Palette command-palette', [cmdK], 'darwin')).toBe(false);
    expect(matchesAppShortcutSearch('cmd k', 'Command Palette command-palette', [cmdK], 'darwin')).toBe(true);
    expect(matchesAppShortcutSearch('command palette', 'Command Palette command-palette', [cmdK], 'darwin')).toBe(true);

    expect(matchesAppShortcutComboQuery(optUp, 'opt up', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(optUp, 'option arrowup', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(ctrlBackquote, 'ctrl backtick', 'darwin')).toBe(true);
    expect(matchesAppShortcutComboQuery(ctrlSlash, 'ctrl + /', 'win32')).toBe(true);
    expect(matchesAppShortcutComboQuery(ctrlEqual, 'ctrl + +', 'win32')).toBe(true);
    expect(matchesAppShortcutComboQuery(ctrlHome, 'ctrl home', 'win32')).toBe(true);

    expect(
      tokenizeAppShortcutModifiers({ ctrl: true, alt: false, shift: true, meta: true }, 'darwin'),
    ).toEqual([
      { label: '⌃', isSymbol: true },
      { label: '⇧', isSymbol: true },
      { label: '⌘', isSymbol: true },
    ]);

    expect(isAppShortcutModifierCode('MetaLeft')).toBe(true);
    expect(isAppShortcutModifierCode('ShiftRight')).toBe(true);
    expect(isAppShortcutModifierCode('KeyK')).toBe(false);
  });

  it('uses CTRL+ALT+space for Wayland configure IPC when shortcut is unset or Alt+Space and keeps custom bindings', async () => {
    registerAppShortcutIpc();
    const handler = ipcHandlers.get('app-shortcuts:configure-wayland-global');
    expect(handler).toBeDefined();

    waylandConfigureShortcuts.mockClear();
    voiceShortcutState.shortcut = null;
    await handler?.({});
    expect(waylandConfigureShortcuts).toHaveBeenLastCalledWith([
      {
        id: 'voice-input',
        description: 'settings.voiceInput.title',
        preferredTrigger: 'CTRL+ALT+space',
      },
    ]);

    voiceShortcutState.shortcut = {
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: { ctrl: false, alt: true, shift: false, meta: false, fn: false },
    };
    await handler?.({});
    expect(waylandConfigureShortcuts).toHaveBeenLastCalledWith([
      {
        id: 'voice-input',
        description: 'settings.voiceInput.title',
        preferredTrigger: 'CTRL+ALT+space',
      },
    ]);

    voiceShortcutState.shortcut = {
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: { ctrl: true, alt: false, shift: true, meta: false, fn: false },
    };
    await handler?.({});
    expect(waylandConfigureShortcuts).toHaveBeenLastCalledWith([
      {
        id: 'voice-input',
        description: 'settings.voiceInput.title',
        preferredTrigger: 'CTRL+SHIFT+space',
      },
    ]);
  });
});
