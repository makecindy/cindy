import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { removeMergeWorktreeResidue, unlinkIgnoredWorkspaceLinks } from '../mergeCleanupResidue';

const fs = vi.hoisted(() => ({
  lstat: vi.fn(),
  realpath: vi.fn(),
  readdir: vi.fn(),
  unlink: vi.fn(),
  rmdir: vi.fn(),
}));
vi.mock('original-fs', () => ({ default: { promises: fs } }));

const root = path.resolve('test-profile', 'merge-worktrees', 'candidate');
const modules = path.join(root, 'node_modules');
const link = path.join(modules, 'dependency');
const nodes = new Map<string, { kind: 'directory' | 'link' | 'file'; ino: number }>();
let nextInode = 1;
const add = (target: string, kind: 'directory' | 'link' | 'file') =>
  nodes.set(target, { kind, ino: nextInode++ });
const children = (target: string) =>
  [...nodes.keys()].filter((entry) => entry !== target && path.dirname(entry) === target);
beforeEach(() => {
  vi.resetAllMocks();
  nodes.clear();
  add(root, 'directory');
  add(modules, 'directory');
  add(link, 'link');
  fs.realpath.mockImplementation(async (target: string) => target);
  fs.readdir.mockImplementation(async (target: string) =>
    children(target).map((p) => path.basename(p)),
  );
  fs.lstat.mockImplementation(async (target: string) => {
    const node = nodes.get(target);
    if (!node) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    return {
      dev: 1,
      ino: node.ino,
      isDirectory: () => node.kind === 'directory',
      isSymbolicLink: () => node.kind === 'link',
    };
  });
  fs.unlink.mockImplementation(async (target: string) => {
    nodes.delete(target);
  });
  fs.rmdir.mockImplementation(async (target: string) => {
    if (children(target).length) throw Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' });
    nodes.delete(target);
  });
});

it('unlinks dependency links without traversing their targets and removes empty parents', async () => {
  expect(await removeMergeWorktreeResidue(root, () => true)).toBe(true);
  expect(nodes.size).toBe(0);
  expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(link);
  expect(fs.readdir).not.toHaveBeenCalledWith(link);
  expect(fs.realpath).not.toHaveBeenCalledWith(link);
});

it.each(['keep.txt', path.join('node_modules', 'keep.txt'), '.git'])(
  'preserves residue containing %s',
  async (name) => {
    add(path.join(root, name), 'file');
    expect(await removeMergeWorktreeResidue(root, () => true)).toBe(false);
    expect(fs.unlink).not.toHaveBeenCalled();
    expect(fs.rmdir).not.toHaveBeenCalled();
  },
);

it.each(['root-link', 'parent-junction', 'source-link'])(
  'rejects a substituted path: %s',
  async (kind) => {
    if (kind === 'root-link') add(root, 'link');
    if (kind === 'parent-junction') fs.realpath.mockResolvedValue(path.resolve('outside-profile'));
    if (kind === 'source-link') add(path.join(root, 'user-link'), 'link');
    expect(await removeMergeWorktreeResidue(root, () => true)).toBe(false);
    expect(fs.unlink).not.toHaveBeenCalled();
    expect(fs.rmdir).not.toHaveBeenCalled();
  },
);

it('stops after ownership changes during deletion and permits a later authorized retry', async () => {
  let current = true;
  fs.unlink.mockImplementation(async (target: string) => {
    nodes.delete(target);
    current = false;
  });
  expect(await removeMergeWorktreeResidue(root, () => current)).toBe(false);
  expect(nodes.has(root)).toBe(true);
  expect(fs.rmdir).not.toHaveBeenCalled();
  expect(await removeMergeWorktreeResidue(root, () => true)).toBe(true);
});

it('preserves new files written after inspection instead of recursively deleting them', async () => {
  const added = path.join(modules, 'new-work.txt');
  fs.unlink.mockImplementation(async (target: string) => {
    nodes.delete(target);
    add(added, 'file');
  });
  await expect(removeMergeWorktreeResidue(root, () => true)).rejects.toMatchObject({
    code: 'ENOTEMPTY',
  });
  expect(nodes.has(added)).toBe(true);
  expect(nodes.has(root)).toBe(true);
});

