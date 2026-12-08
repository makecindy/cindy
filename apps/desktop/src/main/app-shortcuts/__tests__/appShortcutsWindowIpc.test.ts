import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { app, ipcMain } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { AppShortcutStore } from '../AppShortcutStore';
import { registerAppShortcutIpc } from '../index';
import type { AppShortcutCombo } from '../../../shared/appShortcuts';

const combo = (code: string, alt = false): AppShortcutCombo => ({ code, meta: true, ctrl: false, alt, shift: false });
const desktopCombo = combo('KeyJ');
const hostCombo = combo('KeyK', true);

let dataDir = '';
const file = () => path.join(dataDir, 'app-shortcuts.v1.json');
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const saved = () => JSON.parse(fs.readFileSync(file(), 'utf8')).overrides;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-shortcuts-window-'));
  vi.spyOn(app, 'getPath').mockImplementation(() => dataDir);
  if (!handlers.size) {
    vi.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, handler as (...args: unknown[]) => unknown);
    });
    registerAppShortcutIpc();
  }
});

afterEach(async () => {
  await handlers.get('app-shortcuts:reset-all')!({});
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('Desktop window shortcut saves on a file other writers share', () => {
  it('writes an empty versioned map when the window clears the last legacy override', async () => {
    for (const channel of ['app-shortcuts:clear-override', 'app-shortcuts:reset-all']) {
      fs.writeFileSync(file(), JSON.stringify({ 'toggle-sidebar': null }));
      expect(await handlers.get(channel)!({}, 'toggle-sidebar')).toEqual({ overrides: {} });
      expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ version: 1, overrides: {} });
      expect(new AppShortcutStore({ getFilePath: file, platform: process.platform }).getOverrides()).toEqual({});
    }
  });

  it('rereads the file instead of writing back a cached copy over a locked write', async () => {
    await handlers.get('app-shortcuts:clear-override')!({}, 'toggle-sidebar');
    const lockedWriter = new AppShortcutStore({ getFilePath: file, platform: process.platform });
    expect(await lockedWriter.portableSettings().applyPatch(() => ({ 'rename-task': hostCombo }))).toBe(true);

    await handlers.get('app-shortcuts:set-override')!({}, 'toggle-sidebar', desktopCombo);
    expect(saved()['rename-task'], 'the window wrote back its cached copy over the locked write').toEqual(hostCombo);
    expect(saved()['toggle-sidebar']).toEqual(desktopCombo);
  });

  it('waits for a writer that already holds the lock, then applies on top of its result', async () => {
    await handlers.get('app-shortcuts:clear-override')!({}, 'toggle-sidebar');
    const lockedWriter = new AppShortcutStore({ getFilePath: file, platform: process.platform });
    let windowSave: unknown;
    await lockedWriter.portableSettings().applyPatch(() => {
      windowSave = handlers.get('app-shortcuts:set-override')!({}, 'toggle-sidebar', desktopCombo);
      return { 'rename-task': hostCombo };
    });
    await windowSave;
    expect(saved()).toEqual({ 'rename-task': hostCombo, 'toggle-sidebar': desktopCombo });
  });
});
