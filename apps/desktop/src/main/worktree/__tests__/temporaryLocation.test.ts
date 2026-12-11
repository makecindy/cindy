import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { isInSystemTemporaryDirectory } from '../temporaryLocation';

describe('isInSystemTemporaryDirectory', () => {
  it.each([
    ['darwin', '/private/tmp/claude-501/project/scratchpad/engine', {}, true],
    ['darwin', '/tmp/clone/repo', {}, true],
    ['darwin', '/private/var/folders/m8/abc/T/repo', {}, true],
    ['darwin', '/tmpfiles/repo', {}, false],
    ['darwin', '/Users/someone/Code/repo', {}, false],
    ['linux', '/var/tmp/repo', {}, true],
    ['linux', '/home/someone/tmp/repo', {}, false],
    ['win32', 'C:\\WINDOWS\\Temp\\repo', { SystemRoot: 'C:\\Windows' }, true],
    ['win32', 'C:\\Users\\someone\\Code\\repo', { SystemRoot: 'C:\\Windows' }, false],
  ] as const)('%s %s → %s', async (platform, target, env, expected) => {
    expect(await isInSystemTemporaryDirectory(target, platform, env)).toBe(expected);
  });

  it('recognises an existing folder under the host temporary folder through its real path', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-temp-location-'));
    try {
      expect(await isInSystemTemporaryDirectory(directory)).toBe(true);
      expect(await isInSystemTemporaryDirectory(await fs.realpath(directory))).toBe(true);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
