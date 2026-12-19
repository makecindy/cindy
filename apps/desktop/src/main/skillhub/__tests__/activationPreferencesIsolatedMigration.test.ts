import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-isolated-prefs-'));
const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-shared-prefs-'));
configureAppDataDir(appDataDir);
configureUserDataDir(userDataDir, { isolated: true });
vi.mock('electron', () => ({ app: { getPath: () => userDataDir } }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

const legacyKey = path.join(appDataDir, 'Cindy', 'shared-system-skills', 'learn');
const privateKey = path.join(userDataDir, 'system-skills', 'learn');

afterAll(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  fs.rmSync(appDataDir, { recursive: true, force: true });
});

describe('isolated built-in activation migration', () => {
  it('carries a disabled built-in from the shared root to the private root and can re-enable it', async () => {
    fs.mkdirSync(path.join(userDataDir, 'skillhub'), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, 'skillhub', 'activation-preferences.json'),
      JSON.stringify({ disabledPaths: [legacyKey] }),
    );
    const prefs = await import('../activationPreferences');
    expect(prefs.readDisabledSkillPathsForListing()).toEqual([prefs.skillActivationKey(privateKey)]);
    await prefs.setCindySkillEnabled(privateKey, true);
    expect(prefs.readDisabledSkillPathsForListing()).toEqual([]);
  });
});
