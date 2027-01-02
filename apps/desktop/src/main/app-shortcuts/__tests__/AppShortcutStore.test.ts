import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { AppShortcutStore } from '../AppShortcutStore';
import {
  findAppShortcutConflict,
  findInteractiveAppShortcutConflict,
  findYieldedAppShortcutReason,
  type AppShortcutCombo,
} from '../../../shared/appShortcuts';
import { nativeShortcutSettings } from '../../host-settings/additionalShortcuts';

let nativeStore: AppShortcutStore;
vi.mock('../index.js', () => ({ getAppShortcutStore: () => nativeStore }));

let dir: string;

function filePath(): string {
  return path.join(dir, 'app-shortcuts.v1.json');
}

function makeStore(platform = 'darwin', onChanged?: (o: unknown) => void): AppShortcutStore {
  return new AppShortcutStore({ getFilePath: filePath, platform, onChanged });
}

function combo(code: string, mods: Partial<AppShortcutCombo> = {}): AppShortcutCombo {
  return {
    code,
    meta: Boolean(mods.meta),
    ctrl: Boolean(mods.ctrl),
    alt: Boolean(mods.alt),
    shift: Boolean(mods.shift),
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-shortcuts-test-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('AppShortcutStore', () => {

  it('rejects a newly conflicting shortcut without native registration while keeping an unchanged preference editable', async () => {
    nativeStore = makeStore('win32');
    const voice = combo('KeyU', { ctrl: true, alt: true });
    const other = combo('F17');
    nativeStore.setVoiceShortcut(voice);
    expect(nativeStore.setOverride('toggle-sidebar', voice)).toEqual({ unavailable: voice });
    expect(fs.existsSync(filePath())).toBe(false);

    nativeStore.setVoiceShortcut(null);
    expect(nativeStore.setOverride('toggle-sidebar', voice)).toBeNull();
    nativeStore.setVoiceShortcut(voice);
    const entries = [{ id: 'toggle-sidebar', ...voice }, { id: 'copy-session-link', ...other }];
    await expect(nativeShortcutSettings.commit({ set: { entries }, clear: [] }, {})).resolves.toMatchObject({ status: 'ready' });
    expect(nativeStore.getOverrides()).toEqual({ 'toggle-sidebar': voice, 'copy-session-link': other });
    expect(nativeStore.clearOverride('toggle-sidebar')).toBeNull();
    expect(nativeStore.resetAll()).toBeNull();
    expect(nativeStore.getOverrides()).toEqual({});
  });

  it('rejects the whole Host edit when the active voice shortcut changes just before publication', async () => {
    nativeStore = makeStore('win32');
    const voice = combo('KeyU', { ctrl: true, alt: true });
    const old = combo('F18');
    expect(nativeStore.setOverride('toggle-sidebar', old)).toBeNull();
    const original = fs.readFileSync(filePath());
    const entries = [{ id: 'copy-session-link', ...combo('F17') }, { id: 'toggle-sidebar', ...voice }];
    await expect(nativeShortcutSettings.commit({ set: { entries }, clear: [] }, {
      beforePublish: async () => { nativeStore.setVoiceShortcut(voice); },
    })).rejects.toMatchObject({ code: 'APP_SHORTCUT_UNAVAILABLE' });
    expect(fs.readFileSync(filePath())).toEqual(original);
    expect(nativeStore.getOverrides()).toEqual({ 'toggle-sidebar': old });
  });

  it('skips a migrated local shortcut that matches voice while importing other new shortcuts', async () => {
    const store = makeStore('win32');
    const voice = combo('KeyU', { ctrl: true, alt: true });
    const other = combo('F17');
    store.setVoiceShortcut(voice);
    const reportWritten = vi.fn();
    const portable = store.portableSettings();
    await expect(portable.applyPatch(() => ({ 'toggle-sidebar': voice, 'copy-session-link': other }), undefined, undefined, reportWritten)).resolves.toBe(true);
    expect(reportWritten).toHaveBeenLastCalledWith(['copy-session-link']);
    expect(makeStore('win32').getOverrides()).toEqual({ 'copy-session-link': other });
    await expect(portable.applyPatch(() => ({ 'toggle-sidebar': voice }), undefined, undefined, reportWritten)).resolves.toBe(false);
    expect(reportWritten).toHaveBeenLastCalledWith([]);
  });

  it.each(['win32', 'darwin'])('preserves a saved main-window binding across restart and reset on %s', (platform) => {
    const id = 'show-main-window';
    const custom = combo('F17');
    const defaults = platform === 'win32' ? [combo('KeyC', { alt: true, ctrl: true })] : [];
    fs.writeFileSync(filePath(), JSON.stringify({ version: 1, overrides: { [id]: custom } }));
    const store = makeStore(platform);
    expect(store.getEffectiveCombos(id)).toEqual([custom]);
    expect(store.setOverride(id, null)).toBeNull();
    const reopened = makeStore(platform);
    expect(reopened.getEffectiveCombos(id)).toEqual([]);
    expect(reopened.clearOverride(id)).toBeNull();
    expect(makeStore(platform).getEffectiveCombos(id)).toEqual(defaults);
  });

  it('leaves the macOS inspector shortcut free on upgrade unless it was explicitly saved', () => {
    const id = 'show-main-window';
    const inspector = combo('KeyC', { alt: true, meta: true });
    const other = { 'region-screenshot': combo('F18') };
    fs.writeFileSync(filePath(), JSON.stringify({ version: 1, overrides: other }));
    const store = makeStore('darwin');
    expect(store.getEffectiveCombos(id)).toEqual([]);
    expect(store.setOverride(id, inspector)).toBeNull();
    const reopened = makeStore('darwin');
    expect(reopened.getEffectiveCombos(id)).toEqual([inspector]);
    expect(reopened.clearOverride(id)).toBeNull();
    expect(makeStore('darwin').getEffectiveCombos(id)).toEqual([]);
    expect(makeStore('darwin').getOverrides()).toEqual(other);
  });

  it('reloads both Windows Buddy keys and rejects another action taking either binding', () => {
    const store = makeStore('win32');
    const first = combo('KeyJ', { ctrl: true, alt: true });
    const second = combo('KeyL', { ctrl: true, alt: true });
    expect(store.setOverride('open-companion:a', first)).toBeNull();
    expect(store.setOverride('open-companion:b', second)).toBeNull();
    const reopened = makeStore('win32');
    expect(reopened.getEffectiveCombos('open-companion:a')).toEqual([first]);
    expect(reopened.getEffectiveCombos('open-companion:b')).toEqual([second]);
    expect(reopened.setOverride('rename-task', second)).toBe('conflict');
    expect(reopened.setOverride('open-companion:b', first)).toBe('conflict');
  });

  it('persists a manual-away binding and lets existing user bindings take its default', () => {
    const store = makeStore();
    expect(store.setOverride('toggle-sidebar', combo('KeyL', { ctrl: true, meta: true }))).toBeNull();
    expect(store.getEffectiveMap().get('away-guard')).toEqual([]);
    const custom = combo('KeyK', { ctrl: true, shift: true });
    expect(store.setOverride('away-guard', custom)).toBeNull();
    expect(makeStore().getEffectiveMap().get('away-guard')).toEqual([custom]);
    expect(store.setOverride('away-guard', null)).toBeNull();
    expect(makeStore().getEffectiveMap().get('away-guard')).toEqual([]);
    store.clearOverride('away-guard');
    expect(store.getOverrides()).not.toHaveProperty('away-guard');
    expect(makeStore('win32').getEffectiveMap().has('away-guard')).toBe(false);
  });

  it('gates away shortcuts by system release without deleting saved overrides', () => {
    const pathOptions = { getFilePath: filePath, platform: 'darwin' };
    const current = new AppShortcutStore({ ...pathOptions, ...{ osRelease: '23.0.0' } });
    const custom = combo('KeyK', { ctrl: true, shift: true });
    expect(current.setOverride('away-guard', custom)).toBeNull();
    const older = new AppShortcutStore({ ...pathOptions, ...{ osRelease: '22.6.0' } });
    expect(older.getEffectiveMap().has('away-guard')).toBe(false);
    expect(older.getEffectiveCombos('away-guard')).toEqual([]);
    expect(older.setOverride('away-guard', null)).toBe('platform-unavailable');
    expect(older.getOverrides()['away-guard']).toEqual(custom);
    expect(current.getEffectiveCombos('away-guard')).toEqual([custom]);
  });

  it('Host edits share native conflict checks, preserve hidden overrides and reject a stale form', async () => {
    const store = makeStore('darwin');
    fs.writeFileSync(filePath(), JSON.stringify({ version: 1, overrides: { 'save-file': null }, future: true }));
    const before = store.inspectHost();
    if (before.status !== 'ready') throw new Error('fixture');
    await expect(store.commitHost({ 'toggle-sidebar': combo('KeyF', { meta: true }) }, ['toggle-sidebar'], { expectedRevision: before.revision })).rejects.toThrow('conflict');
    const saved = await store.commitHost({ 'toggle-sidebar': combo('KeyJ', { meta: true }) }, ['toggle-sidebar'], { expectedRevision: before.revision });
    expect(store.getEffectiveCombos('toggle-sidebar')[0]?.code).toBe('KeyJ');
    expect(JSON.parse(fs.readFileSync(filePath(), 'utf8'))).toMatchObject({ overrides: { 'save-file': null, 'toggle-sidebar': { code: 'KeyJ' } }, future: true });
    await expect(store.commitHost({}, ['toggle-sidebar'], { expectedRevision: before.revision })).rejects.toThrow();
    await store.commitHost({}, ['toggle-sidebar'], { expectedRevision: saved.revision });
    expect(JSON.parse(fs.readFileSync(filePath(), 'utf8'))).toEqual({ version: 1, overrides: { 'save-file': null }, future: true });
  });

  it('keeps the local away binding outside Host choices and preserves it when Host resets entries', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      nativeStore = new AppShortcutStore({ getFilePath: filePath, platform: 'darwin', osRelease: '23.0.0' });
      const custom = combo('KeyK', { ctrl: true, shift: true });
      expect(nativeStore.setOverride('away-guard', custom)).toBeNull();
      expect(nativeStore.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }))).toBeNull();
      const before = nativeShortcutSettings.read();
      expect(before.status).toBe('ready');
      if (before.status !== 'ready') throw new Error('fixture');
      expect(before.value.entries.map(entry => entry.id)).toEqual(['toggle-sidebar']);
      expect(before.choices.entries.map(choice => choice.value.id)).not.toContain('away-guard');
      await nativeShortcutSettings.commit({ set: {}, clear: ['entries'] }, { expectedRevision: before.revision });
      expect(makeStore().getOverrides()).toEqual({ 'away-guard': custom });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each([
    { id: 'region-screenshot' as const, binding: combo('KeyA', { ctrl: true, shift: true }), rejected: true },
    { id: 'focus-composer' as const, binding: combo('KeyJ', { meta: true }), rejected: false },
  ])('reconciles the restored $id default against a retained local away binding', async ({ id, binding, rejected }) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const onChanged = vi.fn();
      nativeStore = new AppShortcutStore({ getFilePath: filePath, platform: 'darwin', osRelease: '23.0.0', onChanged });
      expect(nativeStore.setOverride(id, null)).toBeNull();
      expect(nativeStore.setOverride('away-guard', binding)).toBeNull();
      onChanged.mockClear();
      const changed = vi.fn();
      const unsubscribe = nativeStore.subscribe(changed);
      const bytes = fs.readFileSync(filePath());
      const before = nativeShortcutSettings.read();
      if (before.status !== 'ready') throw new Error('fixture');
      const reset = nativeShortcutSettings.commit({ set: {}, clear: ['entries'] }, { expectedRevision: before.revision });
      if (rejected) {
        await expect(reset).rejects.toThrow('conflict');
        expect(fs.readFileSync(filePath())).toEqual(bytes);
        expect(nativeShortcutSettings.read()).toEqual(before);
        expect(nativeStore.getOverrides()).toEqual({ [id]: null, 'away-guard': binding });
        expect(onChanged).not.toHaveBeenCalled();
        expect(changed).not.toHaveBeenCalled();
      } else {
        await reset;
        expect(nativeStore.getOverrides()).toEqual({ 'away-guard': binding });
      }
      expect(nativeStore.getEffectiveCombos(id)).toEqual([]);
      expect(nativeStore.getEffectiveCombos('away-guard')).toEqual([binding]);
      expect(new AppShortcutStore({ getFilePath: filePath, platform: 'darwin', osRelease: '23.0.0' }).getEffectiveCombos(id)).toEqual([]);
      unsubscribe();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each([
    { format: 'bare', file: { 'toggle-sidebar': null, future: true }, migrate: false },
    { format: 'migrated legacy', file: { 'toggle-sidebar': null, future: true }, migrate: true },
    { format: 'versioned', file: { version: 1, overrides: { 'toggle-sidebar': null }, future: true }, migrate: false },
  ])('keeps an empty versioned map after clearing a $format file', async ({ file, migrate }) => {
    const store = makeStore('darwin');
    fs.writeFileSync(filePath(), JSON.stringify(file));
    if (migrate) {
      expect(await store.portableSettings().applyPatch(() => ({ 'save-file': null }))).toBe(true);
      expect(JSON.parse(fs.readFileSync(filePath(), 'utf8'))).toMatchObject({ version: 1, 'toggle-sidebar': null });
    }
    const before = store.inspectHost();
    if (before.status !== 'ready') throw new Error('fixture');
    expect(before.value.overrides).toEqual(migrate ? { 'toggle-sidebar': null, 'save-file': null } : { 'toggle-sidebar': null });

    const saved = await store.commitHost({}, ['toggle-sidebar', 'save-file'], { expectedRevision: before.revision });

    expect(saved.value.overrides).toEqual({});
    const onDisk = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    expect(onDisk).toMatchObject({ version: 1, future: true });
    expect(onDisk.overrides).toEqual({});
    const reopened = makeStore('darwin');
    expect(reopened.inspectHost()).toMatchObject({ status: 'ready', value: { overrides: {} } });
    expect(reopened.getOverrides()).toEqual({});
    expect(reopened.getEffectiveCombos('toggle-sidebar')).toEqual([
      expect.objectContaining({ code: 'KeyB', meta: true }),
    ]);
  });

  it('returns registry defaults when no overrides exist', () => {
    const store = makeStore('darwin');
    expect(store.getEffectiveCombos('toggle-sidebar')).toEqual([
      expect.objectContaining({ code: 'KeyB', meta: true, ctrl: false }),
    ]);
    expect(store.getOverrides()).toEqual({});
  });

  it('setOverride persists only the override key to disk', () => {
    const store = makeStore('darwin');
    expect(store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }))).toBeNull();

    const onDisk = JSON.parse(fs.readFileSync(filePath(), 'utf-8'));
    expect(Object.keys(onDisk.overrides)).toEqual(['toggle-sidebar']);
    expect(onDisk.overrides['new-maker']).toBeUndefined();

    expect(store.getEffectiveCombos('toggle-sidebar')).toEqual([
      expect.objectContaining({ code: 'KeyJ', meta: true }),
    ]);
    expect(store.getEffectiveCombos('new-maker')[0]).toEqual(
      expect.objectContaining({ code: 'KeyN', meta: true }),
    );
  });

  it('rejects invalid override attempts with the right reason', () => {
    const store = makeStore('darwin');
    expect(store.setOverride('nope', combo('KeyJ', { meta: true }))).toBe('unknown-id');
    expect(store.setOverride('toggle-sidebar', { code: '' })).toBe('invalid-combo');
    expect(store.setOverride('toggle-sidebar', combo('KeyJ'))).toBe('not-bindable');
    expect(store.setOverride('toggle-sidebar', combo('KeyC', { meta: true }))).toBe('system-reserved');
    expect(store.setOverride('zoom-in', combo('KeyJ', { ctrl: true }))).toBe('platform-unavailable');
    expect(store.getOverrides()).toEqual({});
  });

  it('rejects combos conflicting with another shortcut in an overlapping scope', () => {
    const store = makeStore('darwin');
    expect(store.setOverride('toggle-sidebar', combo('KeyF', { meta: true }))).toBe('conflict');
    expect(store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }))).toBeNull();
    expect(store.setOverride('new-maker', combo('KeyJ', { meta: true }))).toBe('conflict');
    expect(
      store.setOverride('browser-focus-url', combo('KeyF', { meta: true, shift: true })),
    ).toBe('conflict');
    expect(
      store.setOverride('cycle-permission-mode', combo('KeyF', { meta: true, shift: true })),
    ).toBe('conflict');
  });

  it('rejects menu-backed combos that cannot map to an accelerator on darwin', () => {
    const store = makeStore('darwin');
    expect(store.setOverride('new-maker', combo('NumpadAdd', { meta: true }))).toBe(
      'menu-inexpressible',
    );
    expect(store.setOverride('save-file', combo('NumpadAdd', { meta: true }))).toBeNull();
    const winStore = makeStore('win32');
    expect(winStore.setOverride('new-maker', combo('IntlYen', { ctrl: true }))).toBeNull();
  });

  it('guards the system-wide screenshot shortcut', () => {
    const store = makeStore('win32');
    expect(store.setOverride('region-screenshot', combo('KeyC', { ctrl: true }))).toBe(
      'global-unusable',
    );
    expect(
      store.setOverride('region-screenshot', combo('NumpadAdd', { ctrl: true, alt: true })),
    ).toBe('global-unusable');
    expect(store.setOverride('region-screenshot', combo('KeyA', { ctrl: true, alt: true }))).toBeNull();
    expect(
      store.setOverride('browser-focus-url', combo('KeyA', { ctrl: true, alt: true })),
    ).toBe('conflict');
    expect(
      makeStore('linux').setOverride('region-screenshot', combo('KeyA', { ctrl: true, alt: true })),
    ).toBe('platform-unavailable');
  });

  it('lets the new Linux screenshot default yield to an existing binding of the same keys', () => {
    const defaultCombo = combo('KeyA', { alt: true, shift: true });
    const wayland = makeStore('linux');
    expect(wayland.setOverride('browser-focus-url', defaultCombo)).toBeNull();

    const x11 = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    expect(x11.getEffectiveCombos('browser-focus-url')).toEqual([defaultCombo]);
    expect(x11.getEffectiveCombos('region-screenshot')).toEqual([]);
    expect(x11.getEffectiveMap().get('region-screenshot')).toEqual([]);
    expect(
      findYieldedAppShortcutReason('region-screenshot', x11.getOverrides(), 'linux', [], true),
    ).toEqual({ kind: 'shortcut', ownerId: 'browser-focus-url' });
    expect(
      findYieldedAppShortcutReason('region-screenshot', {}, 'linux', [defaultCombo], true),
    ).toEqual({ kind: 'voice' });
    const other = combo('KeyS', { alt: true, shift: true });
    expect(x11.setOverride('region-screenshot', other)).toBeNull();
    expect(x11.getEffectiveCombos('region-screenshot')).toEqual([other]);
  });

  it('treats a retained X11 screenshot key as occupied while on Wayland', () => {
    const key = combo('KeyA', { ctrl: true, alt: true, shift: true });
    const x11 = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    expect(x11.setOverride('region-screenshot', key)).toBeNull();

    const wayland = makeStore('linux');
    expect(wayland.getEffectiveMap().has('region-screenshot')).toBe(false);
    expect(wayland.setOverride('browser-focus-url', key)).toBe('conflict');
    expect(
      findInteractiveAppShortcutConflict('browser-focus-url', key, wayland.getOverrides(), 'linux', [], false),
    ).toBe('region-screenshot');
    expect(wayland.setOverride('browser-focus-url', combo('KeyA', { alt: true, shift: true }))).toBeNull();

    const back = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    expect(back.getEffectiveCombos('region-screenshot')).toEqual([key]);
  });

  it('never lets a stored duplicate fire both actions when returning to X11', () => {
    const key = combo('KeyA', { ctrl: true, alt: true, shift: true });
    fs.writeFileSync(
      filePath(),
      JSON.stringify({ version: 1, overrides: { 'region-screenshot': key, 'browser-focus-url': key } }),
    );
    const x11 = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    const holders = [...x11.getEffectiveMap()].filter(([, combos]) =>
      combos.some((c) => c.code === key.code && c.ctrl && c.alt && c.shift && !c.meta),
    );
    expect(holders.map(([id]) => id)).toEqual(['browser-focus-url']);
    expect(x11.getEffectiveCombos('region-screenshot')).toEqual([]);
  });

  it('still reports a conflict when a new binding would take the active screenshot default', () => {
    const x11 = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    const defaultCombo = combo('KeyA', { alt: true, shift: true });
    expect(x11.getEffectiveCombos('region-screenshot')).toEqual([defaultCombo]);
    expect(x11.setOverride('browser-focus-url', defaultCombo)).toBe('conflict');
  });

  it('enables the Linux screenshot shortcut on X11 and preserves overrides across sessions', () => {
    const x11 = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    const defaultCombo = combo('KeyA', { alt: true, shift: true });
    expect(x11.getEffectiveCombos('region-screenshot')).toEqual([defaultCombo]);
    expect(x11.getEffectiveMap().get('region-screenshot')).toEqual([defaultCombo]);
    expect(x11.setOverride('browser-focus-url', defaultCombo)).toBe('conflict');
    expect(x11.setOverride('region-screenshot', null)).toBeNull();

    const wayland = makeStore('linux');
    expect(wayland.getEffectiveMap().has('region-screenshot')).toBe(false);
    expect(wayland.setOverride('browser-focus-url', defaultCombo)).toBeNull();
    const reopened = new AppShortcutStore({ getFilePath: filePath, platform: 'linux', linuxX11: true });
    expect(reopened.getOverrides()['region-screenshot']).toBeNull();
    expect(reopened.getEffectiveCombos('region-screenshot')).toEqual([]);
  });

  it('setOverride(null) deletes the binding: effective combos become empty', () => {
    const store = makeStore('darwin');
    expect(store.setOverride('find-in-page', null)).toBeNull();
    expect(store.getEffectiveCombos('find-in-page')).toEqual([]);
    const onDisk = JSON.parse(fs.readFileSync(filePath(), 'utf-8'));
    expect(onDisk.overrides['find-in-page']).toBeNull();
    store.clearOverride('find-in-page');
    expect(store.getEffectiveCombos('find-in-page')[0]!.code).toBe('KeyF');
  });

  it('null overrides survive reload from disk', () => {
    const first = makeStore('darwin');
    first.setOverride('find-in-page', null);
    const second = makeStore('darwin');
    expect(second.getEffectiveCombos('find-in-page')).toEqual([]);
    expect('find-in-page' in second.getOverrides()).toBe(true);
  });

  it('clearOverride restores the default and removes the key from disk', () => {
    const store = makeStore('darwin');
    store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }));
    store.clearOverride('toggle-sidebar');
    expect(store.getOverrides()).toEqual({});
    const onDisk = JSON.parse(fs.readFileSync(filePath(), 'utf-8'));
    expect(onDisk.overrides).toEqual({});
    expect(store.getEffectiveCombos('toggle-sidebar')[0]!.code).toBe('KeyB');
  });

  it('resets available bindings while retaining an unavailable away override for upgrade', () => {
    const options = { getFilePath: filePath, platform: 'darwin' };
    const newer = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    const custom = combo('KeyK', { ctrl: true, shift: true });
    expect(newer.setOverride('away-guard', custom)).toBeNull();
    expect(newer.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }))).toBeNull();
    const older = new AppShortcutStore({ ...options, osRelease: '22.6.0' });
    older.resetAll();
    expect(older.getOverrides()).toEqual({ 'away-guard': custom });
    older.resetAll();
    expect(new AppShortcutStore({ ...options, osRelease: '23.0.0' }).getEffectiveCombos('away-guard')).toEqual([custom]);
  });

  it('reserves a retained away binding until macOS supports it again', () => {
    const options = { getFilePath: filePath, platform: 'darwin' };
    const custom = combo('KeyK', { ctrl: true, shift: true });
    const newer = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(newer.setOverride('away-guard', custom)).toBeNull();
    const older = new AppShortcutStore({ ...options, osRelease: '22.6.0' });
    older.resetAll();
    expect(older.getEffectiveCombos('away-guard')).toEqual([]);
    expect(findAppShortcutConflict('toggle-sidebar', custom, older.getOverrides(), 'darwin', false, '22.6.0')).toBe('away-guard');
    expect(findInteractiveAppShortcutConflict('toggle-sidebar', custom, older.getOverrides(), 'darwin', [], false, '22.6.0')).toBe('away-guard');
    expect(older.setOverride('toggle-sidebar', custom)).toBe('conflict');
    const upgraded = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(upgraded.getEffectiveCombos('away-guard')).toEqual([custom]);
    expect(upgraded.getEffectiveCombos('toggle-sidebar')).not.toContainEqual(custom);
  });

  it.each([
    { id: 'region-screenshot' as const, binding: combo('KeyA', { ctrl: true, shift: true }), retained: true },
    { id: 'focus-composer' as const, binding: combo('KeyJ', { meta: true }), retained: false },
  ])('keeps the reset of $id safe when an unavailable away binding becomes available again', ({ id, binding, retained }) => {
    const options = { getFilePath: filePath, platform: 'darwin' };
    const newer = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(newer.setOverride(id, null)).toBeNull();
    expect(newer.setOverride('away-guard', binding)).toBeNull();
    const older = new AppShortcutStore({ ...options, osRelease: '22.6.0' });
    older.resetAll();
    expect(older.getOverrides()).toEqual(retained ? { [id]: null, 'away-guard': binding } : { 'away-guard': binding });
    const upgraded = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(upgraded.getEffectiveCombos('away-guard')).toEqual([binding]);
    expect(upgraded.getEffectiveCombos(id)).toEqual([]);
    upgraded.resetAll();
    expect(upgraded.getOverrides()).toEqual({});
  });

  it('keeps all overrides required by a retained binding without writing an unchanged reset', () => {
    const options = { getFilePath: filePath, platform: 'darwin' };
    const screenshot = combo('KeyB', { meta: true });
    const away = combo('KeyA', { ctrl: true, shift: true });
    const newer = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(newer.setOverride('toggle-sidebar', null)).toBeNull();
    expect(newer.setOverride('region-screenshot', screenshot)).toBeNull();
    expect(newer.setOverride('away-guard', away)).toBeNull();
    expect(newer.setOverride('find-in-page', null)).toBeNull();
    const onChanged = vi.fn();
    const older = new AppShortcutStore({ ...options, osRelease: '22.6.0', onChanged });
    older.resetAll();
    expect(older.getOverrides()).toEqual({ 'toggle-sidebar': null, 'region-screenshot': screenshot, 'away-guard': away });
    expect(onChanged).toHaveBeenCalledTimes(1);
    const bytes = fs.readFileSync(filePath());
    older.resetAll();
    expect(fs.readFileSync(filePath())).toEqual(bytes);
    expect(onChanged).toHaveBeenCalledTimes(1);
    const upgraded = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(upgraded.getEffectiveCombos('toggle-sidebar')).toEqual([]);
    expect(upgraded.getEffectiveCombos('region-screenshot')).toEqual([screenshot]);
    expect(upgraded.getEffectiveCombos('away-guard')).toEqual([away]);
  });

  it('rejects clearing one disabling override when the restored default would steal a retained away key', () => {
    const options = { getFilePath: filePath, platform: 'darwin' };
    const newer = new AppShortcutStore({ ...options, osRelease: '23.0.0' });
    expect(newer.setOverride('region-screenshot', null)).toBeNull();
    expect(newer.setOverride('away-guard', combo('KeyA', { ctrl: true, shift: true }))).toBeNull();
    const onChanged = vi.fn();
    const older = new AppShortcutStore({ ...options, osRelease: '22.6.0', onChanged });
    const bytes = fs.readFileSync(filePath());
    expect(() => older.clearOverride('region-screenshot')).toThrow('conflict');
    expect(fs.readFileSync(filePath())).toEqual(bytes);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('resetAll clears every override', () => {
    const store = makeStore('darwin');
    store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }));
    store.setOverride('save-file', combo('KeyO', { meta: true }));
    store.resetAll();
    expect(store.getOverrides()).toEqual({});
  });

  it('keeps memory, disk, and notifications unchanged when writing fails', () => {
    const onChanged = vi.fn();
    const subscriber = vi.fn();
    const store = makeStore('darwin', onChanged);
    store.subscribe(subscriber);
    store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }));
    onChanged.mockClear();
    subscriber.mockClear();
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk full');
    });

    expect(() => store.setOverride('toggle-sidebar', combo('KeyK', { meta: true }))).toThrow(
      'disk full',
    );
    expect(store.getOverrides()['toggle-sidebar']).toEqual(combo('KeyJ', { meta: true }));
    expect(onChanged).not.toHaveBeenCalled();
    expect(subscriber).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(filePath(), 'utf-8')).overrides['toggle-sidebar']).toEqual(
      combo('KeyJ', { meta: true }),
    );
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(makeStore('darwin').getOverrides()['toggle-sidebar']).toEqual(
      combo('KeyJ', { meta: true }),
    );
  });

  it('keeps a deleted override when clearOverride cannot be persisted', () => {
    const store = makeStore('darwin');
    store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }));
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('read-only');
    });

    expect(() => store.clearOverride('toggle-sidebar')).toThrow('read-only');
    expect(store.getOverrides()['toggle-sidebar']).toEqual(combo('KeyJ', { meta: true }));
    expect(JSON.parse(fs.readFileSync(filePath(), 'utf-8')).overrides['toggle-sidebar']).toEqual(
      combo('KeyJ', { meta: true }),
    );
  });

  it('keeps all overrides when resetAll cannot be persisted', () => {
    const store = makeStore('darwin');
    store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }));
    store.setOverride('save-file', combo('KeyO', { meta: true }));
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('permission denied');
    });

    expect(() => store.resetAll()).toThrow('permission denied');
    expect(Object.keys(store.getOverrides())).toEqual(['toggle-sidebar', 'save-file']);
  });

  it('drops unknown ids and corrupt combos on load (self-healing)', () => {
    fs.writeFileSync(
      filePath(),
      JSON.stringify({
        version: 1,
        overrides: {
          'toggle-sidebar': combo('KeyJ', { meta: true }),
          'removed-in-new-version': combo('KeyX', { meta: true }),
          'save-file': { bogus: true },
        },
      }),
    );
    const store = makeStore('darwin');
    expect(Object.keys(store.getOverrides())).toEqual(['toggle-sidebar']);
  });

  it.each(['EACCES', 'EPERM', 'EBUSY', 'EIO'])('retries a failed %s read without overwriting the file', code => {
    const file = filePath();
    makeStore().setOverride('toggle-sidebar', null);
    const read = fs.readFileSync;
    const before = read(file);
    const store = makeStore();
    const failure = vi.spyOn(fs, 'readFileSync').mockImplementation((target, options) => {
      if (target === file) throw Object.assign(new Error('unavailable'), { code });
      return read(target, options);
    });
    const changed = vi.fn();
    store.subscribe(changed);
    store.getOverrides();
    expect.soft(() => store.setOverride('save-file', null)).toThrow();
    expect(read(file)).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
    expect(store.getOverrides()).toEqual({});
    failure.mockRestore();
    store.setOverride('save-file', null);
    expect(makeStore().getOverrides()).toEqual({ 'toggle-sidebar': null, 'save-file': null });
  });

  it('reloads both edits under the shortcut lock after a failed read', async () => {
    const first = makeStore();
    const second = makeStore();
    makeStore().setOverride('toggle-sidebar', null);
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('busy'); });
    expect(first.getOverrides()).toEqual({});
    await Promise.all([
      first.editLocked(() => first.setOverride('save-file', null)),
      second.editLocked(() => second.setOverride('rename-task', null)),
    ]);
    expect(makeStore().getOverrides()).toEqual({ 'toggle-sidebar': null, 'save-file': null, 'rename-task': null });
  });

  it('rejects a queued edit if its location changes before the lock is acquired', async () => {
    let file = filePath();
    const store = new AppShortcutStore({ getFilePath: () => file, platform: 'darwin' });
    const edit = store.editLocked(() => store.setOverride('save-file', null));
    file = path.join(dir, 'other.json');
    await expect(edit).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  const kept = { 'toggle-sidebar': combo('KeyJ', { meta: true }) };
  const damaged = JSON.stringify({ version: 1, overrides: { ...kept, 'rename-task': { bogus: true } } });

  it.each(['clear', 'same', 'reject'])('retains usable bindings after a skipped %s', action => {
    fs.writeFileSync(filePath(), damaged);
    const store = makeStore();
    if (action === 'clear') store.clearOverride('save-file');
    if (action === 'same') store.setOverride('toggle-sidebar', kept['toggle-sidebar']);
    if (action === 'reject') expect(store.setOverride('save-file', {})).not.toBeNull();
    expect(makeStore().getOverrides()).toEqual(kept);
    expect(fs.readFileSync(filePath(), 'utf8')).toBe(damaged);
    expect(fs.readdirSync(dir).filter(name => name.includes('.corrupt-'))).toEqual([]);
  });

  it('keeps usable bindings and a single backup across failed replacements', () => {
    fs.writeFileSync(filePath(), damaged);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === filePath()) throw new Error('disk full');
      rename(from, to);
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => makeStore().setOverride('save-file', null)).toThrow();
      expect(makeStore().getOverrides()).toEqual(kept);
      expect(fs.readFileSync(filePath(), 'utf8')).toBe(damaged);
      const backups = fs.readdirSync(dir).filter(name => name.includes('.corrupt-'));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(dir, backups[0]!), 'utf8')).toBe(damaged);
    }
  });

  it('rejects stale replacement when another window saves during preservation', () => {
    fs.writeFileSync(filePath(), damaged);
    const store = makeStore();
    const copy = fs.copyFileSync;
    const external = { ...kept, 'rename-task': null };
    vi.spyOn(fs, 'copyFileSync').mockImplementationOnce((from, to, flags) => {
      copy(from, to, flags);
      fs.writeFileSync(filePath(), JSON.stringify({ version: 1, overrides: external }));
    });
    expect(() => store.setOverride('save-file', null)).toThrow();
    expect(makeStore().getOverrides()).toEqual(external);
    store.setOverride('save-file', null);
    expect(makeStore().getOverrides()).toEqual({ ...external, 'save-file': null });
  });

  it('reloads a valid file before editing after another window saves', () => {
    makeStore().setOverride('toggle-sidebar', kept['toggle-sidebar']);
    const store = makeStore();
    expect(store.getOverrides()).toEqual(kept);
    makeStore().setOverride('rename-task', null);
    store.setOverride('save-file', null);
    expect(makeStore().getOverrides()).toEqual({ ...kept, 'rename-task': null, 'save-file': null });
  });

  it.each(['clear', 'reject', 'reset'])('does not move damaged settings on a skipped %s', action => {
    const original = '{"version":1,"overrides":[]}';
    fs.writeFileSync(filePath(), original);
    const store = makeStore();
    if (action === 'clear') store.clearOverride('save-file');
    if (action === 'reject') expect(store.setOverride('save-file', {})).not.toBeNull();
    if (action === 'reset') store.resetAll();
    expect(makeStore().getOverrides()).toEqual({});
    expect(fs.readFileSync(filePath(), 'utf8')).toBe(original);
    expect(fs.readdirSync(path.dirname(filePath())).filter(name => name.includes('.corrupt-'))).toEqual([]);
  });

  it('refuses to overwrite malformed overrides if preservation fails', () => {
    const original = '{"overrides":[]}';
    fs.writeFileSync(filePath(), original);
    const store = makeStore();
    vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => { throw new Error('busy'); });
    expect(() => store.setOverride('save-file', null)).toThrow();
    expect(fs.readFileSync(filePath(), 'utf8')).toBe(original);
    expect(store.setOverride('save-file', null)).toBeNull();
    expect(makeStore().getOverrides()).toEqual({ 'save-file': null });
  });

  it('preserves the exact damaged bytes before rebuilding settings', () => {
    const file = filePath();
    const original = Buffer.from([123, 34, 255]);
    fs.writeFileSync(file, original);
    const store = makeStore();
    store.getOverrides();
    expect(fs.readFileSync(file)).toEqual(original);
    store.setOverride('save-file', null);
    makeStore().setOverride('toggle-sidebar', null);
    expect(makeStore().getOverrides()).toEqual({ 'save-file': null, 'toggle-sidebar': null });
    const backups = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(path.basename(file) + '.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(file), backups[0]!))).toEqual(original);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
  });

  it('falls back to defaults on corrupt file', () => {
    fs.writeFileSync(filePath(), 'not json at all');
    const store = makeStore('darwin');
    expect(store.getOverrides()).toEqual({});
    expect(store.getEffectiveCombos('toggle-sidebar')[0]!.code).toBe('KeyB');
  });

  it('notifies subscribers and onChanged on every mutation', () => {
    const onChanged = vi.fn();
    const store = makeStore('darwin', onChanged);
    const subscriber = vi.fn();
    store.subscribe(subscriber);

    store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }));
    store.clearOverride('toggle-sidebar');
    store.clearOverride('toggle-sidebar');
    store.resetAll();

    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(subscriber).toHaveBeenCalledTimes(2);
  });

  it('platform-specific ids resolve per platform', () => {
    const winStore = makeStore('win32');
    expect(winStore.getEffectiveCombos('zoom-in').length).toBeGreaterThan(0);
    expect(winStore.getEffectiveCombos('open-settings')).toEqual([]);
    expect(winStore.getEffectiveCombos('toggle-sidebar')[0]).toEqual(
      expect.objectContaining({ code: 'KeyB', ctrl: true, meta: false }),
    );
  });

  it('exports and merges portable shortcuts while keeping local overrides and dropping invalid or conflicting combos', async () => {
    const onChanged = vi.fn();
    const source = new AppShortcutStore({ getFilePath: () => path.join(dir, 'source.json'), platform: 'darwin' });
    const target = new AppShortcutStore({ getFilePath: () => path.join(dir, 'target.json'), platform: 'darwin', onChanged });
    expect(source.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }))).toBeNull();
    expect(source.setOverride('open-terminal', combo('KeyU', { meta: true }))).toBeNull();
    expect(target.setOverride('toggle-sidebar', combo('KeyK', { meta: true, shift: true }))).toBeNull();
    onChanged.mockClear();

    const exported = source.portableSettings().readCustomized();
    expect(exported).toEqual({
      'toggle-sidebar': combo('KeyJ', { meta: true }),
      'open-terminal': combo('KeyU', { meta: true }),
    });

    const written = await target.portableSettings().applyPatch(() => ({
      ...exported,
      'save-file': combo('KeyK', { meta: true, shift: true }),
      'unknown-shortcut': combo('KeyP', { meta: true }),
    }));
    expect(written).toBe(true);
    expect(target.getOverrides()).toEqual({
      'toggle-sidebar': combo('KeyK', { meta: true, shift: true }),
      'open-terminal': combo('KeyU', { meta: true }),
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
