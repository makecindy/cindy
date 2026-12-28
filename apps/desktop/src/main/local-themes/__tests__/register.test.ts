import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  home: '',
  dialogResult: { canceled: false, filePaths: [] as string[] },
  guard: vi.fn(),
  mainSend: vi.fn(),
  sidebarSend: vi.fn(),
  untrustedSend: vi.fn(),
  refresh: vi.fn(),
  watchOmarchy: vi.fn<(_onChange: () => void) => null>(() => null),
  warn: vi.fn(),
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  syncHandlers: new Map<string, (event: { returnValue?: unknown }) => void>(),
}));

const mainWindow = {
  id: 1,
  isDestroyed: () => false,
  webContents: {
    send: state.mainSend,
    isDestroyed: () => false,
    mainFrame: { url: 'http://127.0.0.1:5173/' },
  },
};

const sidebarWindow = {
  id: 2,
  isDestroyed: () => false,
  webContents: {
    send: state.sidebarSend,
    isDestroyed: () => false,
    mainFrame: { url: 'http://127.0.0.1:5173/?sidebarWindow=1#/sidebar-window' },
  },
};

const untrustedWindow = {
  id: 3,
  isDestroyed: () => false,
  webContents: {
    send: state.untrustedSend,
    isDestroyed: () => false,
    mainFrame: { url: 'https://example.com/' },
  },
};

vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      state.handlers.set(name, handler);
    },
    on: (name: string, handler: (event: { returnValue?: unknown }) => void) => {
      state.syncHandlers.set(name, handler);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [mainWindow, sidebarWindow, untrustedWindow],
    fromWebContents: () => mainWindow,
  },
  dialog: {
    showOpenDialog: async () => state.dialogResult,
  },
  shell: {
    openPath: async () => '',
  },
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => state.home },
    homedir: () => state.home,
  };
});

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: state.guard,
  isTrustedCindyRendererWindow: (win: { webContents?: { mainFrame?: { url?: string } } }) =>
    Boolean(win?.webContents?.mainFrame?.url?.startsWith('http://127.0.0.1:5173/')),
}));

vi.mock('../../appearance-settings-ipc', () => ({
  refreshAppearanceTheme: state.refresh,
}));

vi.mock('../omarchy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../omarchy')>(),
  watchOmarchyTheme: state.watchOmarchy,
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn: state.warn, error() {} }),
}));

import { inspectCindyFile } from '../../cindy-files/cindyFilesCore';
import * as themesLoader from '../loader';
import { getLocalThemesDir, loadLocalThemesSync, resetLocalThemesMigrationForTest } from '../loader';
import { installThemePackage } from '../packages';
import { broadcastLocalThemes, registerLocalThemesIpc } from '../register';

const VSCODE_THEME = JSON.stringify({
  name: 'Nordic Night',
  type: 'dark',
  colors: {
    'editor.background': '#2e3440',
    'editor.foreground': '#d8dee9',
    'sideBar.background': '#242933',
    'list.hoverBackground': '#3b4252',
    'panel.border': '#434c5e',
    'button.background': '#88c0d0',
  },
  tokenColors: [{ scope: 'comment', settings: { foreground: '#616e88' } }],
});

function invokeListSync(): unknown {
  const syncEvent: { returnValue?: unknown } = {};
  state.syncHandlers.get('local-themes:list-sync')!(syncEvent);
  return syncEvent.returnValue;
}

