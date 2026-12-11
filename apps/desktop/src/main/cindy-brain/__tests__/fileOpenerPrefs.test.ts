import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { isPluginFileOpenerEnabled, setPluginFileOpenerEnabled } from '../fileOpenerPrefs.js';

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
  const otherWriter = () => createOverrideSettingsFile<Record<string, boolean>>({
    filePath: () => path.join(scope.dir, 'plugin-file-openers.json'),
    defaults: {}, normalize: raw => raw as Record<string, boolean>,
    log: { info() {}, warn() {} }, label: 'other-file-openers', preserveUnreadableFile: true,
  });

  it('preserves another writer disable without a fresh getter before saving', async () => {
    const file = path.join(scope.dir, 'plugin-file-openers.json');
    fs.writeFileSync(file, JSON.stringify({ A: true, B: true }));
    expect(isPluginFileOpenerEnabled('A')).toBe(true);
    await otherWriter().writePatchAtomic({ B: false });
    await setPluginFileOpenerEnabled('A', false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ A: false, B: false });
    expect(isPluginFileOpenerEnabled('A')).toBe(false);
    await setPluginFileOpenerEnabled('A', true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ A: true, B: false });
  });

  it('merges concurrent writers and keeps defaults for absent plugins', async () => {
    expect(isPluginFileOpenerEnabled('absent')).toBe(true);
    await Promise.all([
      setPluginFileOpenerEnabled('A', false),
      otherWriter().writePatchAtomic({ B: false }),
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(scope.dir, 'plugin-file-openers.json'), 'utf8')))
      .toEqual({ A: false, B: false });
  });

  it('rejects a malformed file without overwriting existing bytes', async () => {
    const file = path.join(scope.dir, 'plugin-file-openers.json');
    fs.writeFileSync(file, '{invalid');
    await expect(setPluginFileOpenerEnabled('A', false)).rejects.toThrow('unreadable');
    expect(fs.readFileSync(file, 'utf8')).toBe('{invalid');
  });
});
