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
  // 本需求：主动离开沿用 override 持久化与恢复语义，升级不能抢占已有改绑。
  it('persists a manual-away binding and lets existing user bindings take its default', () => {
    const store = makeStore();
    expect(store.setOverride('toggle-sidebar', combo('KeyL', { ctrl: true, shift: true }))).toBeNull();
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

  // PR #10218：macOS 13 上没有执行入口，既不能占键，也不能丢掉升级后可复用的 override。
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

  // main 的云设置合并回归：本机 away 覆盖不能破坏固定 wire 目录，也不能被远程恢复默认删掉。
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
    // 存储红线: 默认值绝不落盘
    expect(onDisk.overrides['new-maker']).toBeUndefined();

    expect(store.getEffectiveCombos('toggle-sidebar')).toEqual([
      expect.objectContaining({ code: 'KeyJ', meta: true }),
    ]);
    // 未 override 的 id 仍走默认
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
    // find-in-page 默认 ⌘F, 与 toggle-sidebar 同属 app 域 → 冲突
    expect(store.setOverride('toggle-sidebar', combo('KeyF', { meta: true }))).toBe('conflict');
    // 与已有 override 也冲突: 先把 toggle-sidebar 改到 ⌘J, 再给 new-maker 绑 ⌘J
    expect(store.setOverride('toggle-sidebar', combo('KeyJ', { meta: true }))).toBeNull();
    expect(store.setOverride('new-maker', combo('KeyJ', { meta: true }))).toBe('conflict');
    // workdir-doc 与 browser 可同屏挂载, 同键会在 capture 阶段互相抢事件 → 冲突
    expect(
      store.setOverride('browser-focus-url', combo('KeyF', { meta: true, shift: true })),
    ).toBe('conflict');
    // composer 与 workdir-doc 同屏挂载, 也必须拒绝同键
    expect(
      store.setOverride('cycle-permission-mode', combo('KeyF', { meta: true, shift: true })),
    ).toBe('conflict');
  });

  it('rejects menu-backed combos that cannot map to an accelerator on darwin', () => {
    const store = makeStore('darwin');
    // NumpadAdd 无 accelerator 映射; new-maker 在 mac 只有菜单触发路径 → 拒绝
    expect(store.setOverride('new-maker', combo('NumpadAdd', { meta: true }))).toBe(
      'menu-inexpressible',
    );
    // 非菜单专属 id 不受限 (renderer 匹配路径可用任意 code)
    expect(store.setOverride('save-file', combo('NumpadAdd', { meta: true }))).toBeNull();
    // win32 上 new-maker 走 before-input-event, 不受菜单可表达性限制
    // (IntlYen 无 accelerator 映射且不与任何默认组合撞键)
    const winStore = makeStore('win32');
    expect(winStore.setOverride('new-maker', combo('IntlYen', { ctrl: true }))).toBeNull();
  });

  it('guards the system-wide screenshot shortcut', () => {
    const store = makeStore('win32');
    // 全局键在所有应用里截走按键: 占用 Ctrl+C 会让别的应用无法复制
    expect(store.setOverride('region-screenshot', combo('KeyC', { ctrl: true }))).toBe(
      'global-unusable',
    );
    // globalShortcut 只认 accelerator: NumpadAdd 表达不了, 绑定后永远不会触发
    expect(
      store.setOverride('region-screenshot', combo('NumpadAdd', { ctrl: true, alt: true })),
    ).toBe('global-unusable');
    expect(store.setOverride('region-screenshot', combo('KeyA', { ctrl: true, alt: true }))).toBeNull();
    // Cindy 在前台时全局键同样先截走按键, 浏览器域的应用内快捷键也不能与它同键
    expect(
      store.setOverride('browser-focus-url', combo('KeyA', { ctrl: true, alt: true })),
    ).toBe('conflict');
    // Linux 会话未提供 X11 能力时不开放。
    expect(
      makeStore('linux').setOverride('region-screenshot', combo('KeyA', { ctrl: true, alt: true })),
    ).toBe('platform-unavailable');
  });

  // Review P1 (#13932): a key the user bound before the Linux screenshot
  // default existed (or while on Wayland) keeps working; the new default gives
  // way in both the registered global shortcut and the settings page.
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
    // The user can still give the screenshot another key.
    const other = combo('KeyS', { alt: true, shift: true });
    expect(x11.setOverride('region-screenshot', other)).toBeNull();
    expect(x11.getEffectiveCombos('region-screenshot')).toEqual([other]);
  });

  // Review P1 (#13932, PRRT_kwDOTgdRUs69SplN): a custom screenshot key saved
  // on X11 is retained but inactive on Wayland. It must still block a Wayland
  // write of the same keys, and a stored pair must never fire both on X11.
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
    // The screenshot default is not active on Wayland, so it still may be taken.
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
    // 恢复默认后回到 registry 默认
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

  // PR #10218 review 4684948336：旧系统恢复默认只能删除可用键，升级后仍应看到原自定义键。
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
    expect(fs.existsSync(`${filePath()}.tmp`)).toBe(false);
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
    // 幂等操作不触发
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
      // Conflicts with target's existing toggle-sidebar binding (Cmd+Shift+K)
      'save-file': combo('KeyK', { meta: true, shift: true }),
      // Invalid key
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
