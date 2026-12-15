import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

describe('database slimming IPC security wiring', () => {
  it('checks the trusted Renderer boundary before every maintenance action', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '..', 'bootstrap-electron.ts'),
      'utf8',
    );
    const channels = [
      'scan',
      'choose-backup-directory',
      'schedule',
      'last-result',
      'open-last-backup-directory',
    ];

    for (const channel of channels) {
      const start = source.indexOf(`ipcMain.handle('local-db:maintenance:${channel}'`);
      const next = source.indexOf('\n    ipcMain.handle(', start + 1);
      const block = source.slice(start, next === -1 ? start + 500 : next);
      const guard = block.indexOf('assertTrustedAppRendererEvent(event);');
      const sanitizer = block.indexOf('invokeLocalDbMaintenanceIpc(');
      const action = block.indexOf('localDbMaintenanceHandlers.');

      expect(start, channel).toBeGreaterThanOrEqual(0);
      expect(guard, channel).toBeGreaterThanOrEqual(0);
      expect(sanitizer, channel).toBeGreaterThan(guard);
      expect(action, channel).toBeGreaterThan(guard);
      expect(action, channel).toBeGreaterThan(sanitizer);
    }
  });

  it('keeps unexpected maintenance details in Main and requires native destructive consent', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '..', 'bootstrap-electron.ts'),
      'utf8',
    );
    const sanitizerStart = source.indexOf('const invokeLocalDbMaintenanceIpc');
    const firstHandler = source.indexOf("ipcMain.handle('local-db:maintenance:scan'", sanitizerStart);
    const sanitizer = source.slice(sanitizerStart, firstHandler);

    expect(sanitizerStart).toBeGreaterThanOrEqual(0);
    expect(sanitizer).toContain('if (isIpcError(error)) throw error;');
    expect(sanitizer).toContain("throwIpcError('INTERNAL', 'database maintenance request failed')");
    expect(source).toContain('confirmWithoutBackup: async () =>');
    expect(source).toContain('confirmActiveTaskCleanup: async ({ backupEnabled, shortRetention }) =>');
    expect(source).toContain('dbSlimmingIncludeActiveConfirmDescription');
    expect(source).toContain('await confirmInWindow(ownerWindow');
  });

  it('asks for native destructive consent before scheduling a 1-day or 3-day cleanup', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '..', 'bootstrap-electron.ts'),
      'utf8',
    );
    const start = source.indexOf('confirmShortRetentionCleanup: async ({ backupEnabled }) =>');
    const end = source.indexOf('confirmWithoutBackup: async () =>', start);
    const handler = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(handler).toContain('dbSlimmingShortRetentionConfirmDescription');
    expect(handler).toContain('dbSlimmingConfirmDescriptionWithoutBackup');
    expect(handler).toContain('await confirmInWindow(ownerWindow');
    expect(handler).toContain("confirmVariant: 'destructive'");
  });
});
