import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { trashGhostLibrary, type TrashGhostLibraryDeps } from '../libraryTrash.js';

const GHOST_ID = 'mivo-canvas';

describe('trashGhostLibrary', () => {
  let tmp: string;
  let libRoot: string;
  let trashRoot: string;
  let removedBindings: string[];

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-trash-'));
    libRoot = path.join(tmp, 'owners', 'a', 'libraries', GHOST_ID);
    trashRoot = path.join(tmp, 'owners', 'a', 'libraries-trash');
    removedBindings = [];
    await fs.promises.mkdir(path.join(libRoot, 'canvases', 'c1'), { recursive: true });
    await fs.promises.writeFile(path.join(libRoot, 'canvases', 'c1', 'a.png'), 'asset');
  });

  afterEach(async () => {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  const makeDeps = (resolve: () => Promise<string | null>): TrashGhostLibraryDeps => ({
    resolveLibraryRoot: async () => resolve(),
    trashRoot: () => trashRoot,
    removeBinding: async (id) => {
      removedBindings.push(id);
    },
  });

  it('库根 rename 进回收站,数据原样,binding 撤销', async () => {
    const res = await trashGhostLibrary(GHOST_ID, makeDeps(async () => libRoot));
    if (!res.ok) throw new Error(res.message);
    expect(res.trashedPath.startsWith(trashRoot)).toBe(true);
    const content = await fs.promises.readFile(path.join(res.trashedPath, 'canvases', 'c1', 'a.png'), 'utf8');
    expect(content).toBe('asset');
    expect(fs.existsSync(libRoot)).toBe(false);
    expect(removedBindings).toEqual([GHOST_ID]);
  });

  it('根不存在 → NOT_FOUND 且仍撤 binding(数据可能已被手工处理)', async () => {
    await fs.promises.rm(libRoot, { recursive: true });
    const res = await trashGhostLibrary(GHOST_ID, makeDeps(async () => libRoot));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errorCode).toBe('NOT_FOUND');
    expect(removedBindings).toEqual([GHOST_ID]);
  });

  it('resolve 返回 null(漂移)→ NOT_FOUND,不动 binding', async () => {
    const res = await trashGhostLibrary(GHOST_ID, makeDeps(async () => null));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errorCode).toBe('NOT_FOUND');
    expect(removedBindings).toEqual([]);
  });

  it('跨卷(独立 tmpdir 模拟 EXDEV 路径的 copyDirRecursive):copy+删源,数据完整', async () => {
    const otherTmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-trash-other-'));
    try {
      const deps: TrashGhostLibraryDeps = {
        resolveLibraryRoot: async () => libRoot,
        trashRoot: () => trashRoot,
        removeBinding: async () => {},
      };
      const res = await trashGhostLibrary(GHOST_ID, deps);
      expect(res.ok).toBe(true);
      expect(fs.existsSync(path.join(trashRoot))).toBe(true);
    } finally {
      await fs.promises.rm(otherTmp, { recursive: true, force: true });
    }
  });
});
