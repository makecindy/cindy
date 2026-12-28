import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ directory: '' }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => fixture.directory,
  ownerScopedUserDataPath: (name: string) => join(fixture.directory, name),
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
import { readViewerPreferences, writeViewerPreferences } from '../preferences';

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'cindy-idle-preferences-'));
});
afterEach(() => {
  rmSync(fixture.directory, { recursive: true, force: true });
});

it('loads legacy toggles, persists a per-computer duration, and removes the default override', async () => {
  const file = join(fixture.directory, 'remote-desktop-viewer.json');
  const key = createHash('sha256').update('computer').digest('hex');
  writeFileSync(file, JSON.stringify({ [key]: { lockOnExit: true, audio: false } }));
  expect(readViewerPreferences('computer')).toMatchObject({
    idleTimeoutMinutes: 5,
    lockOnExit: true,
    audio: false,
  });
  await writeViewerPreferences('computer', { idleTimeoutMinutes: 1 });
  expect(readViewerPreferences('computer').idleTimeoutMinutes).toBe(1);
  expect(readViewerPreferences('other').idleTimeoutMinutes).toBe(5);
  expect(JSON.parse(readFileSync(file, 'utf8'))[key].idleTimeoutMinutes).toBe(1);
  await writeViewerPreferences('computer', { idleTimeoutMinutes: 5 });
  expect(JSON.parse(readFileSync(file, 'utf8'))[key]).not.toHaveProperty('idleTimeoutMinutes');
  expect(readViewerPreferences('computer')).toMatchObject({
    idleTimeoutMinutes: 5,
    lockOnExit: true,
    audio: false,
  });
});
it('preserves never and rejects invalid durations before writing', async () => {
  await writeViewerPreferences('computer', { idleTimeoutMinutes: 0 });
  await expect(writeViewerPreferences('computer', { idleTimeoutMinutes: -1 })).rejects.toThrow(
    'INVALID_REQUEST',
  );
  expect(readViewerPreferences('computer').idleTimeoutMinutes).toBe(0);
});
it.each([false, true])(
  'defaults privacy screen on and lock on exit off, and persists explicit toggle choices, including %s',
  async (enabled) => {
    const file = join(fixture.directory, 'remote-desktop-viewer.json');
    expect(readViewerPreferences('computer')).toMatchObject({
      privacyScreen: true,
      lockOnExit: false,
    });
    await writeViewerPreferences('computer', { audio: false });
    expect(Object.values(JSON.parse(readFileSync(file, 'utf8')))).toEqual([{ audio: false }]);
    await writeViewerPreferences('computer', { privacyScreen: enabled, lockOnExit: enabled });
    await writeViewerPreferences('computer', { audio: true });
    expect(Object.values(JSON.parse(readFileSync(file, 'utf8')))).toEqual([
      { audio: true, privacyScreen: enabled, lockOnExit: enabled },
    ]);
    expect(readViewerPreferences('computer')).toMatchObject({
      privacyScreen: enabled,
      lockOnExit: enabled,
    });
    expect(readViewerPreferences('other')).toMatchObject({ privacyScreen: true, lockOnExit: false });
  },
);

it('persists per-device connectionRoute, clears default auto, and ignores invalid values', async () => {
  const file = join(fixture.directory, 'remote-desktop-viewer.json');
  expect(readViewerPreferences('computer').connectionRoute).toBe('auto');
  await writeViewerPreferences('computer', { connectionRoute: 'relay' });
  expect(readViewerPreferences('computer').connectionRoute).toBe('relay');
  expect(readViewerPreferences('other').connectionRoute).toBe('auto');
  expect(Object.values(JSON.parse(readFileSync(file, 'utf8')))).toEqual([
    { connectionRoute: 'relay' },
  ]);
  await writeViewerPreferences('computer', { connectionRoute: 'direct' });
  expect(readViewerPreferences('computer').connectionRoute).toBe('direct');
  await writeViewerPreferences('computer', { connectionRoute: 'auto' });
  expect(readViewerPreferences('computer').connectionRoute).toBe('auto');
  expect(Object.values(JSON.parse(readFileSync(file, 'utf8')))).toEqual([{}]);
  const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
  const key = Object.keys(stored)[0]!;
  stored[key] = { connectionRoute: 'bogus' };
  writeFileSync(file, JSON.stringify(stored));
  expect(readViewerPreferences('computer').connectionRoute).toBe('auto');
  await expect(
    writeViewerPreferences('computer', { connectionRoute: 'bogus' as 'auto' }),
  ).rejects.toThrow('INVALID_REQUEST');
});

it('defaults smartKeyMapping and captureSystemShortcuts on, persists per device, and rejects non-booleans', async () => {
  expect(readViewerPreferences('computer')).toMatchObject({
    smartKeyMapping: true,
    captureSystemShortcuts: true,
  });
  await writeViewerPreferences('computer', {
    smartKeyMapping: false,
    captureSystemShortcuts: false,
  });
  expect(readViewerPreferences('computer')).toMatchObject({
    smartKeyMapping: false,
    captureSystemShortcuts: false,
  });
  expect(readViewerPreferences('other')).toMatchObject({
    smartKeyMapping: true,
    captureSystemShortcuts: true,
  });
  await expect(
    writeViewerPreferences('computer', { smartKeyMapping: 'yes' as unknown as boolean }),
  ).rejects.toThrow('INVALID_REQUEST');
  await expect(
    writeViewerPreferences('computer', { captureSystemShortcuts: 1 as unknown as boolean }),
  ).rejects.toThrow('INVALID_REQUEST');
});

it('defaults localIme off, persists per-device override, and removes it when reset to false', async () => {
  const file = join(fixture.directory, 'remote-desktop-viewer.json');
  expect(readViewerPreferences('computer').localIme).toBe(false);
  await writeViewerPreferences('computer', { localIme: true });
  expect(readViewerPreferences('computer').localIme).toBe(true);
  expect(readViewerPreferences('other').localIme).toBe(false);
  expect(Object.values(JSON.parse(readFileSync(file, 'utf8')))).toEqual([{ localIme: true }]);
  await writeViewerPreferences('computer', { localIme: false });
  expect(readViewerPreferences('computer').localIme).toBe(false);
  expect(Object.values(JSON.parse(readFileSync(file, 'utf8')))).toEqual([{}]);
});
