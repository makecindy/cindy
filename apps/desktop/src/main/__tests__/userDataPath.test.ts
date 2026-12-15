import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDevCliFlags } from '../devCliFlags';
import { configureUserDataDir, getUserDataDir, isIsolatedUserDataDir } from '../userDataPath';
import { canonicalBuiltInSkillActivationPath, resolveBuiltInSkillsRoot } from '../maker-host/built-in-skill-activation';

const roots: string[] = [];
afterEach(() => {
  configureUserDataDir(path.join(os.tmpdir(), 'cindy-user-data-path-unconfigured'));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('runtime Skill storage paths', () => {
  it.each([
    { mode: 'plain CLI', argv: ['--isolated'], envIsolated: undefined, custom: false, packaged: false, isolated: true },
    { mode: 'named CLI', argv: ['--isolated=review'], envIsolated: undefined, custom: false, packaged: false, isolated: true },
    { mode: 'environment', argv: [], envIsolated: '1', custom: false, packaged: false, isolated: true },
    { mode: 'custom isolated directory', argv: ['--isolated=review'], envIsolated: undefined, custom: true, packaged: false, isolated: true },
    { mode: 'formal source profile', argv: [], envIsolated: undefined, custom: false, packaged: false, isolated: false },
    { mode: 'packaged ignores isolation flags', argv: ['--isolated'], envIsolated: '1', custom: false, packaged: true, isolated: false },
  ])('routes $mode through the resolved startup identity', ({ argv, envIsolated, custom, packaged, isolated }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-runtime-skill-storage-'));
    roots.push(root);
    const appDataDir = path.join(root, 'app-data');
    const defaultUserDataDir = path.join(appDataDir, 'Cindy');
    const flags = resolveDevCliFlags({
      argv, isPackaged: packaged, envIsolated, envUserDataDir: custom ? path.join(root, 'custom') : undefined,
      defaultUserDataDir, appDataDir, envIsolationName: undefined, envUserDataDirEpoch: undefined,
      envDeviceIdOverride: undefined, envSchedulerPassive: undefined, envEndpointsCdn: undefined,
    });
    const userDataDir = flags.userDataDirOverride ?? defaultUserDataDir;
    configureUserDataDir(userDataDir, { isolated: flags.isolated });
    expect(getUserDataDir()).toBe(userDataDir);
    expect(isIsolatedUserDataDir(userDataDir)).toBe(isolated);
    const expected = isolated ? path.join(userDataDir, 'system-skills') : path.join(appDataDir, 'Cindy', 'shared-system-skills');
    expect(resolveBuiltInSkillsRoot(userDataDir, appDataDir)).toBe(expected);
    expect(canonicalBuiltInSkillActivationPath(path.join(expected, '.active', 'learn'), userDataDir, appDataDir))
      .toBe(path.join(expected, 'learn'));
    const sibling = path.join(appDataDir, 'CindyGlobal');
    expect(resolveBuiltInSkillsRoot(sibling, appDataDir)).toBe(path.join(appDataDir, 'Cindy', 'shared-system-skills'));
    if (isolated) {
      const foreign = path.join(appDataDir, 'Cindy', 'shared-system-skills', '.active', 'learn');
      expect(canonicalBuiltInSkillActivationPath(foreign, userDataDir, appDataDir)).toBe(foreign);
    }
    configureUserDataDir(userDataDir);
    expect(resolveBuiltInSkillsRoot(userDataDir, appDataDir)).toBe(path.join(appDataDir, 'Cindy', 'shared-system-skills'));
  });
});
