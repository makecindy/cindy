import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { isPluginFileOpenerEnabled, setPluginFileOpenerEnabled, snapshotFileOpeners } from '../fileOpenerPrefs.js';

const scope = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => path.join(scope.dir, name),
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info() {}, warn() {} }) },
}));

beforeEach(() => {
  scope.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-file-openers-'));
});

afterEach(() => {
  fs.rmSync(scope.dir, { recursive: true, force: true });
});

describe('plugin file opener preferences', () => {
  const file = () => path.join(scope.dir, 'plugin-file-openers-v2.json');
  const old = () => path.join(scope.dir, 'plugin-file-openers.json');
  const current = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
  const writable = () => {};
  const init = () => snapshotFileOpeners(() => ['A', 'B', 'C'], writable);
  const state = (id: string) => [isPluginFileOpenerEnabled(id), isPluginFileOpenerEnabled(id, 'automatic')];
  const otherWriter = () => createOverrideSettingsFile<Record<string, boolean>>({
    filePath: file, defaults: {}, normalize: raw => raw as Record<string, boolean>,
    log: { info() {}, warn() {} }, label: 'other-file-openers', preserveUnreadableFile: true,
  });

  it('snapshots approved instances only, once, and leaves legacy bytes intact', async () => {
    const bytes = JSON.stringify({ A: true, B: false, D: false });
    fs.writeFileSync(old(), bytes);
    expect(state('B')).toEqual([false, false]);
    await init();
    await snapshotFileOpeners(() => ['D'], writable);
    expect(state('A')).toEqual([true, true]);
    expect(state('B')).toEqual([false, false]);
    expect(state('C')).toEqual([true, true]);
    expect(state('D')).toEqual([true, false]);
    expect(fs.readFileSync(old(), 'utf8')).toBe(bytes);
  });

  it('preserves another writer disable without a fresh getter before saving', async () => {
    await init();
    expect(state('A')).toEqual([true, true]);
    await otherWriter().writePatchAtomic({ 'manual:B': false });
    for (const enabled of [false, true]) {
      await setPluginFileOpenerEnabled('A', enabled, writable, 'manual');
      expect(current()).toMatchObject({ 'manual:A': enabled, 'manual:B': false });
      expect(state('A')).toEqual([enabled, true]);
    }
  });

  it('merges concurrent writers and keeps defaults for absent plugins', async () => {
    await Promise.all([init(), init()]);
    expect(state('absent')).toEqual([true, false]);
    await Promise.all([
      setPluginFileOpenerEnabled('A', false, writable, 'manual'),
      setPluginFileOpenerEnabled('A', false, writable, 'automatic'),
      otherWriter().writePatchAtomic({ 'manual:B': false }),
    ]);
    expect(current()).toMatchObject({ 'manual:A': false, 'automatic:A': false, 'manual:B': false });
  });

  it.each([old, file])('rejects malformed settings without overwriting existing bytes', async target => {
    fs.writeFileSync(target(), '{invalid');
    await expect(init()).rejects.toThrow(/unavailable|unreadable/);
    await expect(setPluginFileOpenerEnabled('A', false, writable, 'manual')).rejects.toThrow();
    expect(fs.readFileSync(target(), 'utf8')).toBe('{invalid');
    expect(state('A')).toEqual([false, false]);
  });

  it('does not publish an incomplete census', async () => {
    await expect(snapshotFileOpeners(() => { throw new Error('incomplete'); }, writable)).rejects.toThrow('incomplete');
    expect(fs.existsSync(file())).toBe(false);
  });
});
