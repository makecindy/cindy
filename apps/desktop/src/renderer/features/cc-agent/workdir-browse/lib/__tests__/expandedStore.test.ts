// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { loadExpandedSet, saveExpandedSet } from '../expandedStore';

describe('expandedStore 按 showIgnoredDirs 分片', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('放行态写入不污染隐藏态', () => {
    saveExpandedSet('/repo', new Set(['Assets', 'node_modules']), { showIgnoredDirs: true });

    expect([...loadExpandedSet('/repo')]).toEqual([]);
    expect([...loadExpandedSet('/repo', { showIgnoredDirs: true })]).toEqual([
      'Assets',
      'node_modules',
    ]);
  });

  it('workdir 以 ::reveal 结尾时不与截断后的 reveal scope 撞键', () => {
    saveExpandedSet('/srv/project::reveal', new Set(['a']));
    saveExpandedSet('/srv/project', new Set(['b']), { showIgnoredDirs: true });

    expect([...loadExpandedSet('/srv/project::reveal')]).toEqual(['a']);
    expect([...loadExpandedSet('/srv/project', { showIgnoredDirs: true })]).toEqual(['b']);
  });

  it('不读旧版 ::reveal 键:不把别的 workdir 的隐藏态误当自己的 reveal 态', () => {
    saveExpandedSet('/srv/project::reveal', new Set(['node_modules']));
    expect([...loadExpandedSet('/srv/project', { showIgnoredDirs: true })]).toEqual([]);
    expect([...loadExpandedSet('/srv/project::reveal')]).toEqual(['node_modules']);
  });

  it('隐藏态沿用历史键:升级后原有展开态不丢', () => {
    saveExpandedSet('/repo', new Set(['Assets/Scripts']));

    expect([...loadExpandedSet('/repo')]).toEqual(['Assets/Scripts']);
    expect([...loadExpandedSet('/repo', { showIgnoredDirs: true })]).toEqual([]);
  });

  it('两态各自清空互不影响', () => {
    saveExpandedSet('/repo', new Set(['Assets']), { showIgnoredDirs: true });
    saveExpandedSet('/repo', new Set(['README.md']));

    saveExpandedSet('/repo', new Set(), { showIgnoredDirs: true });

    expect([...loadExpandedSet('/repo', { showIgnoredDirs: true })]).toEqual([]);
    expect([...loadExpandedSet('/repo')]).toEqual(['README.md']);
  });
});
