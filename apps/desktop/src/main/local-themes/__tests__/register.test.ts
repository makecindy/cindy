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
  watchOmarchyTheme: () => null,
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import { inspectCindyFile } from '../../cindy-files/cindyFilesCore';
import * as themesLoader from '../loader';
import { getLocalThemesDir, loadLocalThemesSync, resetLocalThemesMigrationForTest } from '../loader';
import { installThemePackage } from '../packages';
import { registerLocalThemesIpc } from '../register';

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