describe('local-themes IPC broadcasts to detached windows', () => {
  let root: string;
  let vscodeThemePath: string;
  const event = { sender: { id: 1 } };

  const saveEditableTheme = (surface: string) => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'editable.json'), JSON.stringify({
      id: 'editable',
      name: 'Editable',
      type: 'dark',
      colors: { surface },
    }));
  };
  const themeSurface = (result: unknown) =>
    (result as { themes?: { colors?: { surface?: string } }[] }).themes?.[0]?.colors?.surface;
  const pushedSurfaces = (send: typeof state.mainSend) =>
    send.mock.calls.map(call => themeSurface(call[1]));
  const flushEventLoop = () => new Promise<void>((resolve) => {
    setImmediate(() => setImmediate(resolve));
  });
  async function overlapWithSyncRead(
    order: 'readLate' | 'readEarly',
    start: () => Promise<unknown>,
    during: () => void | Promise<void>,
  ) {
    const read = themesLoader.loadLocalThemes;
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementationOnce(async () => {
      const early = order === 'readEarly' ? await read() : undefined;
      ready.resolve();
      await gate.promise;
      return early ?? await read();
    });
    const pending = start();
    try {
      await ready.promise;
      await during();
      gate.resolve();
      return await pending;
    } finally {
      gate.resolve();
      await pending.catch(() => undefined);
      scan.mockRestore();
    }
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-themes-register-')));
    state.home = path.join(root, 'home');
    vscodeThemePath = path.join(root, 'nordic-night.json');
    fs.writeFileSync(vscodeThemePath, VSCODE_THEME, 'utf8');
    state.dialogResult = { canceled: false, filePaths: [vscodeThemePath] };
    resetLocalThemesMigrationForTest();
    state.handlers.clear();
    state.syncHandlers.clear();
    state.guard.mockReset();
    state.mainSend.mockReset();
    state.sidebarSend.mockReset();
    state.untrustedSend.mockReset();
    state.refresh.mockReset();
    state.watchOmarchy.mockClear();
    state.warn.mockReset();
    registerLocalThemesIpc();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('broadcasts local-themes:changed to trusted windows on local-themes:import', async () => {
    const res = await state.handlers.get('local-themes:import')!(event);
    expect(res).toMatchObject({
      canceled: false,
      written: [expect.objectContaining({ id: 'nordic-night' })],
    });
    expect(loadLocalThemesSync().themes.map((t) => t.id)).toEqual(['nordic-night-local']);

    const expected = expect.objectContaining({
      success: true,
      themes: [expect.objectContaining({ id: 'nordic-night-local' })],
    });
    expect(state.mainSend).toHaveBeenCalledTimes(1);
    expect(state.mainSend).toHaveBeenCalledWith('local-themes:changed', expected);
    expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    expect(state.sidebarSend).toHaveBeenCalledWith('local-themes:changed', expected);
    expect(state.untrustedSend).not.toHaveBeenCalled();
  });

  it('does not broadcast when local-themes:import is canceled, invalid, or from an untrusted sender', async () => {
    state.dialogResult = { canceled: true, filePaths: [] };
    expect(await state.handlers.get('local-themes:import')!(event)).toEqual({ canceled: true });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    const unsupportedPath = path.join(root, 'bad.txt');
    fs.writeFileSync(unsupportedPath, 'not a theme', 'utf8');
    state.dialogResult = { canceled: false, filePaths: [unsupportedPath] };
    await expect(state.handlers.get('local-themes:import')!(event)).rejects.toThrow();
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    state.dialogResult = { canceled: false, filePaths: [vscodeThemePath] };
    state.guard.mockImplementationOnce(() => {
      throw new Error('Untrusted sender');
    });
    await expect(state.handlers.get('local-themes:import')!(event)).rejects.toThrow('Untrusted sender');
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();
  });

  it('broadcasts local-themes:changed to trusted windows on local-themes:write', async () => {
    const res = await state.handlers.get('local-themes:write')!(event, {
      baseId: 'copied',
      theme: {
        id: 'copied',
        name: 'Copied',
        type: 'dark',
        colors: { surface: '#181818' },
      },
    });
    expect(res).toMatchObject({ success: true, finalId: 'copied' });

    const expected = expect.objectContaining({
      success: true,
      themes: [expect.objectContaining({ id: 'copied-local' })],
    });
    expect(state.mainSend).toHaveBeenCalledTimes(1);
    expect(state.mainSend).toHaveBeenCalledWith('local-themes:changed', expected);
    expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    expect(state.sidebarSend).toHaveBeenCalledWith('local-themes:changed', expected);
    expect(state.untrustedSend).not.toHaveBeenCalled();
  });

  it('does not broadcast when local-themes:write fails', async () => {
    const res = await state.handlers.get('local-themes:write')!(event, {
      baseId: '!!!',
      theme: {
        id: 'invalid',
        name: 'Invalid',
        type: 'dark',
        colors: { surface: '#181818' },
      },
    });
    expect(res).toMatchObject({ success: false });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();
  });

  it('does not broadcast on local-themes:list-sync and broadcasts updated theme JSON on local-themes:list', async () => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'editable.json');
    fs.writeFileSync(filePath, JSON.stringify({
      id: 'editable',
      name: 'Editable',
      type: 'dark',
      colors: { surface: '#111111' },
    }), 'utf8');

    expect(invokeListSync()).toMatchObject({
      success: true,
      themes: [expect.objectContaining({ id: 'editable-local' })],
    });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    fs.writeFileSync(filePath, JSON.stringify({
      id: 'editable',
      name: 'Editable',
      type: 'dark',
      colors: { surface: '#222222' },
    }), 'utf8');

    const listed = await state.handlers.get('local-themes:list')!(event);
    const expected = expect.objectContaining({
      success: true,
      themes: [expect.objectContaining({
        id: 'editable-local',
        colors: expect.objectContaining({ surface: '#222222' }),
      })],
    });
    expect(listed).toEqual(expected);
    expect(state.mainSend).toHaveBeenCalledTimes(1);
    expect(state.mainSend).toHaveBeenCalledWith('local-themes:changed', expected);
    expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    expect(state.sidebarSend).toHaveBeenCalledWith('local-themes:changed', expected);
    expect(state.untrustedSend).not.toHaveBeenCalled();
  });

  it.each(['sync', 'broadcast'])('keeps a partially written theme out of list broadcasts after a valid %s', async (baseline) => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    const valid = baseline === 'sync' ? invokeListSync() : await list(event);
    expect(themeSurface(valid)).toBe('#111111');
    state.mainSend.mockClear();
    state.sidebarSend.mockClear();

    fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{"id":"editable",');
    const incomplete = invokeListSync();
    expect(incomplete).toMatchObject({ success: true, themes: [], diagnostics: [{ file: 'editable.json' }] });
    expect(await list(event)).toEqual(incomplete);
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    saveEditableTheme('#222222');
    const recovered = await list(event);
    expect(themeSurface(recovered)).toBe('#222222');
    expect(pushedSurfaces(state.mainSend)).toEqual(['#222222']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
  });

  it('lets a complete in-flight scan broadcast after a newer partial list was skipped', async () => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    await list(event);
    saveEditableTheme('#222222');
    const result = await overlapWithSyncRead('readEarly', () => list(event), async () => {
      fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{');
      expect(await list(event)).toMatchObject({ success: true, diagnostics: [{ file: 'editable.json' }] });
      saveEditableTheme('#222222');
    });
    expect(themeSurface(result)).toBe('#222222');
    expect(pushedSurfaces(state.mainSend)).toEqual(['#111111', '#222222']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#111111', '#222222']);
  });

  it('does not broadcast a newly incomplete catch-up triggered by list', async () => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    await list(event);
    const read = themesLoader.loadLocalThemes;
    const catchUp = Promise.withResolvers<void>();
    let reads = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      reads++;
      if (reads <= 3) {
        saveEditableTheme('#222222');
        invokeListSync();
        saveEditableTheme('#333333');
        return await read();
      }
      fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{');
      const result = await read();
      catchUp.resolve();
      return result;
    });
    try {
      expect(themeSurface(await list(event))).toBe('#333333');
      await catchUp.promise;
      await flushEventLoop();
      expect(reads).toBe(4);
      expect(pushedSurfaces(state.mainSend)).toEqual(['#111111', '#333333']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#111111', '#333333']);
    } finally {
      scan.mockRestore();
    }
  });

  it('broadcasts updates for other themes when a file was already broken at startup', async () => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    fs.writeFileSync(path.join(getLocalThemesDir(), 'broken.json'), '{');
    expect(invokeListSync()).toMatchObject({ diagnostics: [{ file: 'broken.json' }] });
    saveEditableTheme('#222222');
    expect(themeSurface(await list(event))).toBe('#222222');
    expect(pushedSurfaces(state.mainSend)).toEqual(['#222222']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
  });

  it('protects a theme read by a window after a failed startup read', async () => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    const file = path.join(getLocalThemesDir(), 'editable.json');
    fs.writeFileSync(file, '{');
    expect(invokeListSync()).toMatchObject({ diagnostics: [{ file: 'editable.json' }] });
    saveEditableTheme('#222222');
    expect(themeSurface(invokeListSync())).toBe('#222222');
    fs.writeFileSync(file, '{');
    expect(await list(event)).toMatchObject({ success: true, diagnostics: [{ file: 'editable.json' }] });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();
  });

  it('broadcasts a true deletion with no failed file diagnostic', async () => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    await list(event);
    fs.rmSync(path.join(getLocalThemesDir(), 'editable.json'));
    const result = { success: true, themes: [], diagnostics: [] };
    expect(await list(event)).toEqual(result);
    expect(state.mainSend).toHaveBeenLastCalledWith('local-themes:changed', result);
    expect(state.sidebarSend).toHaveBeenLastCalledWith('local-themes:changed', result);
  });

  async function installMistTheme() {
    const zip = new JSZip();
    zip.file('cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: ['mist.json'] }));
    zip.file('mist.json', JSON.stringify({ id: 'mist', name: 'Mist', type: 'dark', colors: { surface: '#181818' } }));
    const pkgPath = path.join(root, 'mist.cindy');
    fs.writeFileSync(pkgPath, await zip.generateAsync({ type: 'nodebuffer' }));
    const inspected = await inspectCindyFile(pkgPath);
    if (inspected.type !== 'theme') throw new Error('expected theme package');
    await installThemePackage(inspected, getLocalThemesDir());
  }

  it.each([false, true])('protects a recovered theme after returning a different partial list, overlay sync %s', async (syncFirst) => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    const a = path.join(getLocalThemesDir(), 'editable.json');
    const b = path.join(getLocalThemesDir(), 'other.json');
    fs.writeFileSync(a, '{');
    expect(invokeListSync()).toMatchObject({ themes: [], diagnostics: [{ file: 'editable.json' }] });

    saveEditableTheme('#222222');
    fs.writeFileSync(b, '{');
    expect(await list(event)).toMatchObject({
      success: true,
      themes: [expect.objectContaining({ id: 'editable-local' })],
      diagnostics: [{ file: 'other.json' }],
    });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    fs.writeFileSync(b, JSON.stringify({ id: 'other', name: 'Other', type: 'dark', colors: { surface: '#444444' } }));
    fs.writeFileSync(a, '{');
    if (syncFirst) expect(invokeListSync()).toMatchObject({ diagnostics: [{ file: 'editable.json' }] });
    expect(await list(event)).toMatchObject({ success: true, diagnostics: [{ file: 'editable.json' }] });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    saveEditableTheme('#333333');
    const recovered = await list(event);
    expect(recovered).toMatchObject({
      success: true,
      themes: [expect.objectContaining({ id: 'editable-local' }), expect.objectContaining({ id: 'other-local' })],
      diagnostics: [],
    });
    expect(state.mainSend).toHaveBeenCalledExactlyOnceWith('local-themes:changed', recovered);
    expect(state.sidebarSend).toHaveBeenCalledExactlyOnceWith('local-themes:changed', recovered);
  });

  const writtenTheme = { id: 'spare', name: 'Spare', type: 'dark', colors: { surface: '#181818' } };
  const writeSpareTheme = () => state.handlers.get('local-themes:write')!(event, { baseId: 'spare', theme: writtenTheme });

  it.each(['write', 'import'])('returns a successful %s and its theme while withholding a newly incomplete broadcast', async (source) => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    expect(themeSurface(invokeListSync())).toBe('#111111');
    fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{"id":"editable",');
    const id = source === 'write' ? 'spare-local' : 'nordic-night-local';
    if (source === 'write') await expect(writeSpareTheme()).resolves.toMatchObject({ success: true });
    else await expect(state.handlers.get('local-themes:import')!(event)).resolves.toMatchObject({
      canceled: false, written: [expect.objectContaining({ id: 'nordic-night' })],
    });
    expect(state.mainSend).not.toHaveBeenCalled();
    const forCaller = await list(event);
    expect(forCaller).toMatchObject({
      success: true, themes: [expect.objectContaining({ id })], diagnostics: [{ file: 'editable.json' }],
    });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();

    saveEditableTheme('#222222');
    const recovered = await list(event);
    expect(recovered).toMatchObject({
      success: true,
      themes: expect.arrayContaining([expect.objectContaining({ id }), expect.objectContaining({ id: 'editable-local' })]),
      diagnostics: [],
    });
    expect(state.mainSend).toHaveBeenCalledExactlyOnceWith('local-themes:changed', recovered);
    expect(state.sidebarSend).toHaveBeenCalledExactlyOnceWith('local-themes:changed', recovered);
  });

  const catchUpCases = (['list', 'write', 'remove'] as const).flatMap(source =>
    (['partial', 'complete'] as const).map(result => ({ source, result })));
  it.each(catchUpCases)('handles a $result catch-up first scheduled by $source', async ({ source, result }) => {
    const list = state.handlers.get('local-themes:list')!;
    saveEditableTheme('#111111');
    if (source === 'remove') await installMistTheme();
    await list(event);
    state.mainSend.mockClear();
    state.sidebarSend.mockClear();
    const read = themesLoader.loadLocalThemes;
    const catchUp = Promise.withResolvers<void>();
    let reads = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      reads++;
      if (reads <= 3) {
        saveEditableTheme('#222222');
        invokeListSync();
        saveEditableTheme('#333333');
        return await read();
      }
      if (result === 'partial') fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{');
      else saveEditableTheme('#444444');
      const snapshot = await read();
      catchUp.resolve();
      return snapshot;
    });
    try {
      if (source === 'write') await expect(writeSpareTheme()).resolves.toMatchObject({ success: true });
      else if (source === 'remove') await expect(state.handlers.get('local-themes:remove')!(event, 'mist-local')).resolves.toMatchObject({ success: true });
      else await list(event);
      await catchUp.promise;
      await flushEventLoop();
      expect(reads).toBe(4);
      const expected = result === 'partial' ? ['#333333'] : ['#333333', '#444444'];
      expect(pushedSurfaces(state.mainSend)).toEqual(expected);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(expected);
    } finally {
      scan.mockRestore();
    }
  });

  it.each(['remove', 'Omarchy'])('retains the existing %s broadcast even with a new diagnostic', async (source) => {
    saveEditableTheme('#111111');
    if (source === 'remove') await installMistTheme();
    await state.handlers.get('local-themes:list')!(event);
    state.mainSend.mockClear();
    state.sidebarSend.mockClear();
    fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{');

    switch (source) {
      case 'remove':
        expect(await state.handlers.get('local-themes:remove')!(event, 'mist-local')).toMatchObject({ success: true });
        break;
      case 'Omarchy':
        state.watchOmarchy.mock.calls[0]![0]();
        break;
    }
    const payload = expect.objectContaining({ success: true, diagnostics: [{ file: 'editable.json', error: expect.any(String) }] });
    await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledExactlyOnceWith('local-themes:changed', payload));
    expect(state.sidebarSend).toHaveBeenCalledExactlyOnceWith('local-themes:changed', payload);
  });

  it('does not broadcast an error payload when local-themes:list fails top-level scan', async () => {
    invokeListSync();
    const cindyDir = path.join(state.home, '.cindy');
    fs.rmSync(path.join(cindyDir, 'themes'), { recursive: true, force: true });
    fs.mkdirSync(cindyDir, { recursive: true });
    fs.writeFileSync(path.join(cindyDir, 'themes'), 'blocked-by-file', 'utf8');

    const listed = await state.handlers.get('local-themes:list')!(event);
    expect(listed).toMatchObject({ success: false, themes: [] });
    expect(state.mainSend).not.toHaveBeenCalled();
    expect(state.sidebarSend).not.toHaveBeenCalled();
  });

  it('still broadcasts to detached sidebar when appearance refresh fails or main window send throws', async () => {
    state.refresh.mockRejectedValueOnce(new Error('appearance restore failed'));
    state.mainSend.mockImplementationOnce(() => {
      throw new Error('render frame disposed');
    });

    const res = await state.handlers.get('local-themes:write')!(event, {
      baseId: 'resilient',
      theme: {
        id: 'resilient',
        name: 'Resilient',
        type: 'dark',
        colors: { surface: '#1a1b26' },
      },
    });
    expect(res).toMatchObject({ success: true, finalId: 'resilient' });
    expect(state.sidebarSend).toHaveBeenCalledWith(
      'local-themes:changed',
      expect.objectContaining({
        success: true,
        themes: [expect.objectContaining({ id: 'resilient-local' })],
      }),
    );
  });

  it('keeps local-themes:remove broadcasting through the shared notification path', async () => {
    const zip = new JSZip();
    zip.file('cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: ['light.json'] }));
    zip.file('light.json', JSON.stringify({ id: 'mist', name: 'Mist', type: 'light', colors: { surface: '#ffffff' } }));
    const pkgPath = path.join(root, 'mist.cindy');
    fs.writeFileSync(pkgPath, await zip.generateAsync({ type: 'nodebuffer' }));
    const inspected = await inspectCindyFile(pkgPath);
    if (inspected.type !== 'theme') throw new Error('expected theme package');
    await installThemePackage(inspected, getLocalThemesDir());

    const res = await state.handlers.get('local-themes:remove')!(event, 'mist-local');
    expect(res).toMatchObject({ success: true, id: 'mist-local' });
    expect(state.sidebarSend).toHaveBeenCalledWith(
      'local-themes:changed',
      expect.objectContaining({ success: true, themes: [] }),
    );
  });

  it('does not replace a new sidebar theme with a late list snapshot', async () => {
    const read = themesLoader.loadLocalThemes;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let captured!: () => void;
    const ready = new Promise<void>((resolve) => { captured = resolve; });
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementationOnce(async () => {
      const previous = await read();
      captured();
      await gate;
      return previous;
    });
    const pending = state.handlers.get('local-themes:list')!(event);
    try {
      await ready;
      const imported = await state.handlers.get('local-themes:import')!(event);
      expect(imported).toMatchObject({ canceled: false });
      await state.handlers.get('local-themes:list')!(event);
      expect(state.sidebarSend).toHaveBeenCalled();
    } finally {
      release();
      await pending;
      scan.mockRestore();
    }
    expect(state.sidebarSend).toHaveBeenLastCalledWith(
      'local-themes:changed',
      expect.objectContaining({ themes: [expect.objectContaining({ id: 'nordic-night-local' })] }),
    );
    expect(await pending).toEqual(state.sidebarSend.mock.lastCall![1]);
  });

  it('returns a late scan error even after a newer successful scan', async () => {
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<Awaited<ReturnType<typeof themesLoader.loadLocalThemes>>>();
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    try {
      const list = state.handlers.get('local-themes:list')!;
      const pending = list(event);
      await started.promise;
      expect(await list(event)).toMatchObject({ success: true });
      result.resolve({ success: false, error: 'scan failed', themes: [], diagnostics: [] });
      expect(await pending).toMatchObject({ success: false, error: 'scan failed' });
      expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    } finally {
      scan.mockRestore();
    }
  });

  it('broadcasts the newer synchronous snapshot when an old async scan finishes', async () => {
    saveEditableTheme('#111111');
    const read = themesLoader.loadLocalThemes;
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementationOnce(async () => {
      const previous = await read();
      ready.resolve();
      await gate.promise;
      return previous;
    });
    const pending = state.handlers.get('local-themes:list')!(event);
    try {
      await ready.promise;
      saveEditableTheme('#222222');
      expect(invokeListSync()).toMatchObject({
        success: true,
        themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#222222' }) })],
      });
      expect(state.mainSend).not.toHaveBeenCalled();
      expect(state.sidebarSend).not.toHaveBeenCalled();
      gate.resolve();
      const listed = await pending;
      expect(themeSurface(listed)).toBe('#222222');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#222222']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
      expect(state.untrustedSend).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await pending.catch(() => undefined);
      scan.mockRestore();
    }
  });

  it('broadcasts a later disk change after a synchronous snapshot without concurrency', async () => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'editable.json');
    const save = (surface: string) => fs.writeFileSync(file, JSON.stringify({
      id: 'editable',
      name: 'Editable',
      type: 'dark',
      colors: { surface },
    }));
    save('#111111');
    expect(invokeListSync()).toMatchObject({
      success: true,
      themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#111111' }) })],
    });
    expect(state.mainSend).not.toHaveBeenCalled();
    save('#222222');
    const listed = await state.handlers.get('local-themes:list')!(event);
    expect(listed).toMatchObject({
      success: true,
      themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#222222' }) })],
    });
    expect(state.mainSend).toHaveBeenCalledTimes(1);
    expect(state.mainSend).toHaveBeenCalledWith('local-themes:changed', listed);
    expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    expect(state.sidebarSend).toHaveBeenCalledWith('local-themes:changed', listed);
  });

  it('does not advance the version or latest snapshot when the synchronous read fails', async () => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'editable.json');
    fs.writeFileSync(file, JSON.stringify({
      id: 'editable',
      name: 'Editable',
      type: 'dark',
      colors: { surface: '#111111' },
    }));
    const read = themesLoader.loadLocalThemes;
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementationOnce(async () => {
      const previous = await read();
      ready.resolve();
      await gate.promise;
      return previous;
    });
    const pending = state.handlers.get('local-themes:list')!(event);
    const parked = `${dir}-parked`;
    try {
      await ready.promise;
      fs.renameSync(dir, parked);
      fs.writeFileSync(dir, 'blocked-by-file');
      try {
        expect(invokeListSync()).toMatchObject({ success: false, themes: [] });
      } finally {
        fs.rmSync(dir, { force: true });
        fs.renameSync(parked, dir);
      }
      gate.resolve();
      expect(await pending).toMatchObject({
        success: true,
        themes: [expect.objectContaining({ id: 'editable-local' })],
      });
      expect(state.mainSend).toHaveBeenCalledTimes(1);
      expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      await pending.catch(() => undefined);
      if (fs.existsSync(parked)) { fs.rmSync(dir, { force: true }); fs.renameSync(parked, dir); }
      scan.mockRestore();
    }
  });

  it('broadcasts new theme content when an older scan reads after a synchronous snapshot', async () => {
    saveEditableTheme('#111111');
    const result = await overlapWithSyncRead('readLate', () => state.handlers.get('local-themes:list')!(event), () => {
      expect(invokeListSync()).toMatchObject({
        success: true,
        themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#111111' }) })],
      });
      saveEditableTheme('#222222');
    });
    expect(themeSurface(result)).toBe('#222222');
    expect(pushedSurfaces(state.mainSend)).toEqual(['#222222']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
    expect(state.untrustedSend).not.toHaveBeenCalled();
  });

  it('broadcasts a refreshed list when another window boots after the scan already read it', async () => {
    saveEditableTheme('#222222');
    const result = await overlapWithSyncRead('readEarly', () => state.handlers.get('local-themes:list')!(event), () => {
      expect(invokeListSync()).toMatchObject({
        success: true,
        themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#222222' }) })],
      });
    });
    expect(themeSurface(result)).toBe('#222222');
    expect(pushedSurfaces(state.mainSend)).toEqual(['#222222']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
  });

  it('broadcasts after local-themes:write when a window boots during the scan', async () => {
    const result = await overlapWithSyncRead('readEarly', () => state.handlers.get('local-themes:write')!(event, {
      baseId: 'copied',
      theme: {
        id: 'copied',
        name: 'Copied',
        type: 'dark',
        colors: { surface: '#181818' },
      },
    }), () => {
      expect(invokeListSync()).toMatchObject({
        success: true,
        themes: [expect.objectContaining({ id: 'copied-local' })],
      });
    });
    expect(result).toMatchObject({ success: true, finalId: 'copied' });
    expect(state.mainSend).toHaveBeenCalledTimes(1);
    expect(state.mainSend).toHaveBeenCalledWith('local-themes:changed', expect.objectContaining({
      success: true,
      themes: [expect.objectContaining({ id: 'copied-local' })],
    }));
    expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    expect(state.sidebarSend).toHaveBeenCalledWith('local-themes:changed', expect.objectContaining({
      success: true,
      themes: [expect.objectContaining({ id: 'copied-local' })],
    }));
  });

  it('broadcasts when another window boots during broadcastLocalThemes', async () => {
    saveEditableTheme('#333333');
    await overlapWithSyncRead('readEarly', () => broadcastLocalThemes(), () => {
      expect(invokeListSync()).toMatchObject({
        success: true,
        themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#333333' }) })],
      });
    });
    expect(pushedSurfaces(state.mainSend)).toEqual(['#333333']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#333333']);
  });

  it('broadcasts the last asynchronous read after sync reads exhaust rereads', async () => {
    const read = themesLoader.loadLocalThemes;
    const syncSurfaces = ['#111111', '#333333', '#555555'];
    const asyncSurfaces = ['#222222', '#444444', '#666666'];
    let reads = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      const index = reads++;
      saveEditableTheme(syncSurfaces[index]!);
      invokeListSync();
      saveEditableTheme(asyncSurfaces[index]!);
      return await read();
    });
    try {
      const listed = await state.handlers.get('local-themes:list')!(event);
      expect(reads).toBe(3);
      expect(themeSurface(listed)).toBe('#666666');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#666666']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#666666']);
      expect(themeSurface(loadLocalThemesSync())).toBe('#666666');
      expect(state.untrustedSend).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
    await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledTimes(2));
    expect(pushedSurfaces(state.mainSend)).toEqual(['#666666', '#666666']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#666666', '#666666']);
  });

  it('does not broadcast an incomplete synchronous list when async rereads are exhausted', async () => {
    saveEditableTheme('#111111');
    await state.handlers.get('local-themes:list')!(event);
    state.mainSend.mockClear();
    state.sidebarSend.mockClear();
    const read = themesLoader.loadLocalThemes;
    let reads = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      reads++;
      fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{');
      expect(invokeListSync()).toMatchObject({
        success: true,
        themes: [],
        diagnostics: [expect.objectContaining({ file: 'editable.json' })],
      });
      saveEditableTheme('#777777');
      return await read();
    });
    try {
      const listed = await state.handlers.get('local-themes:list')!(event);
      expect(reads).toBe(3);
      expect(themeSurface(listed)).toBe('#777777');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#777777']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#777777']);
      expect(state.untrustedSend).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
    await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledTimes(2));
    expect(pushedSurfaces(state.mainSend)).toEqual(['#777777', '#777777']);
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#777777', '#777777']);
  });

  it('schedules at most one catch-up and stops broadcasting when the disk stops changing', async () => {
    saveEditableTheme('#111111');
    const syncSurfaces = ['#121212', '#131313', '#141414', '#151515', '#161616', '#171717'];
    const asyncSurfaces = ['#222222', '#232323', '#242424', '#252525', '#262626', '#272727'];
    let calls = 0;
    let stable = false;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      calls++;
      if (stable) return loadLocalThemesSync();
      const index = calls - 1;
      saveEditableTheme(syncSurfaces[index]!);
      invokeListSync();
      saveEditableTheme(asyncSurfaces[index]!);
      return loadLocalThemesSync();
    });
    try {
      const list = state.handlers.get('local-themes:list')!;
      const [first, second] = await Promise.all([list(event), list(event)]);
      expect(calls).toBe(6);
      expect(themeSurface(first)).toBeDefined();
      expect(themeSurface(second)).toBeDefined();
      stable = true;
      await vi.waitFor(() => expect(calls).toBe(7));
      await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledTimes(3));
      expect(pushedSurfaces(state.mainSend).at(-1)).toBe('#272727');
      expect(pushedSurfaces(state.sidebarSend).at(-1)).toBe('#272727');
      await flushEventLoop();
      expect(calls).toBe(7);
      expect(state.mainSend).toHaveBeenCalledTimes(3);
      expect(state.sidebarSend).toHaveBeenCalledTimes(3);
      const stableListed = await state.handlers.get('local-themes:list')!(event);
      expect(calls).toBe(8);
      expect(themeSurface(stableListed)).toBe('#272727');
      expect(state.mainSend).toHaveBeenCalledTimes(4);
      await flushEventLoop();
      expect(calls).toBe(8);
      expect(state.mainSend).toHaveBeenCalledTimes(4);
      expect(state.untrustedSend).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
  });

  it('schedules another catch-up when a catch-up exhausts rereads under new sync reads', async () => {
    saveEditableTheme('#111111');
    const syncSurfaces = ['#212121', '#222222', '#232323', '#242424', '#252525', '#262626'];
    const asyncSurfaces = ['#111111', '#121212', '#131313', '#141414', '#151515', '#161616'];
    let calls = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      calls++;
      if (calls > 6) return loadLocalThemesSync();
      const index = calls - 1;
      saveEditableTheme(syncSurfaces[index]!);
      invokeListSync();
      saveEditableTheme(asyncSurfaces[index]!);
      const payload = loadLocalThemesSync();
      if (calls === 6) saveEditableTheme('#777777');
      return payload;
    });
    try {
      const listed = await state.handlers.get('local-themes:list')!(event);
      expect(themeSurface(listed)).toBe('#131313');
      expect(calls).toBe(3);
      await vi.waitFor(() => expect(calls).toBe(7), { timeout: 500 });
      await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledTimes(3));
      expect(pushedSurfaces(state.mainSend).at(-1)).toBe('#777777');
      expect(pushedSurfaces(state.sidebarSend).at(-1)).toBe('#777777');
      await flushEventLoop();
      expect(calls).toBe(7);
      expect(state.mainSend).toHaveBeenCalledTimes(3);
      expect(state.sidebarSend).toHaveBeenCalledTimes(3);
    } finally {
      scan.mockRestore();
    }
  });

  it('keeps the newer broadcast when an older scan exhausts rereads', async () => {
    saveEditableTheme('#111111');
    const read = themesLoader.loadLocalThemes;
    const thirdStarted = Promise.withResolvers<void>();
    const releaseThird = Promise.withResolvers<void>();
    let calls = 0;
    let pendingA: Promise<unknown> | undefined;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        saveEditableTheme('#222222');
        invokeListSync();
        saveEditableTheme('#111111');
        return loadLocalThemesSync();
      }
      if (calls === 2) {
        saveEditableTheme('#333333');
        invokeListSync();
        saveEditableTheme('#111111');
        return loadLocalThemesSync();
      }
      if (calls === 3) {
        const stale = loadLocalThemesSync();
        thirdStarted.resolve();
        await releaseThird.promise;
        return stale;
      }
      if (calls === 4) {
        saveEditableTheme('#444444');
        return loadLocalThemesSync();
      }
      return await read();
    });
    try {
      const list = state.handlers.get('local-themes:list')!;
      pendingA = list(event);
      await thirdStarted.promise;
      const newer = await list(event);
      expect(themeSurface(newer)).toBe('#444444');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#444444']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#444444']);
      invokeListSync();
      releaseThird.resolve();
      const older = await pendingA;
      expect(themeSurface(older)).toBe('#444444');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#444444']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#444444']);
      expect(state.untrustedSend).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(calls).toBe(5), { timeout: 500 });
      await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledTimes(2));
      expect(pushedSurfaces(state.mainSend).at(-1)).toBe('#444444');
      await flushEventLoop();
      expect(calls).toBe(5);
      expect(state.mainSend).toHaveBeenCalledTimes(2);
    } finally {
      releaseThird.resolve();
      await pendingA?.catch(() => undefined);
      scan.mockRestore();
    }
  });

  it('logs a background catch-up failure without an unhandled rejection', async () => {
    saveEditableTheme('#111111');
    const syncSurfaces = ['#222222', '#333333', '#444444', '#555555'];
    const asyncSurfaces = ['#111111', '#121212', '#131313', '#666666'];
    let calls = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      calls++;
      if (calls === 4) throw new Error('background scan failed');
      const index = calls - 1;
      saveEditableTheme(syncSurfaces[index]!);
      invokeListSync();
      saveEditableTheme(asyncSurfaces[index]!);
      return loadLocalThemesSync();
    });
    try {
      const listed = await state.handlers.get('local-themes:list')!(event);
      expect(calls).toBe(3);
      expect(themeSurface(listed)).toBe('#131313');
      expect(state.mainSend).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(state.warn).toHaveBeenCalledWith(
        'Local themes catch-up scan failed:',
        expect.objectContaining({ message: 'background scan failed' }),
      ));
      expect(calls).toBe(4);
      await flushEventLoop();
      expect(calls).toBe(4);
      expect(state.mainSend).toHaveBeenCalledTimes(1);
      expect(state.sidebarSend).toHaveBeenCalledTimes(1);
    } finally {
      scan.mockRestore();
    }
  });

  it('bounds rereads and schedules a catch-up when synchronous reads keep arriving', async () => {
    saveEditableTheme('#111111');
    const read = themesLoader.loadLocalThemes;
    const nextSurfaces = ['#222222', '#333333', '#444444'];
    let calls = 0;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      if (calls >= nextSurfaces.length) return await read();
      const captured = await read();
      saveEditableTheme(nextSurfaces[calls]!);
      calls++;
      invokeListSync();
      return captured;
    });
    try {
      const listed = await state.handlers.get('local-themes:list')!(event);
      expect(calls).toBe(3);
      expect(themeSurface(listed)).toBe('#333333');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#333333']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#333333']);
      await vi.waitFor(() => expect(state.mainSend).toHaveBeenCalledTimes(2));
      expect(pushedSurfaces(state.mainSend)).toEqual(['#333333', '#444444']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#333333', '#444444']);
      expect(themeSurface(state.sidebarSend.mock.lastCall![1])).toBe('#444444');
    } finally {
      scan.mockRestore();
    }
  });

  for (const hasBrokenFile of [false, true]) {
    it('publishes an older scan that matches a sync read taken after the last broadcast, broken file ' + hasBrokenFile, async () => {
      saveEditableTheme('#111111');
      if (hasBrokenFile) fs.writeFileSync(path.join(getLocalThemesDir(), 'broken.json'), '{', 'utf8');
      const result = await overlapWithSyncRead('readLate', () => state.handlers.get('local-themes:list')!(event), async () => {
        await state.handlers.get('local-themes:list')!(event);
        expect(pushedSurfaces(state.sidebarSend)).toEqual(['#111111']);
        saveEditableTheme('#222222');
        expect(themeSurface(invokeListSync())).toBe('#222222');
      });
      expect(themeSurface(result)).toBe('#222222');
      expect(pushedSurfaces(state.mainSend)).toEqual(['#111111', '#222222']);
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#111111', '#222222']);
    });
  }

  it('keeps a still older scan from replacing the list published after a sync read', async () => {
    saveEditableTheme('#111111');
    const read = themesLoader.loadLocalThemes;
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const staleCaptured = Promise.withResolvers<void>();
    const releaseStale = Promise.withResolvers<void>();
    const syncSurfaces = ['#222222', '#333333'];
    let calls = 0;
    let first: Promise<unknown> | undefined;
    let stale: Promise<unknown> | undefined;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      const call = ++calls;
      if (call === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else if (call <= 3) {
        saveEditableTheme(syncSurfaces[call - 2]!);
        invokeListSync();
        saveEditableTheme('#111111');
      } else if (call === 4) {
        const captured = await read();
        staleCaptured.resolve();
        await releaseStale.promise;
        return captured;
      }
      return await read();
    });
    try {
      const list = state.handlers.get('local-themes:list')!;
      first = list(event);
      await firstStarted.promise;
      stale = list(event);
      await staleCaptured.promise;
      saveEditableTheme('#444444');
      expect(themeSurface(await list(event))).toBe('#444444');
      saveEditableTheme('#555555');
      invokeListSync();
      releaseFirst.resolve();
      expect(themeSurface(await first)).toBe('#555555');
      releaseStale.resolve();
      expect(themeSurface(await stale)).toBe('#555555');
      await vi.waitFor(() => expect(state.sidebarSend).toHaveBeenCalledTimes(3));
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#444444', '#555555', '#555555']);
    } finally {
      releaseFirst.resolve();
      releaseStale.resolve();
      await Promise.allSettled([first, stale]);
      scan.mockRestore();
    }
  });

  it('keeps a later disk result broadcast after the sync read that an older scan matches', async () => {
    saveEditableTheme('#111111');
    const read = themesLoader.loadLocalThemes;
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    let pending: Promise<unknown> | undefined;
    const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        const old = await read();
        captured.resolve();
        await release.promise;
        return old;
      }
      if (calls <= 4) {
        saveEditableTheme('#111111');
        expect(themeSurface(invokeListSync())).toBe('#111111');
        saveEditableTheme('#222222');
      }
      return await read();
    });
    try {
      const list = state.handlers.get('local-themes:list')!;
      pending = list(event);
      await captured.promise;
      expect(themeSurface(await list(event))).toBe('#222222');
      release.resolve();
      expect(themeSurface(await pending)).toBe('#222222');
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
      await vi.waitFor(() => expect(state.sidebarSend).toHaveBeenCalledTimes(2));
      expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222', '#222222']);
    } finally {
      release.resolve();
      await pending?.catch(() => undefined);
      scan.mockRestore();
    }
  });

  for (const hasOlderBroadcast of [false, true]) {
    it('lets an in-flight complete scan replace a matching incomplete list, older broadcast ' + hasOlderBroadcast, async () => {
      saveEditableTheme('#111111');
      const list = state.handlers.get('local-themes:list')!;
      if (hasOlderBroadcast) await list(event);
      const read = themesLoader.loadLocalThemes;
      const fullStarted = Promise.withResolvers<void>();
      const partialCaptured = Promise.withResolvers<void>();
      const releaseFull = Promise.withResolvers<void>();
      const releasePartial = Promise.withResolvers<void>();
      let full: Promise<unknown> | undefined;
      let partial: Promise<unknown> | undefined;
      const scan = vi.spyOn(themesLoader, 'loadLocalThemes').mockImplementationOnce(async () => {
        fullStarted.resolve();
        await releaseFull.promise;
        return await read();
      }).mockImplementationOnce(async () => {
        const captured = await read();
        partialCaptured.resolve();
        await releasePartial.promise;
        return captured;
      });
      try {
        full = list(event);
        await fullStarted.promise;
        fs.writeFileSync(path.join(getLocalThemesDir(), 'editable.json'), '{', 'utf8');
        partial = list(event);
        await partialCaptured.promise;
        const sync = invokeListSync();
        expect(sync).toMatchObject({ themes: [], diagnostics: [{ file: 'editable.json' }] });
        releasePartial.resolve();
        expect(await partial).toEqual(sync);
        saveEditableTheme('#222222');
        releaseFull.resolve();
        expect(themeSurface(await full)).toBe('#222222');
        expect(pushedSurfaces(state.sidebarSend).at(-1)).toBe('#222222');
      } finally {
        releaseFull.resolve();
        releasePartial.resolve();
        await Promise.allSettled([full, partial]);
        scan.mockRestore();
      }
    });
  }

  it('keeps a complete broadcast when an older incomplete scan matches a sync read', async () => {
    saveEditableTheme('#111111');
    const theme = path.join(getLocalThemesDir(), 'editable.json');
    fs.writeFileSync(theme, '{', 'utf8');
    const result = await overlapWithSyncRead('readEarly', () => state.handlers.get('local-themes:list')!(event), async () => {
      saveEditableTheme('#222222');
      await state.handlers.get('local-themes:list')!(event);
      fs.writeFileSync(theme, '{', 'utf8');
      expect(invokeListSync()).toMatchObject({ themes: [], diagnostics: [{ file: 'editable.json' }] });
    });
    expect(themeSurface(result)).toBe('#222222');
    expect(pushedSurfaces(state.sidebarSend)).toEqual(['#222222']);
  });

  it('refreshes a sidebar that opened on a temporary edit before the file was restored', async () => {
    const dir = getLocalThemesDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'editable.json');
    const save = (surface: string) => fs.writeFileSync(file, JSON.stringify({
      id: 'editable',
      name: 'Editable',
      type: 'dark',
      colors: { surface },
    }));
    save('#111111');
    invokeListSync();
    save('#222222');
    expect(invokeListSync()).toMatchObject({ themes: [{ colors: { surface: '#222222' } }] });
    save('#111111');
    await state.handlers.get('local-themes:list')!(event);
    expect(state.sidebarSend).toHaveBeenLastCalledWith(
      'local-themes:changed',
      expect.objectContaining({
        themes: [expect.objectContaining({ colors: expect.objectContaining({ surface: '#111111' }) })],
      }),
    );
  });
});
