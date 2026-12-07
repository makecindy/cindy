import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppShortcutOverrides } from '../../../shared/appShortcuts';
import { nativeShortcutSettings } from '../../host-settings/additionalShortcuts';
import { getAppShortcutStore, registerAppShortcutIpc } from '../index';
import { registerGlobalAppShortcuts } from '../registerGlobalAppShortcuts';

const native = vi.hoisted(() => ({
  keys: new Map<string, () => void>(),
  invoke: vi.fn(),
  on: vi.fn(),
  directory: '',
}));
vi.mock('electron', () => ({
  app: { getPath: () => native.directory },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: native.invoke, on: native.on },
  globalShortcut: {
    register(key: string, callback: () => void) {
      if (native.keys.has(key)) return false;
      native.keys.set(key, callback);
      return true;
    },
    unregister: (key: string) => native.keys.delete(key),
  },
}));
vi.mock('../../linuxX11Session.js', () => ({ isLinuxX11Session: () => true }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));

function key(code: string) {
  return { code, ctrl: false, alt: false, meta: false, shift: false };
}
let setBinding: (event: object, id: string, combo: ReturnType<typeof key> | null) => unknown;
let setRecording: (event: object, active: boolean) => void;
let getBindings: (event: object) => void;
function setOverride(id: string, code: string | null) {
  return setBinding({}, id, code === null ? null : key(code));
}
function record(active: boolean) {
  setRecording({ sender: { once: vi.fn() } }, active);
}
function snapshot(): { overrides: AppShortcutOverrides; globalFailures: string[] } {
  const event = { returnValue: undefined };
  getBindings(event);
  return event.returnValue!;
}
function disk() {
  return JSON.parse(fs.readFileSync(path.join(native.directory, 'app-shortcuts.v1.json'), 'utf8')).overrides;
}

function commitHostBinding(code: string) {
  const before = nativeShortcutSettings.read();
  if (before.status !== 'ready') throw new Error('Expected readable shortcut settings');
  return nativeShortcutSettings.commit({
    set: {
      entries: [
        { id: 'show-main-window', ...key(code) },
        { id: 'region-screenshot', ...key('F18') },
      ],
    },
    clear: [],
  }, { expectedRevision: before.revision });
}

// Unit: exercise the same IPC mutations and reads as the recorder with a real
// preference file. The fake OS holds one callback per key, like Electron.
describe('desktop global shortcuts', () => {
  const showMainWindow = vi.fn();
  const captureRegion = vi.fn();
  let stop: (() => void) | undefined;
  beforeAll(() => {
    registerAppShortcutIpc();
    setBinding = native.invoke.mock.calls.find(([channel]) => channel === 'app-shortcuts:set-override')![1];
    setRecording = native.on.mock.calls.find(([channel]) => channel === 'app-shortcuts:set-recording')![1];
    getBindings = native.on.mock.calls.find(([channel]) => channel === 'app-shortcuts:get')![1];
  });
  beforeEach(() => {
    vi.stubEnv('XDT_DISABLE_GLOBAL_SHORTCUTS', '');
    native.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-shortcut-'));
    native.keys.clear();
    showMainWindow.mockClear();
    captureRegion.mockClear();
    getAppShortcutStore().resetAll();
    setOverride('region-screenshot', 'F18');
  });
  afterEach(() => {
    record(false);
    stop?.();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(native.directory, { recursive: true, force: true });
  });

  it('claims no show key by default, releases recordings, and routes both keys after a host swap', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect([...native.keys.keys()]).toEqual(['F18']);
    setOverride('show-main-window', 'F17');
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
    setOverride('show-main-window', null);
    expect([...native.keys.keys()]).toEqual(['F17']);
    stop();
    expect(native.keys.size).toBe(0);
  });

  it('reports occupied saved keys independently without releasing another owner', () => {
    const otherApp = vi.fn();
    setOverride('show-main-window', 'F17');
    native.keys.set('F17', otherApp);
    native.keys.set('F18', otherApp);
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect(snapshot().globalFailures).toEqual(['region-screenshot', 'show-main-window']);
    setOverride('region-screenshot', null);
    expect(snapshot().globalFailures).toEqual(['show-main-window']);
    setOverride('show-main-window', null);
    expect(snapshot().globalFailures).toEqual([]);
    expect([...native.keys.values()]).toEqual([otherApp, otherApp]);
  });

  it.each([false, true])('retains the old key and file on rejected rebind (recording=%s)', recording => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    setOverride('show-main-window', 'F17');
    const otherApp = vi.fn();
    native.keys.set('F20', otherApp);
    record(recording);
    expect(() => setOverride('show-main-window', 'F20')).toThrow('APP_SHORTCUT_UNAVAILABLE');
    expect(snapshot().overrides['show-main-window']).toEqual(key('F17'));
    expect(disk()['show-main-window']).toEqual(key('F17'));
    expect(native.keys.get('F20')).toBe(otherApp);
    record(false);
    native.keys.get('F17')!();
    expect(showMainWindow).toHaveBeenCalledOnce();
  });

  it('rejects a host commit to an externally owned key without changing either binding or the file', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    setOverride('show-main-window', 'F17');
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

  it('releases the candidate on host write failure and allows a later retry', async () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    setOverride('show-main-window', 'F17');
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

  it('releases a tentative key on disk failure, then holds the successful key through recorder cleanup', () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    setOverride('show-main-window', 'F17');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => setOverride('show-main-window', 'F19')).toThrow('APP_SHORTCUTS_WRITE_FAILED');
    expect(disk()['show-main-window']).toEqual(key('F17'));
    expect(native.keys.has('F19')).toBe(false);
    native.keys.get('F17')!();
    record(true);
    setOverride('show-main-window', 'F19');
    const reserved = native.keys.get('F19')!;
    reserved();
    expect(showMainWindow).toHaveBeenCalledTimes(1);
    record(false);
    expect(native.keys.get('F19')).toBe(reserved);
    native.keys.get('F19')!();
    expect(showMainWindow).toHaveBeenCalledTimes(2);
    expect(native.keys.has('F17')).toBe(false);
  });
});
