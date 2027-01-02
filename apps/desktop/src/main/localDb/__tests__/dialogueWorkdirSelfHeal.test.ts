import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';

import {
  buildLegacyDialogueRoots,
  healMissingDialogueWorkdir,
  matchDialogueWorkspacePath,
  sweepLegacyDialogueWorkingDirs,
  type DialogueSweepDb,
} from '../dialogueWorkdirSelfHeal';

const noopLog = { info: vi.fn(), warn: vi.fn() };

describe('matchDialogueWorkspacePath', () => {
  const root = path.join(path.sep, 'data', 'Cindy', 'dialogues');

  it('matches the app-managed <root>/<day>/<sessionId> shape', () => {
    const dir = path.join(root, '2026-06-22', '829cdef6-abc');
    expect(matchDialogueWorkspacePath(dir, root)).toEqual({
      dayKey: '2026-06-22',
      sessionIdSegment: '829cdef6-abc',
    });
  });

  it('matches forward-slash storage form paths against a platform-joined root', () => {
    const stored = `${root.split(path.sep).join('/')}/2026-06-22/cuid123`;
    expect(matchDialogueWorkspacePath(stored, root)).toEqual({
      dayKey: '2026-06-22',
      sessionIdSegment: 'cuid123',
    });
  });

  it('rejects paths outside the root, wrong depth, or bad day key', () => {
    expect(matchDialogueWorkspacePath(path.join(path.sep, 'other', '2026-06-22', 'x'), root)).toBeNull();
    expect(matchDialogueWorkspacePath(root, root)).toBeNull();
    expect(matchDialogueWorkspacePath(path.join(root, '2026-06-22'), root)).toBeNull();
    expect(matchDialogueWorkspacePath(path.join(root, '2026-06-22', 'x', 'deep'), root)).toBeNull();
    expect(matchDialogueWorkspacePath(path.join(root, 'not-a-day', 'x'), root)).toBeNull();
    expect(matchDialogueWorkspacePath(path.join(root, '..', 'dialogues2', '2026-06-22', 'x'), root)).toBeNull();
  });

  it('rejects blank inputs', () => {
    expect(matchDialogueWorkspacePath('', root)).toBeNull();
    expect(matchDialogueWorkspacePath(path.join(root, '2026-06-22', 'x'), '')).toBeNull();
  });
});

describe('buildLegacyDialogueRoots', () => {
  it('derives sibling legacy dialogues roots from current userData', () => {
    const userData = path.join(path.sep, 'data', 'Cindy');
    expect(buildLegacyDialogueRoots(userData, ['xdt-maker'])).toEqual([
      path.join(path.sep, 'data', 'xdt-maker', 'dialogues'),
    ]);
  });

  it('drops a legacy name identical to the current userData dir', () => {
    const userData = path.join(path.sep, 'data', 'Cindy');
    expect(buildLegacyDialogueRoots(userData, ['Cindy'])).toEqual([]);
  });
});

describe('healMissingDialogueWorkdir', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dialogue-heal-'));
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it('recreates a missing dialogue workdir under the current root', async () => {
    const dialoguesRoot = path.join(tmpRoot, 'dialogues');
    const dir = path.join(dialoguesRoot, '2026-06-22', 'sess-1');
    await expect(healMissingDialogueWorkdir(dir, dialoguesRoot)).resolves.toBe(true);
    await expect(fsp.stat(dir)).resolves.toMatchObject({});
  });

  it('refuses paths that are not app-managed dialogue workdirs', async () => {
    const dialoguesRoot = path.join(tmpRoot, 'dialogues');
    const userProject = path.join(tmpRoot, 'user-project');
    await expect(healMissingDialogueWorkdir(userProject, dialoguesRoot)).resolves.toBe(false);
    await expect(fsp.stat(userProject)).rejects.toThrow();
  });

  it('returns false when mkdir fails instead of throwing', async () => {
    const dialoguesRoot = path.join(tmpRoot, 'dialogues');
    const dir = path.join(dialoguesRoot, '2026-06-22', 'sess-1');
    await expect(
      healMissingDialogueWorkdir(dir, dialoguesRoot, {
        mkdirp: async () => {
          throw new Error('EACCES');
        },
      }),
    ).resolves.toBe(false);
  });
});

