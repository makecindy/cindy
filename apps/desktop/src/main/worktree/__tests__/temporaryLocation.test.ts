import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { isInSystemTemporaryDirectory } from '../temporaryLocation';

// Unit: a repository cloned into a /tmp scratchpad lost every file to macOS tmp_cleaner and left a
// worktree recycle pause nobody could clear (2026-12). Worktree creation now warns about such
// locations; this pins which folders count on each platform, including paths that do not exist
// yet (resolved lexically, so /tmp still matches although it links to /private/tmp). A new file
// because the module is new and no existing worktree test covers path classification.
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
