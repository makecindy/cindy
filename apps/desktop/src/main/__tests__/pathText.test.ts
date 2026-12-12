import { describe, expect, it } from 'vitest';
import {
  posixDrivePathToWin32,
  stripTrailingPathSeparators,
  stripWindowsDriveUriSlash,
} from '../../shared/pathText';

const CASES: ReadonlyArray<readonly [input: string, expected: string]> = [
  ['', ''],
  ['/', ''],
  ['\\', ''],
  ['//', ''],
  ['\\\\', ''],
  ['/mixed/\\', '/mixed'],
  ['C:\\Users\\me\\', 'C:\\Users\\me'],
  ['/Users/me/project', '/Users/me/project'],
  ['/Users/me/project/', '/Users/me/project'],
  ['/Users/me/project///', '/Users/me/project'],
  ['relative/dir\\/', 'relative/dir'],
  ['no-sep', 'no-sep'],
  ['trailing.dot.', 'trailing.dot.'],
  ['/a/b/c/\\/\\/', '/a/b/c'],
];

describe('stripTrailingPathSeparators', () => {
  it('matches the legacy trailing-separator strip on representative inputs', () => {
    for (const [input, expected] of CASES) {
      expect(stripTrailingPathSeparators(input)).toBe(expected);
    }
  });

  it('only strips the trailing run of separators', () => {
    expect(stripTrailingPathSeparators('/Users/me/project/')).toBe('/Users/me/project');
    expect(stripTrailingPathSeparators('/Users/me/project')).toBe('/Users/me/project');
    expect(stripTrailingPathSeparators('////')).toBe('');
    expect(stripTrailingPathSeparators('a\\b\\\\')).toBe('a\\b');
  });

  it('returns the same reference when there is nothing to strip', () => {
    const s = '/no/trailing/sep';
    expect(stripTrailingPathSeparators(s)).toBe(s);
  });
});

describe('stripWindowsDriveUriSlash', () => {
  const CASES: ReadonlyArray<readonly [input: string, expected: string]> = [
    ['/D:/Java', 'D:/Java'],
    ['/d:/x', 'd:/x'],
    ['/D:\\Java', 'D:\\Java'],
    ['/D:/', 'D:/'],
    ['/D:', 'D:/'],
    ['/Users/me', '/Users/me'],
    ['D:/Java', 'D:/Java'],
    ['//D:/x', '//D:/x'],
    ['file:///D:/x', 'file:///D:/x'],
    ['', ''],
  ];

  it.each(CASES)('%s → %s', (input, expected) => {
    expect(stripWindowsDriveUriSlash(input)).toBe(expected);
  });
});

describe('posixDrivePathToWin32', () => {
  const CASES: ReadonlyArray<readonly [input: string, expected: string]> = [
    ['/e/AIWork/x', 'E:\\AIWork\\x'],
    ['/D:/Java', 'D:\\Java'],
    ['/d:/x', 'D:\\x'],
    ['/D:\\Java', 'D:\\Java'],
    ['/d/', 'D:\\'],
    ['/D:', 'D:\\'],
    ['/Users/me', '/Users/me'],
    ['D:/Java', 'D:/Java'],
    ['', ''],
  ];

  it.each(CASES)('%s → %s', (input, expected) => {
    expect(posixDrivePathToWin32(input)).toBe(expected);
  });
});
