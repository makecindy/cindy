import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  home: '', generation: 1, pending: false,
  guard: vi.fn(),
  refresh: vi.fn(), send: vi.fn(), otherSend: vi.fn(),
  handlers: new Map<string, (event: unknown, file: unknown) => Promise<unknown>>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: never) => state.handlers.set(name, handler), on() {} },
  BrowserWindow: { getAllWindows: () => [
    { id: 1, webContents: { send: state.send } },
    { id: 2, webContents: { send: state.otherSend } },
  ] },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, default: { ...actual, homedir: () => state.home } };
});
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: state.guard, isTrustedCindyRendererWindow: () => true }));
vi.mock('../../appearance-settings-ipc', () => ({ refreshAppearanceTheme: state.refresh }));
vi.mock('../../app-settings/preferences', () => ({
  manageAppPreferences: async () => ({ value: { theme: 'system', themeFamily: 'cindy' } }),
}));
vi.mock('../../local-themes/omarchy', async (original) => ({
  ...await original<typeof import('../../local-themes/omarchy')>(),
  watchOmarchyTheme: () => null,
}));
vi.mock('../../mainConfirmation.js', () => ({ confirmInWindow: vi.fn() }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn() {}, info() {} }) }));
vi.mock('../../appSessionState', () => ({
  onAppSessionInvalidated: vi.fn(),
  activeOwnerScopeKey: () => `local:owner:${state.generation}`,
  isAppSessionBoundaryPending: () => state.pending,
}));

import { registerCindyFileIpc } from '../register';
import { peekPendingCindyInstall, queuePendingCindyInstall } from '../../cindy-brain/openFileInstall';
import { loadLocalThemesSync } from '../../local-themes/loader';
import { broadcastLocalThemes, registerLocalThemesIpc } from '../../local-themes/register';
import { importThemePackageFromTask } from '../../local-themes/agent';

let root: string;
const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: {}, isDestroyed: () => false, send: vi.fn() });
const event = { sender, get senderFrame() { return sender.mainFrame; } };
const invoke = (file: unknown) => state.handlers.get('cindy-files:open')!(event, file);
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-file-ipc-')));
  state.home = path.join(root, 'home');
  state.generation = 1;
  state.pending = false;
  state.guard.mockReset();
  state.refresh.mockReset(); state.send.mockReset(); state.otherSend.mockReset();
  registerCindyFileIpc();
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

async function file(contents: Record<string, unknown>) {
  const zip = new JSZip();
  for (const [name, value] of Object.entries(contents)) zip.file(name, JSON.stringify(value));
  const source = path.join(root, 'sample.cindy');
  fs.writeFileSync(source, await zip.generateAsync({ type: 'nodebuffer' }));
  return source;
}
const themePackage = {
  'cindy.json': { formatVersion: 1, type: 'theme', themes: ['light.json'] },
  'light.json': { id: 'mist', name: 'Mist', type: 'light', colors: { surface: '#ffffff' } },
};

