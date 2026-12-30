import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitVolatileAppSession, getActiveAppSession, ownerScopedUserDataPath } from '../../appSessionState.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { registerGlobalVoiceInputIpc } from '../../voice-input/global.js';
import { LinuxX11FunctionKeyShortcutListener } from '../../voice-input/LinuxX11FunctionKeyShortcutListener.js';
import { linuxTextInsertionClient } from '../../voice-input/linuxTextInsertion.js';
import type { VoiceInputShortcut } from '../../../shared/voiceInputData';
import type { AppShortcutOverrides } from '../../../shared/appShortcuts';
import { nativeShortcutSettings } from '../../host-settings/additionalShortcuts';
import { appShortcutsPortableSettings, getAppShortcutStore, registerAppShortcutIpc } from '../index';
import { registerGlobalAppShortcuts } from '../registerGlobalAppShortcuts';
import { installAwayGuardShortcut } from '../../remote-desktop/awayGuardShortcut';
import { isAwayGuardSupportedPlatform } from '../../../shared/awayGuard';
import { VoiceInputDataStore, voiceInputDataStore } from '../../voice-input/VoiceInputDataStore.js';

const native = vi.hoisted(() => ({
  keys: new Map<string, () => void>(),
  carbonKeys: new Set<string>(),
  focusedWindow: { webContents: { id: 1, send: vi.fn() } },
  invoke: vi.fn(),
  on: vi.fn(),
  directory: '',
}));
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => native.directory, on: vi.fn(), once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => native.focusedWindow },
  ipcMain: { handle: native.invoke, on: native.on },
  globalShortcut: {
    register(key: string, callback: () => void) {
      if (native.keys.has(key) || native.carbonKeys.has(key)) return false;
      native.keys.set(key, callback);
      return true;
    },
    unregister: (key: string) => native.keys.delete(key),
  },
}));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('../../voice-input/index.js', () => ({
  canGlobalVoiceInputOverlayStartDictation: vi.fn().mockResolvedValue(false),
  onVoiceInputReadinessChanged: vi.fn(() => () => {}),
  prewarmVoiceInputProvider: vi.fn(),
}));
vi.mock('../../linuxX11Session.js', () => ({ isLinuxX11Session: () => true }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));

function key(code: string) {
  return { code, ctrl: false, alt: false, meta: false, shift: false };
}
let setBinding: (event: object, id: string, combo: ReturnType<typeof key> | null) => Promise<unknown>;
let clearBinding: (event: object, id: string) => Promise<unknown>;
let resetBindings: (event: object) => Promise<unknown>;
let setRecording: (event: object, active: boolean) => void;
let getBindings: (event: object) => void;
let syncVoice: (event: object, shortcut: VoiceInputShortcut | null) => Promise<{ ok: boolean }>;
function setOverride(id: string, code: string | null) {
  return setBinding({}, id, code === null ? null : key(code));
}
function record(active: boolean) {
  setRecording({ sender: { on: vi.fn() } }, active);
}
function snapshot(): { overrides: AppShortcutOverrides; globalFailures: string[] } {
  const event = { returnValue: undefined };
  getBindings(event);
  return event.returnValue!;
}
function disk() {
  return JSON.parse(fs.readFileSync(path.join(native.directory, 'app-shortcuts.v1.json'), 'utf8')).overrides;
}

function prepareVoiceHelper(accelerator: string) {
  const mac = process.platform === 'darwin';
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    if (mac) {
      expect(native.keys.has(accelerator)).toBe(false);
      native.carbonKeys.add(accelerator);
    }
    void Promise.resolve().then(() => child.stdout.write('{"type":"ready"}\n'));
    return child as unknown as ReturnType<typeof spawn>;
  });
  return {
    press: () => child.stdout.write(mac ? '{"type":"hotkey","down":true}\n' : '{"type":"pressed","pressed":true}\n'),
    exit() {
      expect(child.kill).toHaveBeenCalled();
      native.carbonKeys.delete(accelerator);
      child.emit('exit', 0, null);
    },
  };
}

