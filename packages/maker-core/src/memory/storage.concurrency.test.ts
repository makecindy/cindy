import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorage } from './storage.js';
import { MemoryFts } from './fts.js';
import { MakerMemoryStore } from './store.js';
import { MemoryError } from './types.js';
import Database from 'better-sqlite3';
import type { Logger } from '../interfaces/logger.js';

let dir: string;
let storage: MemoryStorage;
const seed = { type: 'user' as const, name: 'preference', title: 'Original', description: 'Original', body: 'Original' };
const filename = 'user_preference.md';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-memory-concurrency-'));
  storage = new MemoryStorage(dir);
  await storage.write(seed);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

function pauseNextRead() {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const read = fs.readFile.bind(fs);
  vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args: Parameters<typeof fs.readFile>) => {
    const result = await read(...args);
    entered();
    await gate;
    return result;
  });
  return { started, release };
}

describe('conditional memory mutations', () => {
  it('retains the exact-body format through editor and tool updates to an imported shard', async () => {
    await storage.write({ ...seed, mode: 'update', body: '  Original\n\n', preserveBody: true });
    const imported = await storage.read(filename);
    expect(imported.frontmatter.bodyLength).toBe(imported.body.length);
    const body = '\tOriginal\n';
    const edited = await storage.update(filename, imported.frontmatter.updatedAt, { ...seed, body });
    expect(edited.body).toBe(body);
    expect(edited.frontmatter.bodyLength).toBe(body.length);
    const toolBody = '\nOriginal  ';
    await storage.write({ ...seed, mode: 'update', body: toolBody });
    const saved = await storage.read(filename);
    expect(saved.body).toBe(toolBody);
    expect(saved.frontmatter.bodyLength).toBe(toolBody.length);
  });

  it.each(['update', 'delete'] as const)('rejects stale %s after an in-flight tool write, across storage instances', async (operation) => {
    const opened = await storage.read(filename);
    const pause = pauseNextRead();
    const toolWrite = storage.write({ ...seed, mode: 'update', body: 'Teammate update' });
    await pause.started;
    const editor = new MemoryStorage(dir);
    const mutation = operation === 'update'
      ? editor.update(filename, opened.frontmatter.updatedAt, { title: 'Mine', description: 'Mine', body: 'Mine' })
      : editor.delete(filename, opened.frontmatter.updatedAt);
    const rejected = expect(mutation).rejects.toMatchObject({ code: 'version-conflict' });
    pause.release();
    await toolWrite;
    await rejected;
    expect((await storage.read(filename)).body).toBe('Teammate update');
  });

  it('keeps tool writes outside an editor version-check/write window', async () => {
    const opened = await storage.read(filename);
    const pause = pauseNextRead();
    const edit = storage.update(filename, opened.frontmatter.updatedAt, { title: 'Mine', description: 'Mine', body: 'Mine' });
    await pause.started;
    const toolWrite = storage.write({ ...seed, mode: 'update', body: 'Later teammate update' });
    pause.release();
    const [saved] = await Promise.all([edit, toolWrite]);
    expect(saved.body).toBe('Mine');
    expect((await storage.read(filename)).body).toBe('Later teammate update');
  });

  it('changes the version even when consecutive writes have the same clock time', async () => {
    const opened = await storage.read(filename);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(opened.frontmatter.updatedAt));
    await storage.write({ ...seed, mode: 'update', body: 'Changed' });
    expect((await storage.read(filename)).frontmatter.updatedAt).not.toBe(opened.frontmatter.updatedAt);
    await expect(storage.delete(filename, opened.frontmatter.updatedAt)).rejects.toMatchObject({ code: 'version-conflict' });
  });

  it('keeps the real store index and FTS synchronized after editing and deleting a legacy file', async () => {
    const legacy = 'user_user_preference.md';
    await fs.copyFile(path.join(dir, filename), path.join(dir, legacy));
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    try {
      const opened = await store.read(legacy);
      const saved = await store.update(legacy, opened.frontmatter.updatedAt, { title: 'New title', description: 'New summary', body: 'uniquememorykeyword' });
      expect(saved.body).toBe('uniquememorykeyword');
      expect(await store.search('uniquememorykeyword')).toEqual([expect.objectContaining({ filename: legacy })]);
      expect(await store.getIndex()).toContain(`[${legacy}] New title`);
      await store.delete(legacy, saved.frontmatter.updatedAt);
      expect(await store.search('uniquememorykeyword')).toEqual([]);
      expect((await store.read(filename)).body).toBe('Original');
    } finally {
      db.close();
    }
  });

  it.each(['write', 'update', 'writeRaw', 'delete'] as const)(
    'reads committed shards after the index rename fails during %s', async (operation) => {
      const db = new Database(':memory:');
      const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
      const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
      try {
        const opened = await store.read(filename);
        const changed = { ...seed, title: 'Changed', description: 'Changed', body: 'Changed' };
        const raw = await fs.readFile(path.join(dir, filename), 'utf8');
        const rename = fs.rename.bind(fs);
        vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          if (path.basename(String(to)) === 'MEMORY.md') throw new Error('index unavailable');
          await rename(from, to);
        });
        const mutations = {
          write: () => store.write({ ...changed, mode: 'update' }),
          update: () => store.update(filename, opened.frontmatter.updatedAt, changed),
          writeRaw: () => store.writeRaw(filename, raw.replaceAll('Original', 'Changed')),
          delete: () => store.delete(filename, opened.frontmatter.updatedAt),
        };
        await expect(mutations[operation]()).rejects.toThrow('index unavailable');
        expect((await store.list()).map((r) => r.body)).toEqual(operation === 'delete' ? [] : ['Changed']);
        const index = await store.getIndex();
        expect.soft(index).not.toContain('Original');
        expect.soft(await store.search('Original')).toEqual([]);
        if (operation !== 'delete') {
          expect(index).toContain(`[${filename}] Changed`);
          expect(await store.search('Changed')).toMatchObject([{ filename }]);
        } else {
          expect(index).not.toContain(filename);
        }
      } finally {
        db.close();
      }
    },
  );

  it.each(['upsert', 'delete'] as const)('repairs search after an FTS %s failure with a current markdown index', async (operation) => {
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    try {
      await store.init();
      const fault = vi.spyOn(MemoryFts.prototype, operation).mockImplementationOnce(() => {
        throw new MemoryError('io-error', 'fts unavailable');
      });
      if (operation === 'delete') await store.delete(filename);
      else await store.write({ ...seed, mode: 'update', title: 'Changed', description: 'Changed', body: 'Changed' });
      expect(fault).toHaveBeenCalledOnce();
      expect(await store.getIndex()).not.toContain('Original');
      expect(await store.search('Original')).toEqual([]);
      if (operation === 'upsert') expect(await store.search('Changed')).toMatchObject([{ filename }]);
    } finally {
      db.close();
    }
  });

  it.each([false, true])('keeps unrelated hits during a read-only FTS deletion (nativeFileEdits=%s)', async (nativeFileEdits) => {
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger, nativeFileEdits });
    try {
      await store.write({ ...seed, name: 'other', title: 'Other', description: 'Other', body: 'apple' });
      db.pragma('query_only = ON');
      await store.delete(filename);
      expect(await store.search('apple')).toMatchObject([{ filename: 'user_other.md' }]);
      expect(await store.search('Original')).toEqual([]);
      db.pragma('query_only = OFF');
      expect(await store.search('Original')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('warns once per read-only FTS outage while retrying every search', async () => {
    const db = new Database(':memory:');
    const warn = vi.fn();
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger, nativeFileEdits: true });
    try {
      await store.init();
      const rebuild = vi.spyOn(MemoryFts.prototype, 'rebuild');
      for (const outage of [1, 2]) {
        await store.write({ ...seed, mode: 'update', body: `apple${outage}` });
        db.pragma('query_only = ON');
        rebuild.mockClear();
        for (let i = 0; i < 4; i++) {
          expect(await store.search('Original')).toMatchObject([{ filename }]);
        }
        expect(rebuild).toHaveBeenCalledTimes(4);
        expect(warn).toHaveBeenCalledTimes(outage);
        db.pragma('query_only = OFF');
        expect(await store.search('Original')).toMatchObject([{ filename }]);
        expect(rebuild).toHaveBeenCalledTimes(5);
      }
    } finally {
      db.close();
    }
  });

  it('retries a native edit when only the incremental FTS upsert fails', async () => {
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger, nativeFileEdits: true });
    try {
      expect(await store.search('Original')).toMatchObject([{ filename }]);
      await fs.writeFile(path.join(dir, filename), 'replacement');
      vi.spyOn(MemoryFts.prototype, 'upsert').mockImplementationOnce(() => {
        throw new MemoryError('io-error', 'fts unavailable');
      });
      expect(await store.search('replacement')).toMatchObject([{ filename }]);
      expect(await store.search('Original')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('does not return an old snippet after a body edit while FTS is read-only', async () => {
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    try {
      await store.write({ ...seed, mode: 'update', body: 'obsolete' });
      db.pragma('query_only = ON');
      await store.write({ ...seed, mode: 'update', body: 'replacement' });
      expect(await store.search('obsolete')).toEqual([]);
      db.pragma('query_only = OFF');
      expect(await store.search('replacement')).toMatchObject([{ filename }]);
    } finally {
      db.close();
    }
  });

  it('repairs search after clearing all shards while FTS is read-only', async () => {
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    try {
      await store.init();
      db.pragma('query_only = ON');
      expect(await store.resetAll()).toEqual({ removedCount: 1 });
      db.pragma('query_only = OFF');
      expect(await store.search('Original')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('repairs a held FTS index again when an ordinary deletion lands during the repair', async () => {
    const db = new Database(':memory:');
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    try {
      const opened = await store.read(filename);
      const held = await store.update(filename, opened.frontmatter.updatedAt, { title: 'Held', description: 'Held', body: 'heldkeyword' }, () => false);
      const paused = pauseNextRead();
      const repairing = store.search('heldkeyword');
      await paused.started;
      await store.delete(filename, held.frontmatter.updatedAt);
      paused.release();
      expect(await repairing).toEqual([]);
      expect(await store.search('heldkeyword')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('releases the queue after a rejected mutation', async () => {
    await expect(storage.update(filename, 'stale', seed)).rejects.toMatchObject({ code: 'version-conflict' });
    await storage.write({ ...seed, mode: 'update', body: 'Recovered' });
    expect((await storage.read(filename)).body).toBe('Recovered');
  });
});

describe('replacing memory files under Windows rename semantics', () => {
  function windowsRename(lockedOnce: Set<string> = new Set()) {
    const rename = fs.rename.bind(fs);
    const inFlight = new Set<string>();
    return vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      const target = path.resolve(String(to));
      const locked = lockedOnce.delete(target);
      if (locked || inFlight.has(target)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}'`), { code: 'EPERM' });
      }
      inFlight.add(target);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        await rename(from, to);
      } finally {
        inFlight.delete(target);
      }
    });
  }

  it('opens two stores on the same folder at once without overlapping replacements', async () => {
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const dbs = [new Database(':memory:'), new Database(':memory:')];
    const rename = windowsRename();
    try {
      const stores = dbs.map((db) => new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger }));
      await Promise.all(stores.map((store) => store.init()));
      for (const store of stores) expect(await store.getIndex()).toContain(`[${filename}] Original`);
      expect(rename.mock.settledResults.filter((r) => r.type === 'rejected')).toEqual([]);
    } finally {
      for (const db of dbs) db.close();
    }
  });

  it('saves a memory when its file is briefly locked by another program', async () => {
    windowsRename(new Set([path.resolve(dir, filename)]));
    await storage.write({ ...seed, mode: 'update', body: 'Saved through a lock' });
    expect((await storage.read(filename)).body).toBe('Saved through a lock');
  });

  it('does not replace the old account memory when the account switches while waiting out a lock', async () => {
    let switched = false;
    const guarded = new MemoryStorage(dir, undefined, () => {
      if (switched) throw new MemoryError('not-ready', 'owner scope changed');
    });
    windowsRename().mockImplementationOnce(async () => {
      switched = true;
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });
    await expect(guarded.write({ ...seed, mode: 'update', body: 'Written for the old account' }))
      .rejects.toMatchObject({ code: 'not-ready' });
    expect((await storage.read(filename)).body).toBe('Original');
    expect((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

// symlink-platform-skip: Windows creates file symbolic links only with Developer Mode or administrator rights.
describe.skipIf(process.platform === 'win32')('links in the memory folder', () => {
  it('never writes through a link and never reads one as a memory', async () => {
    const outside = path.join(dir, '..', `${path.basename(dir)}-outside.txt`);
    await fs.writeFile(outside, 'not a memory', 'utf8');
    try {
      await fs.rm(path.join(dir, filename));
      await fs.symlink(outside, path.join(dir, filename));
      await fs.rm(path.join(dir, 'MEMORY.md'));
      await fs.symlink(outside, path.join(dir, 'MEMORY.md'));
      expect(await storage.list()).toEqual([]);

      await storage.write({ ...seed, body: 'Rewritten' });
      expect(await fs.readFile(outside, 'utf8')).toBe('not a memory');
      expect((await fs.lstat(path.join(dir, filename))).isSymbolicLink()).toBe(false);
      expect((await fs.lstat(path.join(dir, 'MEMORY.md'))).isSymbolicLink()).toBe(false);
      expect((await storage.read(filename)).body).toBe('Rewritten');
    } finally {
      await fs.rm(outside, { force: true });
    }
  });
});
