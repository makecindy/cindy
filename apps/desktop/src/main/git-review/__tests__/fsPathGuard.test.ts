import { describe, expect, it } from 'vitest';

import { isPathInside, repoRelativeFsPath } from '../fsPathGuard';

describe('git-review filesystem path guards', () => {
  it('keeps remote POSIX paths stable on a Windows controller', () => {
    expect(repoRelativeFsPath('/srv/repo', 'docs/readme.md')).toBe('/srv/repo/docs/readme.md');
    expect(isPathInside('/srv/repo', '/srv/repo/docs/readme.md')).toBe(true);
    expect(isPathInside('/srv/repo', '/srv/secret.txt')).toBe(false);
  });

  it('allows in-repository filenames and folders starting with two dots while rejecting parent traversal', () => {
    expect(isPathInside('/srv/repo', '/srv/repo/..notes.txt')).toBe(true);
    expect(isPathInside('/srv/repo', '/srv/repo/..dir/file.txt')).toBe(true);
    expect(isPathInside('/srv/repo', '/srv/repo/..')).toBe(false);
    expect(isPathInside('/srv/repo', '/srv/repo/../secret.txt')).toBe(false);
    expect(isPathInside('/srv/repo', '/srv/repo-sibling/file.txt')).toBe(false);
  });
});
