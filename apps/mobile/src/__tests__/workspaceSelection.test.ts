import { expect, it } from 'vitest';
import { workspacePathMatchesQuery, workspacePathsEqual } from '@/session/workspaceSelection';

// Remote host path strings; independent of the test runner's filesystem.
it.each([
  ['D:\\projects\\cindy', 'd:/PROJECTS/cindy/'],
  ['D:\\', 'd:/'],
  ['\\\\Server\\Share\\cindy', '//server/share/CINDY/'],
  ['/repo/app/', '/repo/app'],
  ['/', '/'],
  ['D:\\repo\\.cindy-worktrees\\branch', 'd:/REPO/.cindy-worktrees/BRANCH/'],
  ['/repo/.worktrees/branch/', '/repo/.worktrees/branch'],
])('matches equivalent directory spellings: %s and %s', (left, right) => {
  expect(workspacePathsEqual(left, right)).toBe(true);
  expect(workspacePathsEqual(right, left)).toBe(true);
});

it.each([
  ['/repo', '/repo/.cindy-worktrees/branch'],
  ['D:/repo', 'd:\\repo\\.cindy-worktrees\\branch'],
  ['/repo', '/repo/.xdt-worktrees/branch'],
  ['/repo', '/repo/.worktrees/branch'],
  ['/repo', '/repo/.claude/worktrees/branch'],
  ['/repo/.cindy-worktrees/one', '/repo/.cindy-worktrees/two'],
  ['/repo/App', '/repo/app'],
  ['/repo/weird\\name', '/repo/weird/name'],
  ['/repo/weird\\', '/repo/weird'],
  ['D:/', 'D:'],
  ['/', ''],
])('keeps different target directories distinct: %s and %s', (left, right) => {
  expect(workspacePathsEqual(left, right)).toBe(false);
  expect(workspacePathsEqual(right, left)).toBe(false);
});

it.each([
  ['D:\\work\\client', 'D:/work/client'],
  ['D:\\work\\client', 'D:\\work\\client'],
  ['D:\\work\\client', 'work/client'],
  ['D:\\work\\client', 'work\\client'],
  ['D:\\work\\client', 'WORK/CLIENT'],
  ['\\\\Server\\Share\\cindy', '//server/share/cindy'],
  ['/repo/app', '/repo/app'],
  ['/repo/app', 'repo/app'],
])('finds a Windows host path by either separator: %s contains %s', (workingDir, query) => {
  expect(workspacePathMatchesQuery(workingDir, query)).toBe(true);
});

it.each([
  ['/repo/weird\\name', 'weird/name'],
  ['/repo/app', 'other'],
  ['D:\\work\\client', 'D:\\work\\other'],
  ['', 'anything'],
])('does not match a different path: %s contains %s', (workingDir, query) => {
  expect(workspacePathMatchesQuery(workingDir, query)).toBe(false);
});

it('matches paths with invariant casing when the default locale folds I differently', () => {
  // 土耳其语/阿塞拜疆语把大写 I 折叠成点下加 ı:若这里用 toLocaleLowerCase(),
  // `D:\Istanbul` 会变成 `d:/ıstanbul`,而用户输入的 `d:/istanbul` 仍是带点 i,
  // 永远匹配不上。路径身份与语言环境无关,所以必须用 toLowerCase()。
  const original = String.prototype.toLocaleLowerCase;
  String.prototype.toLocaleLowerCase = function (
    this: string,
    locales?: string | string[],
  ) {
    return original.call(this, locales ?? 'tr');
  };
  try {
    expect(workspacePathMatchesQuery('D:\\Istanbul', 'd:/istanbul')).toBe(true);
    expect(workspacePathMatchesQuery('/home/Istanbul', 'istanbul')).toBe(true);
  } finally {
    String.prototype.toLocaleLowerCase = original;
  }
});
