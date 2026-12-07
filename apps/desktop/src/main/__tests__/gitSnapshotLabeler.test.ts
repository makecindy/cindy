import { describe, expect, it } from 'vitest';

import { deterministicLabel } from '../git-snapshot/gitSnapshotLabeler';

describe('gitSnapshotLabeler', () => {
  it('counts full paths and shows up to two names, distinguishing matching basenames', () => {
    expect(deterministicLabel(['src/a.ts', 'src/b.ts', 'src/c.ts']))
      .toBe('改动 3 个文件: a.ts, b.ts');
    expect(deterministicLabel(['a/readme.txt', 'b/readme.txt', 'a/readme.txt']))
      .toBe('改动 2 个文件: a/readme.txt, b/readme.txt');
  });

  it('preserves Unicode, spaces, pipes, backslashes and long basenames', () => {
    const file = `${'长'.repeat(60)} 文档|副本\\练习.txt`;
    expect(deterministicLabel([`目录/${file}`])).toBe(`改动 ${file}`);
  });

  it('escapes control characters rather than writing extra commit or log records', () => {
    expect(deterministicLabel(['nested/line\nbreak\x1f.txt']))
      .toBe('改动 line\\u000abreak\\u001f.txt');
  });

  it('uses a generic label without paths', () => {
    expect(deterministicLabel([])).toBe('保存改动');
  });
});
