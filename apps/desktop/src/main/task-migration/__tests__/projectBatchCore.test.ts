import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  automaticTarget,
  checkDistinctTargets,
  checkProjectParent,
  projectPaths,
  sendProjectBatch,
  type ProjectSelection,
} from '../projectBatchCore.js';

let home: string;
let one: string;
let two: string;
let tree: string;

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'project-batch-')));
  [one, two, tree] = ['one', 'two', 'worktree'].map((name) => path.join(home, name));
  await Promise.all([one, two, tree].map((dir) => fs.mkdir(dir)));
});
afterEach(async () => {
  await fs.rm(home, { force: true, recursive: true });
});

function sender() {
  return {
    known: [one, two, tree],
    home,
    check: () => {},
    roots: async (source: string) => (source === one ? [one, tree] : [source]),
    approve: vi.fn(async (_projects: ProjectSelection[]) => true),
    send: vi.fn(async ([ref]: string[]) => ({ ref, size: 1, sha256: 'a'.repeat(64) })),
  };
}

it('lists each project and linked worktree in one approval and isolates transport errors', async () => {
  const ports = sender();
  ports.send.mockRejectedValueOnce(new Error('MIGRATION_DIRECT_UNAVAILABLE'));
  const result = await sendProjectBatch([one, two], ports);
  expect(ports.approve).toHaveBeenCalledExactlyOnceWith([
    { source: one, worktrees: [tree] },
    { source: two, worktrees: [] },
  ]);
  expect(ports.send.mock.calls).toEqual([[[one, tree]], [[two]]]);
  expect(result).toMatchObject([
    { source: one, error: 'MIGRATION_DIRECT_UNAVAILABLE' },
    { source: two, file: { ref: two } },
  ]);
});

it('does not transfer the same worktree twice when it is selected separately', async () => {
  const ports = sender();
  const result = await sendProjectBatch([one, tree], ports);
  expect(ports.send).toHaveBeenCalledExactlyOnceWith([one, tree]);
  expect(result).toContainEqual({ source: tree, error: 'MIGRATION_OVERLAPPING_DIRECTORIES' });
});

it('refuses unknown projects before prompting and sends nothing after denial', async () => {
  const ports = sender();
  await expect(sendProjectBatch([one, home], ports)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  expect(ports.approve).not.toHaveBeenCalled();
  ports.approve.mockResolvedValue(false);
  await expect(sendProjectBatch([one, two], ports)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  expect(ports.send).not.toHaveBeenCalled();
});

it('stops the entire transfer when access is revoked during approval', async () => {
  const ports = sender();
  let valid = true;
  ports.check = () => {
    if (!valid) throw Error('MIGRATION_ACCESS_REVOKED');
  };
  ports.approve.mockImplementation(async () => {
    valid = false;
    return true;
  });
  await expect(sendProjectBatch([one, two], ports)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  expect(ports.send).not.toHaveBeenCalled();
});

it('refuses a worktree replaced while the approval was pending', async () => {
  const ports = sender();
  ports.approve.mockImplementation(async () => {
    await fs.rename(tree, tree + '-old');
    await fs.mkdir(tree);
    return true;
  });
  await expect(sendProjectBatch([one], ports)).resolves.toEqual([
    { source: one, error: 'MIGRATION_ACCESS_REVOKED' },
  ]);
  expect(ports.send).not.toHaveBeenCalled();
});

it('maps only safe relative project folders under the receiving account', () => {
  const source = path.join(one, '自有项目与经营', '02_开发项目', '示例');
  const paths = projectPaths(one, [
    source,
    one,
    two,
    path.join(one, '.ssh'),
    path.join(one, 'Library', 'Cindy'),
  ]);
  expect(paths).toEqual([{ source, relative: ['自有项目与经营', '02_开发项目', '示例'] }]);
  expect(automaticTarget(two, source, paths[0].relative)).toBe(path.join(two, ...paths[0].relative));
  for (const unsafe of [['..', '示例'], ['.ssh'], ['other'], ['a/b'], ['a\\b'], ['Library', 'config'], ['']])
    expect(automaticTarget(two, source, unsafe)).toBeUndefined();
  expect(() => checkDistinctTargets([one, one.toUpperCase()])).toThrow('MIGRATION_OVERLAPPING_DIRECTORIES');
  expect(() => checkDistinctTargets([one, source])).toThrow('MIGRATION_OVERLAPPING_DIRECTORIES');
  expect(() => checkDistinctTargets([one, two])).not.toThrow();
});

it('blocks a symlink introduced under a missing destination between preview and copy', async () => {
  const pins = new Map<string, string>();
  const dir = path.join(one, 'parent', 'project');
  await checkProjectParent(dir, pins, () => {}, false);
  await fs.symlink(two, path.dirname(dir), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(checkProjectParent(dir, pins, () => {}, true)).rejects.toThrow('MIGRATION_DIRECTORY_CHANGED');
  expect(await fs.readdir(two)).toEqual([]);
});
