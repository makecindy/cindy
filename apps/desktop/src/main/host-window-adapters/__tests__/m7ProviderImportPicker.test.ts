import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { expect, it } from 'vitest';
import { pickProviderImportFile } from '../m7ProviderImportPicker';

it('binds the selection to the requesting frame and discards cancelled or retired choices before reading the file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-picker-'));
  const frame = { detached: false };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const win = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const file = path.join(dir, 'provider.json');
  try {
    const check = () => expect(contents.isDestroyed()).toBe(false);
    const cancelled = await pickProviderImportFile('doc', win, check, { showOpenDialog: async () =>
      ({ canceled: true, filePaths: [file] }) });
    expect(cancelled).toBeNull();
    fs.writeFileSync(file, '{}');
    const result = await pickProviderImportFile('doc', win, check, { async showOpenDialog(original, options) {
      expect(options.properties).toEqual(['openFile']);
      expect(original).toBe(win);
      return { canceled: false, filePaths: [file] };
    } });
    expect(result?.file).toBe(fs.realpathSync.native(file));
    expect(result?.ino).toBe(String(fs.lstatSync(file, { bigint: true }).ino));
    await expect(pickProviderImportFile('doc', win, check, { async showOpenDialog() {
      contents.mainFrame = { detached: false };
      return { canceled: false, filePaths: [file] };
    } })).rejects.toThrow(/document changed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
