import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { expect, it, vi } from 'vitest';
import { installElectronTestDirectory } from '../../test/vitest/electron-stub';
import { getAppDataDir, getUserDataDir } from '../userDataPath';

it('keeps the configured profile when a test reloads Electron', async () => {
  const userData = getUserDataDir();
  expect(app.getPath('userData')).toBe(userData);
  expect(app.getPath('appData')).toBe(getAppDataDir());
  expect(process.env.CINDY_PR_STATE_DIR).toBe(path.join(userData, 'cindy-pr-state'));
  // reset-modules: re-import a fresh Electron stub to verify the file's profile survives a module reload.
  vi.resetModules();
  const reloaded = await import('electron');
  expect(reloaded.app.getPath('userData')).toBe(userData);
});

it('isolates session files and only removes the directory it allocated', async () => {
  const outer = app.getPath('userData');
  const dispose = installElectronTestDirectory();
  const inner = app.getPath('userData');
  try {
    expect(inner).not.toBe(outer);
    mkdirSync(inner, { recursive: true });
    writeFileSync(path.join(inner, 'app-session.json'), JSON.stringify({ activeMode: 'local' }));
    expect(existsSync(path.join(outer, 'app-session.json'))).toBe(false);
  } finally {
    await dispose();
  }
  expect(existsSync(path.dirname(inner))).toBe(false);
  expect(app.getPath('userData')).toBe(outer);
  expect(existsSync(path.dirname(outer))).toBe(true);
});