describe('sweepLegacyDialogueWorkingDirs', () => {
  const isWin = process.platform === 'win32';
  const userData = isWin ? 'C:\\data\\Cindy' : '/data/Cindy';
  const legacyRootStored = isWin ? 'C:/data/xdt-maker/dialogues' : '/data/xdt-maker/dialogues';
  const currentRootStored = isWin ? 'C:/data/Cindy/dialogues' : '/data/Cindy/dialogues';

  function makeFakeDb(rows: Array<{ id: string; working_dir: string }>) {
    const execCalls: Array<{ sql: string; params: unknown[] }> = [];
    const queryCalls: Array<{ sql: string; params: unknown[] }> = [];
    const db: DialogueSweepDb = {
      query: async <T,>(sql: string, params: unknown[] = []) => {
        queryCalls.push({ sql, params });
        return rows as T[];
      },
      exec: async (sql: string, params: unknown[] = []) => {
        execCalls.push({ sql, params });
        return { changes: 1, lastInsertRowid: 0 };
      },
    };
    return { db, execCalls, queryCalls };
  }

  const noDiskFs = {
    pathExists: async () => false,
    copyDir: async () => {},
  };

  it('rewrites legacy dialogue paths to the current userData root', async () => {
    const { db, execCalls, queryCalls } = makeFakeDb([
      { id: 's1', working_dir: `${legacyRootStored}/2026-06-22/s1` },
      { id: 's2', working_dir: `${legacyRootStored}/2026-05-20/cuidzzz` },
    ]);
    const result = await sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir: userData,
      legacyUserDataDirNames: ['xdt-maker'],
      log: noopLog,
      ...noDiskFs,
    });

    expect(result).toMatchObject({ scanned: 2, rewritten: 2, deferred: 0 });
    expect(queryCalls[0].params).toEqual([`${legacyRootStored}/%`]);
    expect(queryCalls[0].sql).toContain('remote_host_id IS NULL');
    expect(execCalls).toHaveLength(2);
    expect(execCalls[0].params).toEqual([`${currentRootStored}/2026-06-22/s1`, 's1']);
    expect(execCalls[1].params).toEqual([`${currentRootStored}/2026-05-20/cuidzzz`, 's2']);
  });

  it('skips LIKE over-matches whose shape is not an app-managed dialogue dir', async () => {
    const { db, execCalls } = makeFakeDb([
      { id: 's3', working_dir: `${legacyRootStored}/2026-06-22/s3/nested` },
      { id: 's4', working_dir: `${legacyRootStored}/not-a-day/s4` },
    ]);
    const result = await sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir: userData,
      legacyUserDataDirNames: ['xdt-maker'],
      log: noopLog,
      ...noDiskFs,
    });

    expect(result).toMatchObject({ scanned: 2, rewritten: 0, deferred: 0 });
    expect(execCalls).toHaveLength(0);
  });

  it('continues past per-row update failures', async () => {
    const rows = [
      { id: 's5', working_dir: `${legacyRootStored}/2026-06-22/s5` },
      { id: 's6', working_dir: `${legacyRootStored}/2026-06-22/s6` },
    ];
    let call = 0;
    const db: DialogueSweepDb = {
      query: async <T,>() => rows as T[],
      exec: async () => {
        call += 1;
        if (call === 1) throw new Error('disk I/O error');
        return { changes: 1, lastInsertRowid: 0 };
      },
    };
    const warn = vi.fn();
    const result = await sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir: userData,
      legacyUserDataDirNames: ['xdt-maker'],
      log: { info: vi.fn(), warn },
      ...noDiskFs,
    });

    expect(result).toMatchObject({ scanned: 2, rewritten: 1, deferred: 0 });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does nothing when there are no legacy roots', async () => {
    const { db, queryCalls } = makeFakeDb([]);
    const result = await sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir: userData,
      legacyUserDataDirNames: ['Cindy'],
      log: noopLog,
      ...noDiskFs,
    });
    expect(result).toMatchObject({ scanned: 0, rewritten: 0, deferred: 0 });
    expect(queryCalls).toHaveLength(0);
  });

  it('rewrites pre-owner-namespace dialogue paths into the scoped owner root', async () => {
    const oldRoot = path.join(userData, 'dialogues');
    const ownerRoot = path.join(userData, 'owners', 'owner-key', 'dialogues');
    const oldStored = normalizeWorkingDirForStorage(oldRoot)!;
    const ownerStored = normalizeWorkingDirForStorage(ownerRoot)!;
    const { db, execCalls, queryCalls } = makeFakeDb([
      { id: 'owner-session', working_dir: `${oldStored}/2026-07-22/owner-session` },
    ]);

    const result = await sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir: userData,
      legacyUserDataDirNames: ['Cindy'],
      currentDialoguesRoot: ownerRoot,
      additionalLegacyDialogueRoots: [oldRoot],
      log: noopLog,
      ...noDiskFs,
    });

    expect(result).toMatchObject({ scanned: 1, rewritten: 1, deferred: 0 });
    expect(queryCalls).toHaveLength(1);
    expect(execCalls[0].params).toEqual([
      `${ownerStored}/2026-07-22/owner-session`,
      'owner-session',
    ]);
  });

  it('rewrites without copying when the healed target already exists (mToc copied it)', async () => {
    const { db, execCalls } = makeFakeDb([
      { id: 's9', working_dir: `${legacyRootStored}/2026-06-22/s9` },
    ]);
    const copyDir = vi.fn();
    const result = await sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir: userData,
      legacyUserDataDirNames: ['xdt-maker'],
      log: noopLog,
      pathExists: async (p) => p === `${currentRootStored}/2026-06-22/s9`,
      copyDir,
    });

    expect(result).toMatchObject({ scanned: 1, rewritten: 1, deferred: 0 });
    expect(copyDir).not.toHaveBeenCalled();
    expect(execCalls).toHaveLength(1);
  });
});