it('preserves a replacement path installed while cleanup was inspecting the parent', async () => {
  const original = fs.realpath.getMockImplementation()!;
  fs.realpath.mockImplementation(async (target: string) => {
    if (target === modules && fs.readdir.mock.calls.some(([dir]) => dir === modules))
      add(link, 'link');
    return original(target);
  });
  expect(await removeMergeWorktreeResidue(root, () => true)).toBe(false);
  expect(nodes.has(link)).toBe(true);
  expect(fs.unlink).not.toHaveBeenCalled();
});

const ignoredModules = async () => '? node_modules/\0';

it('unlinks only workspace dependencies inside ignored package roots before Git removal', async () => {
  const scope = path.join(modules, '@workspace');
  const scoped = path.join(scope, 'package');
  const keep = path.join(modules, 'keep.txt');
  const unrelated = path.join(root, 'unrelated');
  add(scope, 'directory');
  add(scoped, 'link');
  add(keep, 'file');
  add(unrelated, 'link');
  expect(await unlinkIgnoredWorkspaceLinks(root, ignoredModules, () => true)).toBe(true);
  expect(fs.unlink.mock.calls.map(([target]) => target)).toEqual([link, scoped]);
  expect(fs.readdir).not.toHaveBeenCalledWith(link);
  expect(fs.realpath).not.toHaveBeenCalledWith(scoped);
  expect(fs.rmdir).not.toHaveBeenCalled();
  expect(nodes.has(keep)).toBe(true);
  expect(nodes.has(unrelated)).toBe(true);
});

it('leaves dependency links alone outside ignored untracked directories', async () => {
  expect(
    await unlinkIgnoredWorkspaceLinks(
      root,
      async () => '',
      () => true,
    ),
  ).toBe(true);
  expect(fs.readdir).not.toHaveBeenCalled();
  expect(fs.unlink).not.toHaveBeenCalled();
});

it.each([
  ['traversal', '? ../node_modules/\0'],
  ['metadata', '? .git/node_modules/\0'],
  ['truncation', '? node_modules/'],
])('rejects an unsafe or incomplete Git directory list %s', async (_reason, listing) => {
  expect(
    await unlinkIgnoredWorkspaceLinks(
      root,
      async () => listing,
      () => true,
    ),
  ).toBe(false);
  expect(fs.readdir).not.toHaveBeenCalled();
  expect(fs.unlink).not.toHaveBeenCalled();
});

it.each(['owner', 'parent', 'link'] as const)(
  'rechecks the %s before unlinking an ignored dependency',
  async (changed) => {
    let current = true;
    const original = fs.lstat.getMockImplementation()!;
    fs.lstat.mockImplementation(async (target: string) => {
      const identity = await original(target);
      if (target === link) {
        if (changed === 'owner') current = false;
        if (changed === 'parent') fs.realpath.mockResolvedValue(path.resolve('outside'));
        if (changed === 'link') add(link, 'link');
      }
      return identity;
    });
    expect(await unlinkIgnoredWorkspaceLinks(root, ignoredModules, () => current)).toBe(false);
    expect(fs.unlink).not.toHaveBeenCalled();
  },
);

it('distinguishes replaced junctions whose file IDs round to the same number', async () => {
  const original = fs.lstat.getMockImplementation()!;
  let fileId = 2n ** 53n;
  fs.lstat.mockImplementation(async (target: string, options?: { bigint?: boolean }) => {
    const identity = await original(target);
    if (target !== link) return identity;
    const ino = fileId++;
    return { ...identity, ino: options?.bigint ? ino : Number(ino) };
  });
  expect(await unlinkIgnoredWorkspaceLinks(root, ignoredModules, () => true)).toBe(false);
  expect(fs.unlink).not.toHaveBeenCalled();
});
