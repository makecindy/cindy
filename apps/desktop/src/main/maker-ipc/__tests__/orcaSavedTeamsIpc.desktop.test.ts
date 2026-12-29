import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { isOrcaTeamModeEnabled } from '../../../shared/orcaTeamMode';
import { dataOwnerStorageKey } from '../../dataOwnerPath';
import { markAppContentWindow } from '../../windowFocusClassifier';
import { getDesktopOrcaSavedTeamsService, registerOrcaSavedTeamsIpc, supportsDesktopOrcaSavedTeamsTools } from '../orcaSavedTeamsIpc.desktop';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  windows: new Map<unknown, BrowserWindow>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: (sender: unknown) => mocks.windows.get(sender) },
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'fixture-owner', ownerGeneration: 3 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

function windowEvent(registered: boolean) {
  const url = 'http://localhost:5173/';
  const mainFrame = { url, parent: null };
  const win = { isDestroyed: () => false, webContents: { mainFrame } } as unknown as BrowserWindow;
  mocks.windows.set(win.webContents, win);
  if (registered) markAppContentWindow(win);
  return { win, event: { sender: win.webContents, senderFrame: mainFrame } as IpcMainInvokeEvent };
}

afterEach(() => {
  mocks.windows.clear();
  mocks.handlers.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('allows trusted task windows to read and save but admits migration only from the development main window', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-saved-teams-windows-'));
  try {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', undefined);
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    const main = windowEvent(true);
    const task = windowEvent(true);
    const unregistered = windowEvent(false);
    const subframe = { ...task.event, senderFrame: { ...task.event.senderFrame, parent: task.event.senderFrame } } as IpcMainInvokeEvent;
    const notify = vi.fn();
    registerOrcaSavedTeamsIpc(ipcMain, { profileDir, canImport: true, enableTools: isOrcaTeamModeEnabled(), getMainWindow: () => main.win, notify });
    expect(supportsDesktopOrcaSavedTeamsTools()).toBe(true);
    const toolService = getDesktopOrcaSavedTeamsService()!;
    const toolRead = vi.spyOn(toolService, 'get');
    const stamp = { scope: dataOwnerStorageKey('fixture-owner'), generation: 3 };
    const handle = (method: string, event: IpcMainInvokeEvent, ...args: unknown[]) =>
      Promise.resolve().then(() => mocks.handlers.get('maker:orca-saved-teams:' + method)!(event, stamp, ...args));
    const migration = { kind: 'import', source: { kind: 'missing' } };
    const add = { kind: 'add', name: 'Release review', members: [{ role: 'reviewer', agent: 'codex', model: '', providerId: null }] };
    await expect(handle('get', main.event)).resolves.toMatchObject({ ok: true, canImport: true });
    expect(toolRead).toHaveBeenCalledOnce();
    await expect(handle('get', task.event)).resolves.toMatchObject({ ok: true, canImport: false });
    await expect(handle('apply', task.event, migration)).rejects.toThrow('[PERMISSION_DENIED]');
    await expect(handle('get', task.event)).resolves.toMatchObject({ snapshot: { revision: 0, legacyImport: null } });
    await expect(handle('apply', task.event, add)).resolves.toMatchObject({ ok: true, snapshot: { revision: 1 } });
    await expect(handle('get', main.event)).resolves.toMatchObject({ snapshot: { favorites: [{ name: add.name }] } });
    for (const event of [unregistered.event, subframe]) {
      await expect(handle('get', event)).rejects.toThrow('[PERMISSION_DENIED]');
      await expect(handle('apply', event, add)).rejects.toThrow('[PERMISSION_DENIED]');
    }
    await expect(handle('apply', main.event, migration)).resolves.toMatchObject({ ok: true, snapshot: { legacyImport: { importedCount: 0 } } });
    await expect(toolService.apply({ ...add, name: 'Tool review' })).resolves.toMatchObject({ ok: true, snapshot: { revision: 3 } });
    expect(notify).toHaveBeenLastCalledWith('maker:orca-saved-teams:changed', 3, { dataOwnerId: 'fixture-owner', ownerGeneration: 3 });
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    registerOrcaSavedTeamsIpc(ipcMain, { profileDir, canImport: true, enableTools: isOrcaTeamModeEnabled(), getMainWindow: () => main.win, notify });
    expect(supportsDesktopOrcaSavedTeamsTools()).toBe(false);
    expect(getDesktopOrcaSavedTeamsService()).toBeUndefined();
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true });
  }
});
