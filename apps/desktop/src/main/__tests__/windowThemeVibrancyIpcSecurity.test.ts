import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const bootstrapSource = readFileSync(resolve(__dirname, '..', 'bootstrap-electron.ts'), 'utf8');

function vibrancyHandlerSource(): string {
  const start = bootstrapSource.search(
    /ipcMain\.on\(\s*['"]theme:apply-vibrancy['"]/u,
  );
  const endMatch = /ipcMain\.on\(\s*['"]get-app-version['"]/u.exec(
    bootstrapSource.slice(start),
  );
  if (start < 0 || !endMatch) throw new Error('theme:apply-vibrancy handler not found');
  return bootstrapSource.slice(start, start + endMatch.index);
}

describe('window theme vibrancy IPC trust boundary', () => {
  it('validates the sender and payload before persistence or window mutations', () => {
    const start = bootstrapSource.search(
      /ipcMain\.on\(\s*['"]theme:apply-vibrancy['"]/u,
    );
    const endMatch = /ipcMain\.on\(\s*['"]get-app-version['"]/u.exec(
      bootstrapSource.slice(start),
    );
    const end = endMatch ? start + endMatch.index : -1;
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const handler = bootstrapSource.slice(start, end);
    const senderGuard = handler.indexOf(
      "guardTrustedAppRendererIpcOnEvent(event, 'theme:apply-vibrancy')",
    );
    const payloadParse = handler.indexOf('parseWindowThemeVibrancyPayload(rawPayload);');
    const modeGuard = handler.indexOf('payload.mode === undefined');
    const systemFollowGuard = handler.indexOf('payload.systemModeFollowsSystem === undefined');
    const snapshotWrite = handler.indexOf('writeWindowThemeSnapshot(');
    const resolvedThemeWrite = handler.indexOf('rememberResolvedAppTheme(payload.isDark);');
    const vibrancyMutation = handler.indexOf('applyWindowVibrancy(payload.familyId');

    expect(handler).toContain('(event, rawPayload: unknown)');
    expect(handler).not.toContain('assertTrustedAppRendererEvent(');
    expect(senderGuard).toBeGreaterThanOrEqual(0);
    expect(payloadParse).toBeGreaterThan(senderGuard);
    expect(modeGuard).toBeGreaterThan(payloadParse);
    expect(systemFollowGuard).toBeGreaterThan(payloadParse);
    expect(snapshotWrite).toBeGreaterThan(systemFollowGuard);
    expect(resolvedThemeWrite).toBeGreaterThan(systemFollowGuard);
    expect(vibrancyMutation).toBeGreaterThan(systemFollowGuard);
  });

  it.each(['win32', 'darwin'] as const)(
    'persists the selected theme snapshot on %s for a later attached window',
    platform => {
      const handlers = new Map<string, (event: unknown, payload: unknown) => void>();
      const writeWindowThemeSnapshot = vi.fn();
      const applyWindowVibrancy = vi.fn();
      runInNewContext(stripTypeScriptTypes(vibrancyHandlerSource()), {
        ipcMain: {
          on: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
            handlers.set(channel, handler);
          },
        },
        process: { platform },
        guardTrustedAppRendererIpcOnEvent: () => true,
        parseWindowThemeVibrancyPayload: (raw: unknown) => raw,
        BrowserWindow: { fromWebContents: () => null },
        writeWindowThemeSnapshot,
        rememberResolvedAppTheme: vi.fn(),
        applyDockIcon: vi.fn(),
        applyWindowVibrancy,
        setWindowWallpaperCovered: vi.fn(),
        setWindowDesktopBlur: vi.fn(),
      });
      handlers.get('theme:apply-vibrancy')?.({}, {
        familyId: 'cindy',
        isDark: true,
        mode: 'dark',
        systemModeFollowsSystem: true,
      });
      expect(writeWindowThemeSnapshot).toHaveBeenCalledExactlyOnceWith('dark', true, 'cindy', true);
      expect(applyWindowVibrancy).toHaveBeenCalledWith('cindy', true);
    },
  );
});