describe('Cindy file IPC', () => {
  it.each(['list', 'broadcast'])('still returns installed theme metadata when selected appearance restore fails (%s)', async mode => {
    expect(await invoke(await file(themePackage))).toEqual({ type: 'theme', names: ['Mist'] });
    state.refresh.mockClear(); state.send.mockClear(); state.otherSend.mockClear();
    registerLocalThemesIpc();
    state.refresh.mockRejectedValueOnce(new Error('Selected theme font is damaged'));
    if (mode === 'list') {
      expect(await state.handlers.get('local-themes:list')!(event, undefined)).toMatchObject({
        success: true, themes: [expect.objectContaining({ id: 'mist-local' })],
      });
    } else {
      await broadcastLocalThemes();
      expect(state.send).toHaveBeenCalledWith('local-themes:changed', expect.objectContaining({
        success: true, themes: [expect.objectContaining({ id: 'mist-local' })],
      }));
    }
    expect(state.refresh).toHaveBeenCalledOnce();
  });

  it.each(['file', 'agent'])('publishes installed and updated palettes to all live windows (%s)', async mode => {
    const install = async (source: string) => mode === 'file' ? invoke(source)
      : importThemePackageFromTask({ filePath: source, workingDir: root }, {
        assertCurrent: async () => {}, assertCurrentSync() {},
        authorizePath: async () => ({ allowed: true }),
      });
    for (const surface of ['#ffffff', '#fefefe']) {
      const result = await install(await file({ ...themePackage,
        'light.json': { ...themePackage['light.json'], colors: { surface } },
      }));
      expect(result).toMatchObject(mode === 'file' ? { type: 'theme' } : { ok: true, status: 'installed' });
      for (const send of [state.send, state.otherSend]) {
        expect(send).toHaveBeenLastCalledWith('local-themes:changed', expect.objectContaining({
          success: true, themes: [expect.objectContaining({ id: 'mist-local', colors: expect.objectContaining({ surface }) })],
        }));
      }
    }
    expect(state.send).toHaveBeenCalledTimes(2);
    expect(state.otherSend).toHaveBeenCalledTimes(2);
  });

  it('checks the trusted sender before reading paths and validates runtime payloads', async () => {
    state.guard.mockImplementationOnce(() => { throw new Error('Untrusted sender'); });
    await expect(invoke('/tmp/a.cindy')).rejects.toThrow('Untrusted sender');
    expect(state.guard).toHaveBeenCalledWith(event);
    const systemDir = process.platform === 'win32' ? (process.env.SystemRoot ?? 'C:\\Windows') : '/etc';
    const blockedPackage = path.join(systemDir, 'blocked.cindy');
    for (const value of [null, {}, 'relative.cindy', '/tmp/not-a-package.txt', '/tmp/a\0.cindy', '/tmp/.cindy', blockedPackage]) {
      expect(await invoke(value)).toEqual({ type: 'invalid' });
    }
    expect(fs.existsSync(state.home)).toBe(false);
    expect(state.otherSend).not.toHaveBeenCalled();
  });

  it('installs a theme through the production file boundary', async () => {
    expect(await invoke(await file(themePackage))).toEqual({ type: 'theme', names: ['Mist'] });
    const packages = path.join(state.home, '.cindy', 'themes', '.packages');
    expect(fs.readdirSync(packages).filter(name => /^[a-f0-9]{64}$/.test(name))).toHaveLength(1);
    expect(loadLocalThemesSync().themes.map(theme => theme.id)).toEqual(['mist-local']);
  });

  it('only imports a pending theme once the intended main window and account can claim it', async () => {
    const source = await file(themePackage);
    const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
    const targetWindow = { isDestroyed: () => false, webContents: sender };
    queuePendingCindyInstall(source, targetWindow as never, owner, () => state.pending ? null : owner);
    const request = { pendingInstallId: peekPendingCindyInstall(event.sender.id)!.id };
    const open = state.handlers.get('cindy-files:open')!;
    state.guard.mockImplementationOnce(() => { throw new Error('Untrusted sender'); });
    await expect(invoke(request)).rejects.toThrow('Untrusted sender');
    expect(await open({ sender: { id: 2 } }, request)).toEqual({ type: 'cancelled' });
    state.pending = true;
    expect(await invoke(request)).toEqual({ type: 'cancelled' });
    expect(fs.existsSync(state.home)).toBe(false);
    state.pending = false;
    expect(await invoke(request)).toEqual({ type: 'theme', names: ['Mist'] });
    expect(await invoke(request)).toEqual({ type: 'cancelled' });
  });

  it.each(['navigation', 'replacement'])('retires the selected package after %s', async change => {
    const source = await file(themePackage);
    const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
    expect(queuePendingCindyInstall(source, { webContents: sender, isDestroyed: () => false } as never, owner, () => owner)).toBe(true);
    const id = peekPendingCindyInstall(sender.id)!.id;
    if (change === 'navigation') {
      sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      sender.mainFrame = {};
      sender.emit('did-navigate');
    } else {
      fs.renameSync(source, source + '.old');
      fs.copyFileSync(source + '.old', source);
    }
    expect(await invoke({ pendingInstallId: id })).toEqual({ type: 'cancelled' });
    expect(fs.existsSync(state.home)).toBe(false);
    expect(state.send).not.toHaveBeenCalled();
  });

  it('keeps the claimed plugin digest when the same path is reused before installation', async () => {
    const source = await file({ 'ghost.json': { id: 'first' } });
    const packageSha256 = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
    const targetWindow = { isDestroyed: () => false, webContents: sender };
    queuePendingCindyInstall(source, targetWindow as never, owner, () => owner);
    const request = { pendingInstallId: peekPendingCindyInstall(sender.id)!.id };
    const result = await invoke(request);
    await file({ 'ghost.json': { id: 'second' } });
    expect(result).toEqual({ type: 'plugin', selection: { filePath: source, packageSha256 } });
    expect(await invoke(request)).toEqual({ type: 'cancelled' });
  });

  it('delegates plugins and distinguishes unsupported from corrupted files without writes', async () => {
    const source = await file({ 'ghost.json': { id: 'legacy' } });
    const packageSha256 = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    expect(await invoke(source)).toEqual({ type: 'plugin', selection: { filePath: source, packageSha256 } });
    expect(await invoke(await file({ 'cindy.json': { formatVersion: 1, type: 'future' } }))).toEqual({ type: 'unsupported' });
    expect(await invoke(await file({ 'cindy.json': null }))).toEqual({ type: 'invalid' });
    expect(fs.existsSync(state.home)).toBe(false);
    expect(state.otherSend).not.toHaveBeenCalled();
  });

  it('removes an installed theme through IPC after checking the sender and broadcasts the updated list', async () => {
    expect(await invoke(await file(themePackage))).toEqual({ type: 'theme', names: ['Mist'] });
    registerLocalThemesIpc();
    state.guard.mockClear(); state.refresh.mockClear(); state.send.mockClear(); state.otherSend.mockClear();
    expect(await state.handlers.get('local-themes:remove')!(event, 'mist-local')).toEqual({
      success: true, id: 'mist-local', packageRemoved: true,
    });
    expect(state.guard).toHaveBeenCalledWith(event);
    expect(state.refresh).toHaveBeenCalledOnce();
    for (const send of [state.send, state.otherSend]) {
      expect(send).toHaveBeenLastCalledWith('local-themes:changed', expect.objectContaining({
        success: true, themes: [],
      }));
    }
    expect(loadLocalThemesSync().themes).toEqual([]);
    expect(fs.readdirSync(path.join(state.home, '.cindy', 'themes', '.packages'))
      .filter(name => /^[a-f0-9]{64}$/.test(name))).toEqual([]);
  });

  it('rejects local theme removal from an untrusted sender without touching installed files', async () => {
    expect(await invoke(await file(themePackage))).toEqual({ type: 'theme', names: ['Mist'] });
    registerLocalThemesIpc();
    state.guard.mockClear(); state.refresh.mockClear(); state.send.mockClear(); state.otherSend.mockClear();
    state.guard.mockImplementationOnce(() => { throw new Error('Untrusted sender'); });
    await expect(state.handlers.get('local-themes:remove')!(event, 'mist-local')).rejects.toThrow('Untrusted sender');
    expect(state.guard).toHaveBeenCalledWith(event);
    expect(loadLocalThemesSync().themes.map(theme => theme.id)).toEqual(['mist-local']);
    expect(state.refresh).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('drops a pending import when its application session changes', async () => {
    const source = await file(themePackage);
    const { promise, resolve } = Promise.withResolvers<string>();
    vi.spyOn(fsPromises, 'realpath').mockReturnValueOnce(promise);
    const pending = invoke(source);
    state.generation++;
    resolve(source);
    expect(await pending).toEqual({ type: 'failed' });
    expect(fs.existsSync(state.home)).toBe(false);
    expect(state.otherSend).not.toHaveBeenCalled();
    state.pending = true;
    expect(await invoke(source)).toEqual({ type: 'failed' });
  });
});
