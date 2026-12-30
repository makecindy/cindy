import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isSameOrInside, isStrictlyInside } from '../git-snapshot/pathContainment';

describe('isSameOrInside', () => {
  it.each([
    ['D:\\', 'D:\\'],
    ['D:\\', 'D:\\file.txt'],
    ['D:\\', 'D:\\dir\\nested.txt'],
    ['D:\\', 'D:\\..foo'],
    ['D:\\a', 'D:\\a'],
    ['D:\\a', 'D:\\a\\b'],
    ['d:\\a', 'D:\\a\\b'],
    ['D:\\a\\', 'D:\\a\\b'],
    ['\\\\server\\share', '\\\\server\\share\\dir'],
    ['\\\\server\\share\\', '\\\\server\\share\\dir'],
    ['\\\\server\\share', '\\\\server\\share'],
    ['\\\\server\\share\\', '\\\\server\\share'],
  ])('accepts win32 %s containing %s', (parent, child) => {
    expect(isSameOrInside(parent, child, path.win32)).toBe(true);
  });

  it.each([
    ['D:\\a\\b', 'D:\\a'],
    ['D:\\a\\b', 'D:\\other'],
    ['D:\\a', 'D:\\ab'],
    ['D:\\', 'E:\\dir'],
    ['D:\\a', 'E:\\a'],
    ['D:\\', '\\\\server\\share\\file'],
    ['\\\\server\\share1', '\\\\server\\share2\\file'],
    ['R:\\Repo', 'R:\\repo\\sub'],
    ['R:\\Repo', 'R:\\repo'],
    ['R:\\repo', 'R:\\Repo\\sub'],
  ])('rejects win32 %s containing %s', (parent, child) => {
    expect(isSameOrInside(parent, child, path.win32)).toBe(false);
  });

  it.each([
    ['/', '/'],
    ['/', '/file.txt'],
    ['/', '/dir/nested.txt'],
    ['/', '/..foo'],
    ['/a', '/a/b'],
  ])('accepts posix %s containing %s', (parent, child) => {
    expect(isSameOrInside(parent, child, path.posix)).toBe(true);
  });

  it.each([
    ['/a/b', '/a'],
    ['/a/b', '/other'],
    ['/a', '/ab'],
  ])('rejects posix %s containing %s', (parent, child) => {
    expect(isSameOrInside(parent, child, path.posix)).toBe(false);
  });

  it.each([
    ['C:\\', 'C:\\file.txt'],
    ['D:\\', 'D:\\dir\\nested.txt'],
    ['c:\\', 'C:\\dir\\nested.txt'],
    ['\\\\server\\share', '\\\\server\\share\\sub'],
    ['\\\\server\\share\\', '\\\\server\\share\\sub'],
  ])('treats win32 %s as a strict parent of %s', (parent, child) => {
    expect(isStrictlyInside(parent, child, path.win32)).toBe(true);
  });

  it.each([
    ['C:\\', 'C:\\'],
    ['C:\\', 'D:\\file.txt'],
    ['C:\\a', 'C:\\ab'],
    ['\\\\server\\share', '\\\\server\\share'],
    ['\\\\server\\share\\', '\\\\server\\share\\'],
    ['\\\\server\\share', '\\\\server\\share\\'],
    ['R:\\Repo\\', 'R:\\Repo'],
  ])('does not treat win32 %s as a strict parent of %s', (parent, child) => {
    expect(isStrictlyInside(parent, child, path.win32)).toBe(false);
  });

  it('applies posix root semantics to isStrictlyInside', () => {
    expect(isStrictlyInside('/', '/file.txt', path.posix)).toBe(true);
    expect(isStrictlyInside('/', '/dir/nested.txt', path.posix)).toBe(true);
    expect(isStrictlyInside('/', '/', path.posix)).toBe(false);
    expect(isStrictlyInside('/a', '/ab', path.posix)).toBe(false);
  });

  it('rejects empty paths', () => {
    expect(isSameOrInside('', '/a', path.posix)).toBe(false);
    expect(isSameOrInside('/a', '', path.posix)).toBe(false);
  });

  it('defaults to host path semantics', () => {
    const root = path.parse(process.cwd()).root;
    expect(isSameOrInside(root, path.join(root, 'dir', 'file.txt'))).toBe(true);
    expect(isSameOrInside(path.join(root, 'dir'), root)).toBe(false);
  });
});
