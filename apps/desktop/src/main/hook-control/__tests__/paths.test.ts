import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { availableProjectRoots, isPathWithin } from '../paths';

const BASE = path.resolve('/repos/demo');

describe('isPathWithin', () => {
  it('相等 / 子目录算在内, 外部路径不算', () => {
    expect(isPathWithin(BASE, BASE)).toBe(true);
    expect(isPathWithin(BASE, path.join(BASE, 'sub'))).toBe(true);
    expect(isPathWithin(BASE, path.join(BASE, 'a', 'b', 'c'))).toBe(true);
    expect(isPathWithin(BASE, path.resolve('/repos/other'))).toBe(false);
  });

  it('前缀相同但不是子目录的兄弟目录不算(字符串前缀比较会误判)', () => {
    expect(isPathWithin(BASE, path.resolve('/repos/demo-2'))).toBe(false);
    expect(isPathWithin(BASE, `${BASE}-backup`)).toBe(false);
  });

  it('先归一化再判定: `..` 不能借道逃出去', () => {
    expect(isPathWithin(BASE, path.join(BASE, 'sub', '..'))).toBe(true);
    expect(isPathWithin(BASE, path.join(BASE, '..'))).toBe(false);
    expect(isPathWithin(BASE, path.join(BASE, 'sub', '..', '..', 'elsewhere'))).toBe(false);
  });

  it('空 / 全空白路径 fail closed(空串会 resolve 成 cwd, 那是假放行)', () => {
    expect(isPathWithin(BASE, '')).toBe(false);
    expect(isPathWithin(BASE, '   ')).toBe(false);
    expect(isPathWithin('', BASE)).toBe(false);
    expect(isPathWithin('', '')).toBe(false);
    expect(isPathWithin(process.cwd(), '')).toBe(false);
  });

  it('Windows 路径在任意 CI 主机上都按大小写不敏感和 win32 分隔符判定', () => {
    const windowsBase = 'C:\\Repos\\Demo';
    expect(isPathWithin(windowsBase, 'c:\\repos\\demo', 'win32')).toBe(true);
    expect(isPathWithin(windowsBase, 'c:\\REPOS\\DEMO\\sub', 'win32')).toBe(true);
    expect(isPathWithin(windowsBase, 'C:\\Repos\\Demo-2', 'win32')).toBe(false);
    expect(isPathWithin(windowsBase, 'C:\\Repos\\Demo\\sub\\..\\..\\outside', 'win32')).toBe(false);
  });

  it('POSIX 路径在任意 CI 主机上都保持大小写敏感', () => {
    const posixBase = '/repos/demo';
    expect(isPathWithin(posixBase, '/repos/demo/sub', 'linux')).toBe(true);
    expect(isPathWithin(posixBase, '/REPOS/DEMO/sub', 'linux')).toBe(false);
    expect(isPathWithin('/REPOS/DEMO', posixBase, 'darwin')).toBe(false);
  });
});

describe('availableProjectRoots', () => {
  const sub = path.join(BASE, 'sub');
  it('归属离它最近的项目: 最近的已移除就不再借上级项目放行', () => {
    expect(availableProjectRoots([BASE], [sub], path.join(sub, 'src'))).toEqual([]);
    expect(availableProjectRoots([BASE], [sub], sub)).toEqual([]);
    expect(availableProjectRoots([BASE], [sub], path.join(BASE, 'other'))).toEqual([BASE]);
    expect(availableProjectRoots([BASE], [], sub)).toEqual([BASE]);
  });

  it('上级项目已移除, 仍保留的子项目照常可用', () => {
    expect(availableProjectRoots([sub], [BASE], path.join(sub, 'src'))).toEqual([sub]);
    expect(availableProjectRoots([sub], [BASE], path.join(BASE, 'other'))).toEqual([]);
  });
});