describe('sweepLegacyDialogueWorkingDirs on disk', () => {
  let tmpRoot: string;
  let userDataDir: string;
  let source: string;
  let target: string;
  let rows: Map<string, string>;
  const warn = vi.fn();
  const stored = (dir: string) => normalizeWorkingDirForStorage(dir)!;
  const read = (...parts: string[]) => fsp.readFile(path.join(...parts), 'utf8');
  const stagingDir = () => path.join(userDataDir, 'dialogues', '.legacy-copy');

  async function writeTree(dir: string, files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      await fsp.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fsp.writeFile(path.join(dir, name), content);
    }
  }

  const db: DialogueSweepDb = {
    query: async <T,>(sql: string, params: unknown[] = []) => [...rows]
      .filter(([, dir]) => (sql.includes('LIKE')
        ? dir.startsWith(String(params[0]).slice(0, -1))
        : dir === params[0]))
      .map(([id, working_dir]) => ({ id, working_dir })) as T[],
    exec: async (_sql: string, params: unknown[] = []) => {
      rows.set(String(params[1]), String(params[0]));
      return { changes: 1, lastInsertRowid: 0 };
    },
  };

  const sweep = (copyDir?: (src: string, dest: string) => Promise<void>) =>
    sweepLegacyDialogueWorkingDirs({
      db,
      userDataDir,
      legacyUserDataDirNames: ['xdt-maker'],
      log: { info: vi.fn(), warn },
      ...(copyDir ? { copyDir } : {}),
    });

  async function copyHalf(_src: string, dest: string) {
    await writeTree(dest, { 'a.txt': 'aaa', 'sub/b.txt': 'b' });
  }

  beforeEach(async () => {
    warn.mockClear();
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dialogue-sweep-'));
    userDataDir = path.join(tmpRoot, 'Cindy');
    source = path.join(tmpRoot, 'xdt-maker', 'dialogues', '2026-06-22', 's1');
    target = path.join(userDataDir, 'dialogues', '2026-06-22', 's1');
    rows = new Map([['s1', stored(source)]]);
    await writeTree(source, { 'a.txt': 'aaa', 'sub/b.txt': 'bbb', 'z.txt': 'zzz' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  const expectMoved = async () => {
    expect(rows.get('s1')).toBe(stored(target));
    expect(await read(target, 'a.txt')).toBe('aaa');
    expect(await read(target, 'sub', 'b.txt')).toBe('bbb');
    expect(await read(target, 'z.txt')).toBe('zzz');
    expect(await read(source, 'z.txt')).toBe('zzz');
  };

  it('does not point the task at a half copy when the app quits during the copy', async () => {
    let halfDone!: () => void;
    const half = new Promise<void>((resolve) => { halfDone = resolve; });
    await sweep(async (src, dest) => {
      await copyHalf(src, dest);
      halfDone();
      await new Promise(() => {});
    });
    await half;
    expect(rows.get('s1')).toBe(stored(source));

    await (await sweep()).background;
    await expectMoved();
  });

  it('completes a half copy left by an older version, including a truncated file', async () => {
    await copyHalf(source, target);
    expect(await (await sweep()).background).toEqual({ copied: 1, rewritten: 1 });
    await expectMoved();
    await expect(fsp.readdir(stagingDir())).resolves.toEqual([]);
  });

  it('fills an empty target', async () => {
    await fsp.mkdir(target, { recursive: true });
    await (await sweep()).background;
    await expectMoved();
  });

  it.each([
    ['changed', { 'a.txt': 'mine' }],
    ['edited to the same length', { 'a.txt': 'abc' }],
    ['added', { 'a.txt': 'aaa', 'mine.txt': 'mine' }],
  ])('leaves both folders and the task alone when a target file was %s', async (_label, files) => {
    await writeTree(target, files);
    await (await sweep()).background;
    expect(rows.get('s1')).toBe(stored(source));
    for (const [name, content] of Object.entries(files)) expect(await read(target, name)).toBe(content);
    expect((await fsp.readdir(target)).sort()).toEqual(Object.keys(files).sort());
    expect(await read(source, 'a.txt')).toBe('aaa');
    expect(warn).toHaveBeenCalledOnce();
  });

  function onTargetChecked(call: number, run: () => Promise<void>) {
    const query = db.query.bind(db);
    let calls = 0;
    vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      const found = await query(sql, params);
      if (!sql.includes('LIKE') && ++calls === call) await run();
      return found as never;
    });
  }

  it('notices added files without reading file contents', async () => {
    await writeTree(target, { 'a.txt': 'aaa', 'sub/mine.txt': 'mine' });
    const open = vi.spyOn(fsp, 'open');
    await (await sweep()).background;
    expect(rows.get('s1')).toBe(stored(source));
    expect(open).not.toHaveBeenCalled();
  });

  it('puts the folder back when the user saves a file just before it is replaced', async () => {
    await copyHalf(source, target);
    onTargetChecked(2, () => writeTree(target, { 'a.txt': 'my edit', 'mine.txt': 'mine' }));
    await (await sweep()).background;
    expect(rows.get('s1')).toBe(stored(source));
    expect(await read(target, 'a.txt')).toBe('my edit');
    expect(await read(target, 'mine.txt')).toBe('mine');
    await expect(fsp.readdir(stagingDir())).resolves.toEqual([]);
  });

  it('never deletes the replaced folder when it cannot be put back', async () => {
    await copyHalf(source, target);
    onTargetChecked(2, async () => {
      await writeTree(target, { 'mine.txt': 'mine' });
      vi.mocked(db.query).mockRestore();
      const rename = fsp.rename.bind(fsp);
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (path.normalize(String(to)) === target) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        await rename(from, to);
      });
    });
    await (await sweep()).background;
    vi.mocked(fsp.rename).mockRestore();
    expect(rows.get('s1')).toBe(stored(source));
    await (await sweep()).background;
    await expectMoved();
    const [left] = await fsp.readdir(stagingDir());
    expect(await read(stagingDir(), left, 'mine.txt')).toBe('mine');
  });

  it('does not refill a target another task already uses', async () => {
    await writeTree(target, { 'a.txt': 'aaa' });
    rows.set('s2', stored(target));
    await (await sweep()).background;
    expect(rows.get('s1')).toBe(stored(source));
    await expect(fsp.readdir(target)).resolves.toEqual(['a.txt']);
  });

  it('accepts a migrated target that lacks only node_modules and links', async () => {
    await writeTree(target, { 'a.txt': 'aaa', 'sub/b.txt': 'bbb', 'z.txt': 'zzz' });
    await writeTree(source, { 'node_modules/pkg/index.js': 'x' });
    await fsp.symlink(path.join(source, 'sub'), path.join(source, 'link'), 'junction');
    const copyDir = vi.fn();
    await (await sweep(copyDir)).background;
    await expectMoved();
    expect(copyDir).not.toHaveBeenCalled();
  });

  it.each(['ENOSPC', 'EACCES'])('keeps the legacy path after %s and retries next time', async (code) => {
    await (await sweep(async (src, dest) => {
      await copyHalf(src, dest);
      throw Object.assign(new Error(code), { code });
    })).background;
    expect(rows.get('s1')).toBe(stored(source));
    await expect(fsp.access(target)).rejects.toThrow();
    await expect(fsp.readdir(stagingDir())).resolves.toEqual([]);

    await (await sweep()).background;
    await expectMoved();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the legacy path when its parent cannot be read',
    async () => {
      const parent = path.dirname(source);
      await fsp.chmod(parent, 0o000);
      try {
        await (await sweep()).background;
      } finally {
        await fsp.chmod(parent, 0o755);
      }
      expect(rows.get('s1')).toBe(stored(source));
    },
  );

  it('copies directory links as links', async () => {
    const outside = path.join(tmpRoot, 'outside');
    await writeTree(outside, { 'keep.txt': 'keep' });
    await fsp.symlink(outside, path.join(source, 'link'), 'junction');
    await (await sweep()).background;
    await expectMoved();
    expect((await fsp.lstat(path.join(target, 'link'))).isSymbolicLink()).toBe(true);
    expect(await read(target, 'link', 'keep.txt')).toBe('keep');
  });

  it('cleans up only copies abandoned by a process that is gone', async () => {
    const outside = path.join(tmpRoot, 'outside');
    await writeTree(outside, { 'keep.txt': 'keep' });
    const abandoned = '2147483646-abcdef';
    const kept = [`${process.pid}-abcdef`, 'user-folder'];
    for (const name of [abandoned, ...kept]) await writeTree(path.join(stagingDir(), name), { 'copy/a.txt': 'a' });
    await fsp.symlink(outside, path.join(stagingDir(), abandoned, 'copy', 'link'), 'junction');
    await (await sweep()).background;
    await expectMoved();
    expect((await fsp.readdir(stagingDir())).sort()).toEqual(kept.sort());
    expect(await read(outside, 'keep.txt')).toBe('keep');
  });

  it('puts back a folder that was moved away when the process was killed', async () => {
    const day = path.basename(path.dirname(target));
    const left = `2147483646-abcdef-${day}-s1`;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await writeTree(path.join(stagingDir(), left), { 'a.txt': 'my edit' });
    await (await sweep()).background;
    expect(await read(target, 'a.txt')).toBe('my edit');
    expect(rows.get('s1')).toBe(stored(source));

    await writeTree(path.join(stagingDir(), left), { 'a.txt': 'older' });
    await (await sweep()).background;
    expect(await read(target, 'a.txt')).toBe('my edit');
    expect(await fsp.readdir(stagingDir())).toEqual([`kept-${left}`]);
  });

  it('keeps a complete folder when two processes start together', async () => {
    rows.set('s2', stored(source));
    const results = await Promise.all([sweep(), sweep()]);
    const done = await Promise.all(results.map((result) => result.background));
    await expectMoved();
    expect(rows.get('s2')).toBe(stored(target));
    expect(done[0].copied + done[1].copied).toBe(1);
    await expect(fsp.readdir(stagingDir())).resolves.toEqual([]);
  });

  it('does not replace a folder another process finished and the user then edited', async () => {
    await copyHalf(source, target);
    await (await sweep(async (src, dest) => {
      await fsp.cp(src, dest, { recursive: true });
      await writeTree(target, { 'mine.txt': 'mine' });
    })).background;
    expect(await read(target, 'mine.txt')).toBe('mine');
    expect(rows.get('s1')).toBe(stored(source));
  });
});
