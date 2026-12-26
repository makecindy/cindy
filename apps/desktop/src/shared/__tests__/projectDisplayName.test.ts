import { describe, expect, it } from 'vitest';

import { extractDisplayName, extractDisplayNames } from '../projectDisplayName';

describe('extractDisplayNames', () => {
  it('uses the shortest noncolliding suffix and preserves the input order', () => {
    expect(extractDisplayNames([
      '/team/project/app',
      '/other/project/app',
      '/app',
      '/third/misc',
      '/app',
    ])).toEqual(['team/project/app', 'other/project/app', 'app', 'misc', 'app']);
  });

  it('matches the single-path fallback for root, spelling variants and case', () => {
    const paths = [
      '', '/', '//',
      '/work//app/', 'work/app', '/work/app', '/work/App',
      '/team/客户/项目', '/other/客户/项目',
      'C:/Users/Work/App', '//server/Share/App',
      '/already/deep/and/unrelated/folder',
    ];
    expect(extractDisplayNames(paths)).toEqual(
      paths.map((path) => extractDisplayName(path, paths).name),
    );
  });
});