function commitHostBinding(code: string | ReturnType<typeof key>) {
  const before = nativeShortcutSettings.read();
  if (before.status !== 'ready') throw new Error('Expected readable shortcut settings');
  return nativeShortcutSettings.commit({
    set: {
      entries: [
        { id: 'show-main-window', ...(typeof code === 'string' ? key(code) : code) },
        { id: 'region-screenshot', ...key('F18') },
      ],
    },
    clear: [],
  }, { expectedRevision: before.revision });
}

describe('desktop global shortcuts', () => {
  const showMainWindow = vi.fn();
  const captureRegion = vi.fn();
  const originalDirectory = getUserDataDir();
  let stop: (() => void) | undefined;
  beforeAll(() => {
    registerAppShortcutIpc();
    registerGlobalVoiceInputIpc({ getMainWindow: () => null, isSecondaryAppWindow: () => false });
    syncVoice = native.invoke.mock.calls.find(([channel]) => channel === 'voice-input:global-shortcut:set')![1];
    setBinding = native.invoke.mock.calls.find(([channel]) => channel === 'app-shortcuts:set-override')![1];
    clearBinding = native.invoke.mock.calls.find(([channel]) => channel === 'app-shortcuts:clear-override')![1];
    resetBindings = native.invoke.mock.calls.find(([channel]) => channel === 'app-shortcuts:reset-all')![1];
    setRecording = native.on.mock.calls.find(([channel]) => channel === 'app-shortcuts:set-recording')![1];
    getBindings = native.on.mock.calls.find(([channel]) => channel === 'app-shortcuts:get')![1];
  });
  beforeEach(async () => {
    vi.stubEnv('XDT_DISABLE_GLOBAL_SHORTCUTS', '');
    native.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-shortcut-'));
    configureUserDataDir(native.directory);
    native.keys.clear();
    native.carbonKeys.clear();
    native.focusedWindow.webContents.send.mockClear();
    showMainWindow.mockClear();
    captureRegion.mockClear();
    getAppShortcutStore().resetAll();
    await setOverride('region-screenshot', 'F18');
  });
  afterEach(() => {
    record(false);
    stop?.();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    configureUserDataDir(originalDirectory);
    fs.rmSync(native.directory, { recursive: true, force: true });
  });

  it('registers platform defaults, releases recordings, and routes both keys after a host swap', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    const defaults = process.platform === 'win32' ? ['Ctrl+Alt+C'] : [];
    expect([...native.keys.keys()]).toEqual([...defaults, 'F18']);
    await setOverride('show-main-window', 'F17');
    native.keys.get('F17')!();
    expect(showMainWindow).toHaveBeenCalledTimes(1);
    record(true);
    expect(native.keys.size).toBe(0);
    record(false);
    expect(native.keys.has('F17')).toBe(true);
    await getAppShortcutStore().commitHost(
      { 'show-main-window': key('F18'), 'region-screenshot': key('F17') },
      ['show-main-window', 'region-screenshot'], {},
    );
    native.keys.get('F18')!();
    expect(showMainWindow).toHaveBeenCalledTimes(2);
    expect(captureRegion).not.toHaveBeenCalled();
    native.keys.get('F17')!();
    expect(captureRegion).toHaveBeenCalledTimes(1);
    await setOverride('show-main-window', null);
    expect([...native.keys.keys()]).toEqual(['F17']);
    stop();
    expect(native.keys.size).toBe(0);
  });

  it.skipIf(process.platform === 'linux')('honors an existing voice key at startup and follows its settings changes', async () => {
    const darwin = process.platform === 'darwin';
    const accelerator = darwin ? 'Alt+Command+C' : 'Ctrl+Alt+C';
    const shortcut = { code: 'KeyC', key: 'c', modifiers: { meta: darwin, ctrl: !darwin, alt: true, shift: false, fn: false } };
    const voice = new VoiceInputDataStore();
    vi.spyOn(voiceInputDataStore, 'getShortcut').mockImplementation(() => voice.getShortcut());
    vi.spyOn(voiceInputDataStore, 'observeShortcut').mockImplementation(listener => voice.observeShortcut(listener));
    fs.writeFileSync(path.join(native.directory, 'voice-input-data.v1.json'), JSON.stringify({ settings: { shortcut, language: 'obsolete' } }));
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect(native.keys.has(accelerator)).toBe(false);
    expect(getAppShortcutStore().getEffectiveCombos('show-main-window')).toEqual([]);
    const candidate = { ...key('KeyC'), ctrl: !darwin, meta: darwin, alt: true };
    const previous = disk();
    await expect(setBinding({}, 'show-main-window', candidate)).rejects.toThrow('APP_SHORTCUT_UNAVAILABLE');
    await expect(commitHostBinding(candidate)).rejects.toMatchObject({ code: 'APP_SHORTCUT_UNAVAILABLE' });
    await expect(appShortcutsPortableSettings.applyPatch(() => ({ 'show-main-window': candidate })))
      .rejects.toMatchObject({ code: 'APP_SHORTCUT_UNAVAILABLE' });
    expect(disk()).toEqual(previous);
    voice.updateSettings({ shortcut: null });
    if (darwin) {
      expect(native.keys.has(accelerator)).toBe(false);
      await setBinding({}, 'show-main-window', candidate);
    }
    native.keys.get(accelerator)!();
    expect(showMainWindow).toHaveBeenCalledOnce();
    voice.updateSettings({ shortcut });
    expect(native.keys.has(accelerator)).toBe(false);
    voice.updateSettings({ shortcut: null });
  });

  it.each([false, true])('routes a saved binding to the active account voice shortcut and restores it after release (recording=%s)', async recording => {
    vi.useFakeTimers();
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    const originalSession = getActiveAppSession();
    const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: native.directory });
    const combo = { ...key('KeyU'), ctrl: true, alt: true };
    const accelerator = 'Ctrl+Alt+U';
    const voiceKey = { code: 'KeyU', key: 'u', modifiers: { ctrl: true, alt: true, meta: false, shift: false, fn: false } };
    const saveVoice = (owner: string, shortcut: typeof voiceKey | null) => {
      commitVolatileAppSession('cloud', owner);
      const file = ownerScopedUserDataPath('voice-input-data.v1.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ settings: { shortcut }, dictionarySyncInitialized: true, linuxX11DefaultShortcutMigrated: true }));
      return file;
    };
    try {
      const voiceB = saveVoice('B', voiceKey);
      const voiceA = saveVoice('A', null);
      stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
      await setBinding({}, 'show-main-window', combo);
      const files = [path.join(native.directory, 'app-shortcuts.v1.json'), voiceA, voiceB];
      const readFiles = () => files.map(file => fs.readFileSync(file, 'utf8'));
      const saved = readFiles();
      const show = native.keys.get(accelerator)!;
      show();
      commitVolatileAppSession('cloud', 'B');
      expect(getAppShortcutStore().getEffectiveCombos('show-main-window')).toEqual([]);
      expect(native.keys.has(accelerator)).toBe(false);
      const helper = process.platform === 'linux' ? null : prepareVoiceHelper(accelerator);
      vi.spyOn(linuxTextInsertionClient, 'shortcutState').mockResolvedValue({ pressed: false, targetDown: false, extraKeyDown: false });
      expect(await syncVoice({}, voiceInputDataStore.getSettings().shortcut)).toMatchObject({ ok: true });
      const voice = native.keys.get(accelerator);
      if (process.platform === 'darwin') {
        expect(native.carbonKeys.has(accelerator)).toBe(true);
        expect(voice).toBeUndefined();
      } else {
        expect(voice).toBeTypeOf('function');
        expect(voice).not.toBe(show);
        voice!();
      }
      if (helper) {
        expect(native.focusedWindow.webContents.send).not.toHaveBeenCalledWith('voice-input:global-shortcut-trigger', expect.any(Object));
        helper.press();
      }
      expect(native.focusedWindow.webContents.send).toHaveBeenCalledWith('voice-input:global-shortcut-trigger', expect.any(Object));
      expect(showMainWindow).toHaveBeenCalledOnce();
      record(true);
      record(false);
      expect(native.keys.get(accelerator)).toBe(voice);
      record(recording);
      commitVolatileAppSession('cloud', 'A');
      expect(await syncVoice({}, voiceInputDataStore.getSettings().shortcut)).toMatchObject({ ok: true });
      if (process.platform === 'darwin') expect(native.keys.has(accelerator)).toBe(false);
      helper?.exit();
      if (recording) {
        expect(native.keys.has(accelerator)).toBe(false);
        record(false);
      }
      native.keys.get(accelerator)?.();
      expect(showMainWindow).toHaveBeenCalledTimes(2);
      expect(snapshot().globalFailures).not.toContain('show-main-window');
      expect(readFiles()).toEqual(saved);
    } finally {
      if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
      else Reflect.deleteProperty(process, 'resourcesPath');
      stop?.();
      stop = undefined;
      commitVolatileAppSession(originalSession.mode, originalSession.dataOwnerId);
      vi.useRealTimers();
    }
  });

  it('restores the main window key when the next X11 account uses a different bare voice function key', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const originalSession = getActiveAppSession();
    vi.useFakeTimers();
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    const startListener = vi.spyOn(LinuxX11FunctionKeyShortcutListener.prototype, 'setShortcut').mockResolvedValue({ ok: true });
    const selectVoice = (owner: string, code: string) => {
      commitVolatileAppSession('cloud', owner);
      voiceInputDataStore.updateSettings({ shortcut: { code, key: code, modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false } } });
    };
    const applyVoice = () => syncVoice({}, voiceInputDataStore.getShortcut());
    try {
      selectVoice('B', 'F6');
      selectVoice('A', 'F7');
      stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
      await setOverride('show-main-window', 'F6');
      commitVolatileAppSession('cloud', 'B');
      expect(await applyVoice()).toMatchObject({ ok: true });
      const reserved = native.keys.get('F6');
      expect(reserved).toBeTypeOf('function');
      commitVolatileAppSession('cloud', 'A');
      expect(native.keys.get('F6')).toBe(reserved);
      startListener.mockResolvedValueOnce({ ok: false, error: 'helper failed' });
      expect(await applyVoice()).toMatchObject({ ok: false });
      expect(native.keys.get('F6')).toBe(reserved);
      expect(native.keys.has('F7')).toBe(false);
      expect(await applyVoice()).toMatchObject({ ok: true });
      expect(startListener).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'F7' }));
      expect(native.keys.has('F7')).toBe(true);
      native.keys.get('F6')?.();
      expect(showMainWindow).toHaveBeenCalledOnce();
      expect(snapshot().globalFailures).not.toContain('show-main-window');
    } finally {
      stop?.();
      stop = undefined;
      voiceInputDataStore.updateSettings({ shortcut: null });
      await applyVoice();
      Object.defineProperty(process, 'platform', platform);
      commitVolatileAppSession(originalSession.mode, originalSession.dataOwnerId);
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === 'linux')('preserves a custom key when the default is occupied during reset', async () => {
    const mac = process.platform === 'darwin';
    const id = mac ? 'region-screenshot' : 'show-main-window';
    const accelerator = mac ? 'Ctrl+Shift+A' : 'Ctrl+Alt+C';
    const action = mac ? captureRegion : showMainWindow;
    if (mac) await clearBinding({}, id);
    const external = vi.fn();
    native.keys.set(accelerator, external);
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect(snapshot().globalFailures).toContain(id);
    await setOverride(id, 'F17');
    await expect(resetBindings({})).rejects.toThrow('APP_SHORTCUT_UNAVAILABLE');
    await expect(clearBinding({}, id)).rejects.toThrow('APP_SHORTCUT_UNAVAILABLE');
    expect(disk()[id]).toEqual(key('F17'));
    expect(native.keys.get(accelerator)).toBe(external);
    native.keys.get('F17')!();
    expect(action).toHaveBeenCalledOnce();
    native.keys.delete(accelerator);
    await clearBinding({}, id);
    expect(native.keys.has('F17')).toBe(false);
    native.keys.get(accelerator)!();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('reports occupied saved keys independently without releasing another owner', async () => {
    const otherApp = vi.fn();
    await setOverride('show-main-window', 'F17');
    native.keys.set('F17', otherApp);
    native.keys.set('F18', otherApp);
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect(snapshot().globalFailures).toEqual(['region-screenshot', 'show-main-window']);
    await setOverride('copy-session-link', 'F19');
    expect(disk()['copy-session-link']).toEqual(key('F19'));
    await setOverride('region-screenshot', null);
    expect(snapshot().globalFailures).toEqual(['show-main-window']);
    await setOverride('show-main-window', null);
    expect(snapshot().globalFailures).toEqual([]);
    expect([...native.keys.values()]).toEqual([otherApp, otherApp]);
  });

  it('checks both sides of a host swap while recording has released their previous registrations', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setOverride('show-main-window', 'F17');
    record(true);
    const external = vi.fn();
    native.keys.set('F17', external);
    const swap = () => getAppShortcutStore().commitHost(
      { 'show-main-window': key('F18'), 'region-screenshot': key('F17') },
      ['show-main-window', 'region-screenshot'], {},
    );
    await expect(swap()).rejects.toMatchObject({ code: 'APP_SHORTCUT_UNAVAILABLE' });
    expect(native.keys.has('F18')).toBe(false);
    expect(native.keys.get('F17')).toBe(external);
    expect(disk()).toEqual({ 'show-main-window': key('F17'), 'region-screenshot': key('F18') });
    native.keys.delete('F17');
    await swap();
    expect(native.keys.size).toBe(0);
    record(false);
    native.keys.get('F18')!();
    native.keys.get('F17')!();
    expect(showMainWindow).toHaveBeenCalledOnce();
    expect(captureRegion).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === 'linux')('reserves reactivated defaults together before resetting local and global overrides', async () => {
    const mac = process.platform === 'darwin';
    const showDefault = mac ? 'Alt+Command+C' : 'Ctrl+Alt+C';
    const captureDefault = mac ? 'Ctrl+Shift+A' : 'Alt+Shift+A';
    const captureLabel = mac ? '⌃⇧A' : captureDefault;
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setBinding({}, 'copy-session-link', { ...key('KeyC'), ctrl: !mac, meta: mac, alt: true });
    const file = path.join(native.directory, 'app-shortcuts.v1.json');
    const original = fs.readFileSync(file);
    const overrides = snapshot().overrides;
    const capture = native.keys.get('F18');
    const external = vi.fn();
    if (!mac) {
      native.keys.set(showDefault, external);
      await expect(resetBindings({})).rejects.toThrow(`[APP_SHORTCUT_UNAVAILABLE] ${showDefault}`);
      expect(fs.readFileSync(file)).toEqual(original);
      expect(snapshot().overrides).toEqual(overrides);
      expect(native.keys.get(showDefault)).toBe(external);
      expect(native.keys.get('F18')).toBe(capture);
      native.keys.delete(showDefault);
    }

    native.keys.set(captureDefault, external);
    await expect(resetBindings({})).rejects.toThrow(`[APP_SHORTCUT_UNAVAILABLE] ${captureLabel}`);
    expect(native.keys.has(showDefault)).toBe(false);
    expect(native.keys.get(captureDefault)).toBe(external);
    expect(native.keys.get('F18')).toBe(capture);
    expect(fs.readFileSync(file)).toEqual(original);
    expect(snapshot().overrides).toEqual(overrides);
    native.keys.delete(captureDefault);

    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      expect(native.keys.has(showDefault)).toBe(!mac);
      expect(native.keys.has(captureDefault)).toBe(true);
      throw new Error('disk full');
    });
    await expect(resetBindings({})).rejects.toThrow('APP_SHORTCUTS_WRITE_FAILED');
    expect([...native.keys.keys()]).toEqual(['F18']);
    native.keys.get('F18')!();
    expect(captureRegion).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file)).toEqual(original);
    expect(snapshot().overrides).toEqual(overrides);

    await resetBindings({});
    expect(disk()).toEqual({});
    expect(native.keys.has('F18')).toBe(false);
    expect(native.keys.has(showDefault)).toBe(!mac);
    native.keys.get(showDefault)?.();
    native.keys.get(captureDefault)!();
    expect(showMainWindow).toHaveBeenCalledTimes(mac ? 0 : 1);
    expect(captureRegion).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('retains the old key and file on rejected rebind (recording=%s)', async recording => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setOverride('show-main-window', 'F17');
    const otherApp = vi.fn();
    native.keys.set('F20', otherApp);
    record(recording);
    await expect(setOverride('show-main-window', 'F20')).rejects.toThrow('APP_SHORTCUT_UNAVAILABLE');
    expect(snapshot().overrides['show-main-window']).toEqual(key('F17'));
    expect(disk()['show-main-window']).toEqual(key('F17'));
    expect(native.keys.get('F20')).toBe(otherApp);
    record(false);
    native.keys.get('F17')!();
    expect(showMainWindow).toHaveBeenCalledOnce();
  });

  it.skipIf(!isAwayGuardSupportedPlatform(process.platform, os.release()))('hands the active privacy screen default to screenshot only after saving the new binding', async () => {
    const activate = vi.fn(async () => {});
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    const away = installAwayGuardShortcut(() => true, activate);
    const combo = { ...key('KeyL'), ctrl: true, meta: true };
    const accelerator = 'Ctrl+Command+L';
    try {
      const nativeCallback = native.keys.get(accelerator)!;
      nativeCallback();
      expect(activate).toHaveBeenCalledOnce();
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
      await expect(setBinding({}, 'region-screenshot', combo)).rejects.toThrow('APP_SHORTCUTS_WRITE_FAILED');
      expect(disk()['region-screenshot']).toEqual(key('F18'));
      expect(native.keys.get(accelerator)).toBe(nativeCallback);
      nativeCallback();
      expect(activate).toHaveBeenCalledTimes(2);
      await setBinding({}, 'region-screenshot', combo);
      expect(native.keys.get(accelerator)).toBe(nativeCallback);
      nativeCallback();
      expect(captureRegion).toHaveBeenCalledOnce();
      record(true);
      expect(native.keys.has(accelerator)).toBe(false);
      record(false);
      native.keys.get(accelerator)!();
      expect(captureRegion).toHaveBeenCalledTimes(2);
      await clearBinding({}, 'region-screenshot');
      native.keys.get(accelerator)!();
      expect(activate).toHaveBeenCalledTimes(3);
    } finally {
      away.stop();
    }
    const external = vi.fn();
    native.keys.set(accelerator, external);
    await expect(setBinding({}, 'region-screenshot', combo)).rejects.toThrow('APP_SHORTCUT_UNAVAILABLE');
    expect(native.keys.get(accelerator)).toBe(external);
  });

  it('rejects a host commit to an externally owned key without changing either binding or the file', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setOverride('show-main-window', 'F17');
    const externalOwner = vi.fn();
    native.keys.set('F20', externalOwner);
    const file = path.join(native.directory, 'app-shortcuts.v1.json');
    const original = fs.readFileSync(file, 'utf8');
    await expect(commitHostBinding('F20')).rejects.toMatchObject({ code: 'APP_SHORTCUT_UNAVAILABLE' });
    expect.soft(fs.readFileSync(file, 'utf8')).toBe(original);
    expect.soft(snapshot().overrides['show-main-window']).toEqual(key('F17'));
    expect.soft(native.keys.get('F20')).toBe(externalOwner);
    native.keys.get('F17')?.();
    expect(showMainWindow).toHaveBeenCalledOnce();
  });

  it('keeps the working default and file when migration imports an externally owned key', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    const external = vi.fn();
    native.keys.set('F20', external);
    const file = path.join(native.directory, 'app-shortcuts.v1.json');
    const original = fs.readFileSync(file, 'utf8');
    await expect(appShortcutsPortableSettings.applyPatch(() => ({
      'show-main-window': key('F20'),
    }))).rejects.toMatchObject({ code: 'APP_SHORTCUT_UNAVAILABLE' });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(snapshot().overrides['show-main-window']).toBeUndefined();
    expect(native.keys.get('F20')).toBe(external);
    if (process.platform === 'win32') {
      native.keys.get('Ctrl+Alt+C')!();
      expect(showMainWindow).toHaveBeenCalledOnce();
    } else {
      expect([...native.keys.keys()]).toEqual(['F18', 'F20']);
    }
  });

  it('reserves a migrated key only after authorization and reports it only after the file is replaced', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    const select = vi.fn((code: string) => ({ 'show-main-window': key(code) }));
    const reportWritten = vi.fn();
    const apply = (code: string, publishLocked?: (publish: () => void) => Promise<void>) =>
      appShortcutsPortableSettings.applyPatch(() => select(code), undefined, publishLocked, reportWritten);
    const original = disk();
    await expect(apply('F19', async () => {
      expect(select).not.toHaveBeenCalled();
      expect(native.keys.has('F19')).toBe(false);
      throw new Error('migration retired');
    })).rejects.toThrow('migration retired');
    expect(disk()).toEqual(original);
    expect(reportWritten).not.toHaveBeenCalled();
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      expect(native.keys.has('F19')).toBe(true);
      throw new Error('disk full');
    });
    await expect(apply('F19')).rejects.toThrow('disk full');
    expect(native.keys.has('F19')).toBe(false);
    expect(disk()['show-main-window']).toBeUndefined();
    expect(reportWritten).not.toHaveBeenCalled();
    expect(await apply('F19')).toBe(true);
    expect(await apply('F20')).toBe(false);
    expect(reportWritten.mock.calls).toEqual([[['show-main-window']], [[]]]);
    expect(disk()['show-main-window']).toEqual(key('F19'));
    native.keys.get('F19')!();
    expect(showMainWindow).toHaveBeenCalledOnce();
    expect(native.keys.has('F20')).toBe(false);
  });

  it('releases the candidate on host write failure and allows a later retry', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setOverride('show-main-window', 'F17');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(commitHostBinding('F19')).rejects.toThrow();
    expect(disk()['show-main-window']).toEqual(key('F17'));
    expect(native.keys.has('F19')).toBe(false);
    native.keys.get('F17')!();
    await commitHostBinding('F19');
    expect(native.keys.has('F17')).toBe(false);
    native.keys.get('F19')!();
    expect(showMainWindow).toHaveBeenCalledTimes(2);
  });

  it('reports an external claim made after a Host commit while recording', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setOverride('show-main-window', 'F17');
    record(true);
    await expect(commitHostBinding('F19')).resolves.toMatchObject({ status: 'ready', applicationFailed: false });
    expect(disk()['show-main-window']).toEqual(key('F19'));
    expect(native.keys.size).toBe(0);

    const external = vi.fn();
    native.keys.set('F19', external);
    record(false);
    expect(native.keys.get('F19')).toBe(external);
    expect(snapshot().globalFailures).toEqual(['show-main-window']);
    native.keys.get('F18')!();
    expect(captureRegion).toHaveBeenCalledOnce();
    expect(showMainWindow).not.toHaveBeenCalled();
  });

  it('releases a tentative key on disk failure and gives the recorder the saved key until cleanup', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    await setOverride('show-main-window', 'F17');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(setOverride('show-main-window', 'F19')).rejects.toThrow('APP_SHORTCUTS_WRITE_FAILED');
    expect(disk()['show-main-window']).toEqual(key('F17'));
    expect(native.keys.has('F19')).toBe(false);
    native.keys.get('F17')!();
    record(true);
    await setOverride('show-main-window', 'F19');
    expect(native.keys.has('F19')).toBe(false);
    expect(showMainWindow).toHaveBeenCalledTimes(1);
    record(false);
    native.keys.get('F19')!();
    expect(showMainWindow).toHaveBeenCalledTimes(2);
    expect(native.keys.has('F17')).toBe(false);
  });
});
