import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

it('installs the shared navigation guard on the main window before its first load', () => {
  const source = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8');
  const guard = source.indexOf('guardAppWindowNavigation(mainWindow.webContents);');
  expect(guard).toBeGreaterThan(0);
  expect(source.indexOf('mainWindow.loadURL(devWindowUrl.href);')).toBeGreaterThan(guard);
  expect(source.indexOf('mainWindow.loadFile(')).toBeGreaterThan(guard);
  expect(source).not.toContain("mainWindow.webContents.on('will-navigate'");
});
