import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isCustomizationPathInside } from '../../shared/customization-scanner.js';
import { buildPiSources, scanPiCustomizations } from '../customization-scanner.js';

const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } = fs;

const roots: string[] = [];

function canCreateSymlink(kind: 'dir' | 'file'): boolean {
  const probe = mkdtempSync(path.join(tmpdir(), `pi-customization-${kind}-link-probe-`));
  try {
    const target = path.join(probe, `target-${kind}`);
    if (kind === 'dir') mkdirSync(target);
    else writeFileSync(target, 'probe');
    symlinkSync(
      target,
      path.join(probe, `link-${kind}`),
      process.platform === 'win32' && kind === 'dir' ? 'junction' : kind,
    );
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const canLinkDirectory = canCreateSymlink('dir');
const canLinkFile = canCreateSymlink('file');

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-customizations-'));
  roots.push(root);
  return root;
}

function writeSkill(root: string, relativeDir: string, name: string): string {
  const skillDir = path.join(root, relativeDir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} description\n---\n# ${name}\n`,
  );
  return skillDir;
}

function canonical(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function projectItems(result: Awaited<ReturnType<typeof scanPiCustomizations>>) {
  return result.items.filter((item) => item.scope === 'repo');
}

describe('scanPiCustomizations', () => {
  it('uses Windows path semantics for drive and UNC containment', () => {
    expect(isCustomizationPathInside(
      'C:\\Repo',
      'c:\\repo\\.pi\\skills\\demo',
      path.win32,
    )).toBe(true);
    expect(isCustomizationPathInside(
      'C:\\Repo',
      'D:\\Repo\\.pi\\skills\\demo',
      path.win32,
    )).toBe(false);
    expect(isCustomizationPathInside(
      '\\\\server\\share\\repo',
      '\\\\server\\share\\repo\\.pi\\skills\\demo',
      path.win32,
    )).toBe(true);
    expect(isCustomizationPathInside(
      '\\\\server\\share\\repo',
      '\\\\server\\other\\repo\\.pi\\skills\\demo',
      path.win32,
    )).toBe(false);
  });

  it('keeps only the shared user skill root', () => {
    const userSources = buildPiSources([]).filter((source) => source.scope === 'user');

    expect(userSources.map((source) => source.dir)).toEqual([
      path.join(homedir(), '.agents', 'skills'),
    ]);
    expect(userSources.some((source) => source.dir.includes(path.join('.pi', 'agent')))).toBe(false);
  });

  it('discovers .pi/skills and .agents/skills through the nearest Git root', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const cwd = path.join(repo, 'packages', 'app');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const piSkill = writeSkill(cwd, path.join('.pi', 'skills'), 'pi-project');
    const localShared = writeSkill(cwd, path.join('.agents', 'skills'), 'local-shared');
    const ancestorShared = writeSkill(repo, path.join('.agents', 'skills'), 'ancestor-shared');
    writeSkill(root, path.join('.agents', 'skills'), 'above-repo');
    writeSkill(cwd, path.join('.pi', 'agent', 'skills'), 'legacy-path');

    const result = await scanPiCustomizations({ workingDirs: [cwd] });
    const items = projectItems(result);

    expect(items.map((item) => canonical(item.absolutePath))).toEqual(expect.arrayContaining([
      canonical(piSkill),
      canonical(localShared),
      canonical(ancestorShared),
    ]));
    expect(items.map((item) => item.name)).not.toContain('above-repo');
    expect(items.map((item) => item.name)).not.toContain('legacy-path');
    expect(items.every((item) => item.runtimeStatus === 'discovered')).toBe(true);
    expect(items.every((item) => item.workingDir === path.resolve(cwd))).toBe(true);
  });

  it('prefers a top-level skill over a nested namespace skill with the same name', async () => {
    // `.agents/skills/foo` 与 `.agents/skills/bar/foo` 同名很常见。按目录名排序时
    // `bar` 在前，嵌套项会被下游 mergeCommands（保留靠前者）选中，面板显示嵌套项的
    // 描述与详情路径，共享投影 / 远程扫描 / `/learn` 却选直接项。
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const direct = writeSkill(repo, path.join('.agents', 'skills'), 'foo');
    writeSkill(repo, path.join('.agents', 'skills', 'bar'), 'foo');

    const result = await scanPiCustomizations({ workingDirs: [repo] });
    const foos = projectItems(result).filter((item) => item.name === 'foo');

    expect(foos.length).toBeGreaterThanOrEqual(2);
    expect(canonical(foos[0]!.absolutePath)).toBe(canonical(direct));
  });

  it('stops ancestor discovery at a nested repository root', async () => {
    const root = tempRoot();
    const outer = path.join(root, 'outer');
    const nested = path.join(outer, 'nested');
    const cwd = path.join(nested, 'src');
    mkdirSync(path.join(outer, '.git'), { recursive: true });
    mkdirSync(path.join(nested, '.git'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeSkill(outer, path.join('.agents', 'skills'), 'outer-skill');
    writeSkill(nested, path.join('.agents', 'skills'), 'nested-skill');

    const result = await scanPiCustomizations({ workingDirs: [cwd] });
    const names = projectItems(result).map((item) => item.name);

    expect(names).toContain('nested-skill');
    expect(names).not.toContain('outer-skill');
  });

  it('treats a worktree-style .git file as the repository boundary', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'worktree');
    const cwd = path.join(repo, 'src');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(path.join(repo, '.git'), 'gitdir: /tmp/example-git-dir\n');
    writeSkill(repo, path.join('.agents', 'skills'), 'worktree-skill');
    writeSkill(root, path.join('.agents', 'skills'), 'above-worktree');

    const result = await scanPiCustomizations({ workingDirs: [cwd] });
    const names = projectItems(result).map((item) => item.name);

    expect(names).toContain('worktree-skill');
    expect(names).not.toContain('above-worktree');
  });

  it('treats an unreadable .git marker as a repository boundary', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const cwd = path.join(repo, 'src');
    mkdirSync(cwd, { recursive: true });
    const canonicalRepo = canonical(repo);
    const canonicalCwd = canonical(cwd);
    const originalStatSync = fs.statSync;
    const statSyncSpy = vi.spyOn(fs, 'statSync').mockImplementation((candidate, options) => {
      if (String(candidate) === path.join(canonicalRepo, '.git')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalStatSync(candidate, options as never);
    });

    const projectDirs = buildPiSources([cwd])
      .filter((source) => source.scope === 'repo')
      .map((source) => source.dir);

    expect(projectDirs).toEqual([
      path.join(canonicalCwd, '.pi', 'skills'),
      path.join(canonicalCwd, '.agents', 'skills'),
      path.join(canonicalRepo, '.agents', 'skills'),
    ]);
    statSyncSpy.mockRestore();
  });

  it('scans only the working directory .agents path outside Git repositories', async () => {
    const root = tempRoot();
    const cwd = path.join(root, 'parent', 'cwd');
    mkdirSync(cwd, { recursive: true });
    writeSkill(root, path.join('parent', '.agents', 'skills'), 'parent-skill');
    writeSkill(cwd, path.join('.agents', 'skills'), 'cwd-skill');

    const result = await scanPiCustomizations({ workingDirs: [cwd] });
    const names = projectItems(result).map((item) => item.name);

    expect(names).toContain('cwd-skill');
    expect(names).not.toContain('parent-skill');
  });

  it('handles a Git root working directory and missing skill directories', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeSkill(repo, path.join('.agents', 'skills'), 'root-skill');

    const result = await scanPiCustomizations({ workingDirs: [repo] });

    expect(projectItems(result).filter((item) => item.name === 'root-skill')).toHaveLength(1);
    expect(result.errors).toEqual([]);
  });

  it('returns an empty project result when every project skill directory is missing', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const cwd = path.join(repo, 'src');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const result = await scanPiCustomizations({ workingDirs: [cwd] });

    expect(projectItems(result)).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('does not inherit ancestor skills for a missing working directory', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const missingCwd = path.join(repo, 'deleted-project');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeSkill(repo, path.join('.agents', 'skills'), 'ancestor-skill');

    const result = await scanPiCustomizations({ workingDirs: [missingCwd] });

    expect(projectItems(result)).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('keeps same-name skills from distinct project sources', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const cwd = path.join(repo, 'src');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const first = writeSkill(repo, path.join('.agents', 'skills'), 'duplicate');
    const second = writeSkill(cwd, path.join('.pi', 'skills'), 'duplicate');

    const result = await scanPiCustomizations({ workingDirs: [cwd] });
    const duplicates = projectItems(result).filter((item) => item.name === 'duplicate');

    expect(duplicates.map((item) => canonical(item.absolutePath))).toEqual(
      [canonical(first), canonical(second)].sort(),
    );
  });

  it.skipIf(!canLinkDirectory)('rejects project skill folders that resolve outside the repository', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const outsideSkill = writeSkill(root, 'outside', 'linked-folder');
    const skillsDir = path.join(repo, '.pi', 'skills');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(skillsDir, { recursive: true });
    symlinkSync(
      outsideSkill,
      path.join(skillsDir, 'linked-folder'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const result = await scanPiCustomizations({ workingDirs: [repo] });

    expect(projectItems(result).map((item) => item.name)).not.toContain('linked-folder');
    expect(result.errors).toEqual([]);
  });

  it.skipIf(!canLinkFile)('rejects project SKILL.md files that resolve outside the repository', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const skillDir = path.join(repo, '.pi', 'skills', 'linked-file');
    const outsideMd = path.join(root, 'outside-SKILL.md');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(outsideMd, '---\ndescription: external description\n---\n# External\n');
    symlinkSync(outsideMd, path.join(skillDir, 'SKILL.md'));

    const result = await scanPiCustomizations({ workingDirs: [repo] });

    expect(projectItems(result).map((item) => item.name)).not.toContain('linked-file');
    expect(result.errors).toEqual([]);
  });

  it.skipIf(!canLinkDirectory)('resolves a symlinked working directory for scanning while preserving its ownership path', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const physicalCwd = path.join(repo, 'src');
    const linkedCwd = path.join(root, 'linked-cwd');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(physicalCwd, { recursive: true });
    symlinkSync(
      physicalCwd,
      linkedCwd,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeSkill(repo, path.join('.agents', 'skills'), 'repo-skill');

    const result = await scanPiCustomizations({ workingDirs: [linkedCwd] });
    const found = projectItems(result).find((item) => item.name === 'repo-skill');

    expect(found?.workingDir).toBe(path.resolve(linkedCwd));
    expect(canonical(found?.absolutePath ?? '')).toBe(canonical(path.join(repo, '.agents', 'skills', 'repo-skill')));
  });

  it.skipIf(!canLinkDirectory)('keeps lexical project aliases distinct for the same physical checkout', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    const linkedRepo = path.join(root, 'linked-repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    symlinkSync(
      repo,
      linkedRepo,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeSkill(repo, path.join('.pi', 'skills'), 'aliased-skill');

    const items = projectItems(await scanPiCustomizations({ workingDirs: [repo, linkedRepo] }))
      .filter((item) => item.name === 'aliased-skill');

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.workingDir).sort()).toEqual([
      path.resolve(repo),
      path.resolve(linkedRepo),
    ].sort());
  });

  // Unit regression (PR #14866 review, engineering-conventions §8.7): a deeply nested
  // project working directory generates one `.agents/skills` candidate per ancestor up to
  // the repo root. Candidate canonicalization must stay within the 4-lane filesystem
  // concurrency budget instead of fanning out all realpath calls in one Promise.all.
  it('bounds concurrent realpath calls to at most 4 across deeply nested ancestor skill directories', async () => {
    const root = tempRoot();
    const repo = path.join(root, 'repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const nestedCwd = path.join(repo, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10');
    mkdirSync(nestedCwd, { recursive: true });
    writeSkill(repo, path.join('.agents', 'skills'), 'root-ancestor-skill');
    writeSkill(nestedCwd, path.join('.pi', 'skills'), 'leaf-pi-skill');

    const origRealpath = fs.promises.realpath.bind(fs.promises);
    let inFlight = 0;
    let maxInFlight = 0;
    let totalRealpathCalls = 0;
    const spy = vi.spyOn(fs.promises, 'realpath').mockImplementation((async (
      target: Parameters<typeof fs.promises.realpath>[0],
      options?: Parameters<typeof fs.promises.realpath>[1],
    ) => {
      inFlight += 1;
      totalRealpathCalls += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        // Yield across two microtask turns without timers so any unbounded Promise.all
        // immediately exposes its full fan-out in `maxInFlight`.
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        return await origRealpath(target, options as never);
      } finally {
        inFlight -= 1;
      }
    }) as typeof fs.promises.realpath);

    try {
      const result = await scanPiCustomizations({ workingDirs: [nestedCwd] }, { includeFiles: false });
      const names = projectItems(result).map((item) => item.name);
      expect(names).toContain('root-ancestor-skill');
      expect(names).toContain('leaf-pi-skill');
      expect(totalRealpathCalls).toBeGreaterThanOrEqual(12);
      expect(maxInFlight).toBeLessThanOrEqual(4);
    } finally {
      spy.mockRestore();
    }
  });
});
