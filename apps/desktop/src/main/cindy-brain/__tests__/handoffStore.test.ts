import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsAsync from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHandoffFolderReceipts, verifiedHandoffDirectory } from '../handoffFolder';
import { GhostHandoffQuotaError, GhostHandoffStore } from '../handoffStore';
import { GHOST_HANDOFF_TTL_MS } from '../../../shared/ghost';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-handoff-store-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
let roots = 0;
const canCreateSymlink = (() => {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-handoff-store-symlink-probe-'));
  const target = path.join(probeRoot, 'target');
  const link = path.join(probeRoot, 'link');
  try {
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
})();
function store(now: { value: number }, quota?: { files: number; bytes: number }) {
  const root = path.join(temp, `root-${++roots}`);
  return { root, store: new GhostHandoffStore({ root: () => root, now: () => now.value, quota }) };
}
const bytes = (text: string) => new TextEncoder().encode(text);

describe('handoff folder receipts', () => {
  function fixture(key: (id: string) => string | null = id => id === 'art' ? id : null) {
    const dir = fs.mkdtempSync(path.join(temp, 'profiles-'));
    const profile = (name: string) => path.join(dir, name, 'owners', 'synthetic', 'ghost-handoff');
    let root = profile('desktop');
    let owner: string | null = 'synthetic:1', hostReady = true;
    let now = Date.now();
    const document = {}, opened: string[] = [];
    const store = new GhostHandoffStore({ root: () => root, now: () => now });
    const receipts = createHandoffFolderReceipts({ store: () => store, localOwner: () => owner,
      owner: () => hostReady ? owner : null, key, open: async p => { opened.push(p); return ''; } });
    const list = () => receipts.list(document, 'art', () => 'art');
    const add = (name: string, at = root) => store.import('art', [{ name, bytes: bytes(name) }], () => {}, at);
    return { dir, profile, document, opened, receipts, list, add, expire: () => { now += GHOST_HANDOFF_TTL_MS; },
      loseHost: () => { hostReady = false; }, loseOwner: () => { owner = null; },
      switchRoot: () => { root = profile('host'); }, switchOwner: () => { owner = 'synthetic:2'; } };
  }

  it('matches two physical profiles and delivers the path spelling used by the list', async () => {
    const f = fixture(), a = f.profile('desktop'), b = f.profile('host');
    await f.add('a.csv');
    const { files, source } = await f.list();
    expect(files.map(file => file.name)).toEqual(['a.csv']);
    const locate = (root: string, open = false) => f.receipts.folder(f.document, 'art', source, open,
      async (key, identity) => verifiedHandoffDirectory(root, key, identity));
    expect(await locate(b, true)).toBeNull();
    await f.add('b.csv', b);
    expect(await locate(b, true)).toBeNull();
    expect(f.opened).toEqual([]);
    const alias = f.dir + '-alias';
    fs.symlinkSync(f.dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const same = path.join(alias, 'desktop', 'owners', 'synthetic', 'ghost-handoff');
    expect(await locate(same, true)).toBe(path.join(a, 'art'));
    expect(f.opened).toEqual([path.join(a, 'art')]);
    expect(await f.receipts.folder({}, 'art', source, true)).toBeNull();
    expect(await f.receipts.folder(f.document, 'art', source + '-changed', true)).toBeNull();
    await f.list();
    expect(await locate(a, true)).toBeNull();
    expect(f.opened).toHaveLength(1);
  });

  it.each(['owner', 'profile', 'directory', 'document'] as const)('rechecks %s after Host confirmation at native dispatch', async change => {
    const f = fixture(), root = f.profile('desktop');
    fs.mkdirSync(path.join(root, 'art'), { recursive: true });
    const { source, files } = await f.list();
    expect(files).toEqual([]);
    expect(await f.receipts.folder(f.document, 'art', source, false)).toBe(path.join(root, 'art'));
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const opening = f.receipts.folder(f.document, 'art', source, true, async (key, identity) => {
      const reply = verifiedHandoffDirectory(root, key, identity);
      await barrier;
      return reply;
    });
    if (change === 'owner') f.switchOwner();
    if (change === 'profile') {
      await f.add('different.csv', f.profile('host'));
      f.switchRoot();
    }
    if (change === 'directory') {
      fs.renameSync(path.join(root, 'art'), path.join(root, 'old'));
      fs.mkdirSync(path.join(root, 'art'));
    }
    if (change === 'document') f.receipts.revoke(f.document);
    release();
    expect(await opening).toBeNull();
    expect(f.opened).toEqual([]);
  });

  it('revokes in-flight opens even when the next refresh fails during preparation', async () => {
    let ready = true;
    const f = fixture(id => ready ? id : null);
    await f.add('a.csv');
    for (const fails of [false, true]) {
      const { source } = await f.list();
      let resume!: (ok: boolean) => void;
      const opening = f.receipts.folder(f.document, 'art', source, true, () => new Promise(r => { resume = r; }));
      ready = !fails;
      if (fails) await expect(f.receipts.list(f.document, 'art', () => { throw Error('unavailable'); })).rejects.toThrow('unavailable');
      else await f.list();
      ready = true;
      resume(true);
      await opening;
      expect(f.opened).toEqual([]);
    }
  });

  it('delivers files without a folder receipt when only the Host is unavailable', async () => {
    const f = fixture();
    await f.add('a.csv');
    f.loseHost();
    expect(await f.list()).toMatchObject({ files: [{ name: 'a.csv' }], source: null });
  });

  it('rejects an in-flight list when its document is revoked', async () => {
    const f = fixture();
    await f.add('a.csv');
    f.loseHost();
    const pending = f.list();
    f.receipts.revoke(f.document);
    await expect(pending).rejects.toThrow('Handoff list context changed');
  });

  it('rejects an in-flight list when the local owner becomes unavailable', async () => {
    const f = fixture();
    await f.add('a.csv');
    f.loseHost();
    const pending = f.list();
    f.loseOwner();
    await expect(pending).rejects.toThrow('Handoff list context changed');
  });

  it('rejects a list started without a verifiable local owner', async () => {
    const f = fixture();
    await f.add('a.csv');
    f.loseHost();
    f.loseOwner();
    await expect(f.list()).rejects.toThrow('Handoff list owner unavailable');
  });

  it('leaves disk evidence intact for missing, linked and foreign-owner directories', async () => {
    const f = fixture(), root = f.profile('desktop');
    await f.add('a.csv');
    const { source } = await f.list();
    const foreign = path.join(path.dirname(path.dirname(root)), 'other', 'ghost-handoff');
    await f.add('b.csv', foreign);
    const broken = path.join(root, 'art', '00000000-0000-4000-8000-000000000001');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, '.cindy-handoff.json'), '{');
    f.expire();
    const snapshot = () => fs.readdirSync(f.dir, { recursive: true, encoding: 'utf8' }).sort().map(rel => {
      const file = path.join(f.dir, rel), stat = fs.lstatSync(file, { bigint: true });
      return [rel, stat.mtimeNs, stat.isFile() ? fs.readFileSync(file).toString('hex') : null];
    });
    const before = snapshot();
    for (const at of [root, foreign, f.profile('missing')]) {
      const folder = await f.receipts.folder(f.document, 'art', source, false,
        async (key, identity) => verifiedHandoffDirectory(at, key, identity));
      expect(folder).toBe(at === root ? path.join(root, 'art') : null);
    }
    expect(snapshot()).toEqual(before);
    for (const target of [path.join(root, 'art'), root]) {
      fs.renameSync(target, target + '-saved');
      fs.symlinkSync(target + '-saved', target, process.platform === 'win32' ? 'junction' : 'dir');
      expect(await f.receipts.folder(f.document, 'art', source, true)).toBeNull();
      fs.unlinkSync(target);
      fs.renameSync(target + '-saved', target);
    }
    expect(f.opened).toHaveLength(0);
  });
});

describe('GhostHandoffStore', () => {

  function entryDir(root: string, instance: string, ref: string) {
    return path.join(root, instance, ref.slice('handoff:'.length));
  }

  it.each(['list', 'open'].flatMap(operation => ['EIO', 'EBUSY', 'EPERM'].map(code => [operation, code])))(
    'preserves the payload directory when %s encounters %s', async (operation, code) => {
      const { root, store: s } = store({ value: 1_000 });
      const [a, b] = await s.import('art', [{ name: 'a.csv', bytes: bytes('one') }, { name: 'b.csv', bytes: bytes('two') }], () => {});
      const dir = entryDir(root, 'art', a!.ref);
      const blob = path.join(dir, 'a.csv');
      const metadata = path.join(dir, '.cindy-handoff.json');
      const original = fs.readFileSync(metadata);
      const stat = fsAsync.lstat.bind(fsAsync);
      const rename = vi.spyOn(fsAsync, 'rename');
      let faulted = false;
      const probe = vi.spyOn(fsAsync, 'lstat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
        if (!faulted && String(file) === blob) {
          faulted = true;
          throw Object.assign(new Error(code), { code });
        }
        return stat(file, options);
      }) as typeof fsAsync.lstat);
      try {
        if (operation === 'list') expect(await s.list('art')).toEqual([b]);
        else expect(await s.open('art', a!.ref)).toBeNull();
        expect(faulted).toBe(true);
        expect(rename).not.toHaveBeenCalled();
        expect(fs.readFileSync(blob, 'utf8')).toBe('one');
        expect(fs.readFileSync(metadata)).toEqual(original);
      } finally {
        probe.mockRestore();
        rename.mockRestore();
      }
      expect(await s.list('art')).toEqual(expect.arrayContaining([a, b]));
      const reopened = await s.open('art', a!.ref);
      try {
        expect(reopened?.info).toEqual(a);
        expect(await reopened?.file.readFile('utf8')).toBe('one');
      } finally {
        await reopened?.file.close();
      }
    },
  );

  it.each(['import', 'sweep'])('keeps an unreadable entry during %s with a full quota', async operation => {
    const { root, store: s } = store({ value: 1_000 }, { files: 2, bytes: 8 });
    const [a, b] = await s.import('art', [{ name: 'a.csv', bytes: bytes('one') }, { name: 'b.csv', bytes: bytes('two') }], () => {});
    const dir = entryDir(root, 'art', a!.ref);
    const metadata = path.join(dir, '.cindy-handoff.json');
    const open = fsAsync.open.bind(fsAsync);
    let faulted = false;
    const probe = vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
      if (!faulted && String(file) === metadata) {
        faulted = true;
        throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      }
      return open(file, ...options);
    });
    try {
      if (operation === 'sweep') await s.sweep();
      else await expect(s.import('art', [{ name: 'extra.csv', bytes: bytes('x') }], () => {})).rejects.toThrow();
      expect(faulted).toBe(true);
      expect(fs.existsSync(metadata)).toBe(true);
      expect(fs.readdirSync(path.join(root, 'art', '.tmp'))).toEqual([]);
    } finally {
      probe.mockRestore();
    }
    expect(await s.list('art')).toEqual(expect.arrayContaining([a, b]));
    expect(await s.list('art')).toHaveLength(2);
  });

  it('keeps unexplained access errors out of cleanup and sweeps other expired entries', async () => {
    const now = { value: 1_000 };
    const { root, store: s } = store(now);
    const [b] = await s.import('B', [{ name: 'b.csv', bytes: bytes('old') }], () => {});
    now.value = b!.expiresAt;
    const [a] = await s.import('A', [{ name: 'a.csv', bytes: bytes('live') }], () => {});
    const aDir = entryDir(root, 'A', a!.ref);
    const bDir = entryDir(root, 'B', b!.ref);
    const meta = path.join(aDir, '.cindy-handoff.json');
    const original = fs.readFileSync(meta);
    const open = fsAsync.open.bind(fsAsync);
    const probe = vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
      if (String(file) === meta) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return open(file, ...options);
    });
    try {
      const assertCurrent = () => {};
      const assertWritable = vi.fn();
      expect(await s.list('A', root, { assertCurrent })).toEqual([]);
      expect(await s.list('B', root, { assertCurrent })).toEqual([]);
      expect(fs.existsSync(bDir)).toBe(true);
      expect(fs.readFileSync(meta)).toEqual(original);
      expect(await s.list('A', root, { assertCurrent, assertWritable })).toEqual([]);
      expect(assertWritable).not.toHaveBeenCalled();
      await s.sweep();
      expect(fs.readFileSync(meta)).toEqual(original);
      expect(fs.readFileSync(path.join(aDir, 'a.csv'), 'utf8')).toBe('live');
      expect(fs.existsSync(bDir)).toBe(false);
    } finally {
      probe.mockRestore();
    }
    expect(await s.list('A')).toEqual([a]);
    expect(await s.list('B')).toEqual([]);
  });

  describe('invalid layouts and unreadable entries', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function single(quota = { files: 1, bytes: 8 }) {
      const now = { value: 1_000 };
      const { root, store: s } = store(now, quota);
      const [info] = await s.import('art', [{ name: 'a.csv', bytes: bytes('one') }], () => {});
      const dir = entryDir(root, 'art', info!.ref);
      const metadata = path.join(dir, '.cindy-handoff.json');
      const blob = path.join(dir, 'a.csv');
      const next = () => s.import('art', [{ name: 'next.csv', bytes: bytes('two') }], () => {});
      return { now, s, info: info!, dir, metadata, blob, next };
    }

    async function expectReadableAgain(f: Awaited<ReturnType<typeof single>>) {
      vi.restoreAllMocks();
      expect(await f.s.list('art')).toEqual([f.info]);
      const reopened = await f.s.open('art', f.info.ref);
      try {
        expect(await reopened?.file.readFile('utf8')).toBe('one');
      } finally {
        await reopened?.file.close();
      }
    }

    async function expectKept(f: Awaited<ReturnType<typeof single>>, code: object) {
      const original = fs.readFileSync(f.metadata);
      const rename = vi.spyOn(fsAsync, 'rename');
      expect(await f.s.list('art')).toEqual([]);
      expect(await f.s.open('art', f.info.ref)).toBeNull();
      expect(rename).not.toHaveBeenCalled();
      await expect(f.next()).rejects.toMatchObject(code);
      await f.s.sweep();
      expect(fs.readFileSync(f.metadata)).toEqual(original);
      expect(fs.readFileSync(f.blob, 'utf8')).toBe('one');
      await expectReadableAgain(f);
    }

    function outsideFile(content: string | Buffer) {
      const file = path.join(temp, `outside-${++roots}`);
      fs.writeFileSync(file, content);
      return file;
    }

    describe.each(['before expiry', 'at expiry'])('metadata layout %s', (moment) => {
      const age = (f: Awaited<ReturnType<typeof single>>) => {
        if (moment === 'at expiry') f.now.value = f.info.expiresAt;
      };

      it('removes an entry whose metadata is a directory and imports again', async () => {
        const f = await single();
        fs.rmSync(f.metadata);
        fs.mkdirSync(f.metadata);
        fs.writeFileSync(path.join(f.metadata, 'inside'), 'x');
        age(f);
        expect(await f.next()).toHaveLength(1);
        expect(fs.existsSync(f.dir)).toBe(false);
      });

      it.skipIf(!canCreateSymlink)('removes only the link when metadata is a symbolic link', async () => {
        const f = await single();
        const content = fs.readFileSync(f.metadata);
        const target = outsideFile(content);
        fs.rmSync(f.metadata);
        fs.symlinkSync(target, f.metadata);
        age(f);
        expect(await f.next()).toHaveLength(1);
        expect(fs.existsSync(f.dir)).toBe(false);
        expect(fs.readFileSync(target)).toEqual(content);
      });
    });

    it.skipIf(process.platform === 'win32')('removes an entry whose metadata is a FIFO without opening it', async () => {
      const f = await single();
      fs.rmSync(f.metadata);
      execFileSync('mkfifo', [f.metadata]);
      const open = fsAsync.open.bind(fsAsync);
      const probe = vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
        if (String(file) === f.metadata) throw new Error('metadata FIFO opened');
        return open(file, ...options);
      });
      expect(await f.next()).toHaveLength(1);
      expect(probe.mock.calls.filter(([file]) => String(file) === f.metadata)).toEqual([]);
      expect(fs.existsSync(f.dir)).toBe(false);
    });

    it('still removes an entry whose metadata is not valid JSON', async () => {
      const f = await single();
      fs.writeFileSync(f.metadata, '{');
      expect(await f.next()).toHaveLength(1);
      expect(fs.existsSync(f.dir)).toBe(false);
    });

    it.each([
      ['sha256', { toString: null }],
      ['sha256', { toString: null, valueOf: null }],
      ['version', { valueOf: null }],
      ['id', { toString: null }],
      ['name', { toString: null }],
      ['file', { toString: null }],
      ['mimeType', { toString: null }],
      ['size', { valueOf: null }],
      ['createdAt', { valueOf: null }],
      ['lastUsedAt', { valueOf: null }],
      ['expiresAt', { valueOf: null }],
    ] as const)('removes an entry whose metadata %s is a malformed object and imports again', async (field, malformed) => {
      const f = await single();
      const parsed = JSON.parse(fs.readFileSync(f.metadata, 'utf8')) as Record<string, unknown>;
      parsed[field] = malformed;
      fs.writeFileSync(f.metadata, JSON.stringify(parsed));
      expect(await f.next()).toHaveLength(1);
      expect(fs.existsSync(f.dir)).toBe(false);
    });

    it.each(['EACCES', 'EIO', 'UNKNOWN'])('rejects quota scan and import with a path-free controlled error on %s', async (code) => {
      const f = await single();
      const rawError = Object.assign(new Error(`${code}: unreadable path '${f.metadata}'`), {
        code,
        path: f.metadata,
      });
      const open = fsAsync.open.bind(fsAsync);
      vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
        if (String(file) === f.metadata) throw rawError;
        return open(file, ...options);
      });

      const caughtQuota = await f.s.assertQuota('art', [1]).catch((err: unknown) => err);
      expect(caughtQuota).toBeInstanceOf(Error);
      expect(caughtQuota).not.toBeInstanceOf(GhostHandoffQuotaError);
      expect((caughtQuota as Error).message).toBe('handoff storage unreadable');
      expect((caughtQuota as Error).message).not.toContain(f.metadata);
      expect((caughtQuota as Error).message).not.toContain(f.dir);
      expect((caughtQuota as Error).message).not.toContain(path.dirname(f.dir));
      expect((caughtQuota as NodeJS.ErrnoException).code).toBe(code);
      expect((caughtQuota as Error & { cause?: unknown }).cause).toBe(rawError);

      const caughtImport = await f.next().catch((err: unknown) => err);
      expect(caughtImport).toBeInstanceOf(Error);
      expect(caughtImport).not.toBeInstanceOf(GhostHandoffQuotaError);
      expect((caughtImport as Error).message).toBe('handoff storage unreadable');
      expect((caughtImport as Error).message).not.toContain(f.metadata);
      expect((caughtImport as Error).message).not.toContain(f.dir);
      expect((caughtImport as NodeJS.ErrnoException).code).toBe(code);
      expect((caughtImport as Error & { cause?: unknown }).cause).toBe(rawError);
      expect(fs.existsSync(f.dir)).toBe(true);
    });

    it.each([
      ['syscall-only', (metaPath: string) => Object.assign(new Error(`open failed on '${metaPath}'`), { syscall: 'open' })],
      ['path-only', (metaPath: string) => Object.assign(new Error(`failed on '${metaPath}'`), { path: metaPath })],
    ] as const)('rejects quota scan and import with a path-free controlled error on %s fs errors', async (_label, makeError) => {
      const f = await single();
      const rawError = makeError(f.metadata);
      const open = fsAsync.open.bind(fsAsync);
      vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
        if (String(file) === f.metadata) throw rawError;
        return open(file, ...options);
      });

      const caughtQuota = await f.s.assertQuota('art', [1]).catch((err: unknown) => err);
      expect(caughtQuota).toBeInstanceOf(Error);
      expect(caughtQuota).not.toBeInstanceOf(GhostHandoffQuotaError);
      expect((caughtQuota as Error).message).toBe('handoff storage unreadable');
      expect((caughtQuota as Error).message).not.toContain(f.metadata);
      expect((caughtQuota as Error).message).not.toContain(f.dir);
      expect((caughtQuota as NodeJS.ErrnoException).code).toBeUndefined();
      expect((caughtQuota as Error & { cause?: unknown }).cause).toBe(rawError);

      const caughtImport = await f.next().catch((err: unknown) => err);
      expect(caughtImport).toBeInstanceOf(Error);
      expect(caughtImport).not.toBeInstanceOf(GhostHandoffQuotaError);
      expect((caughtImport as Error).message).toBe('handoff storage unreadable');
      expect((caughtImport as Error).message).not.toContain(f.metadata);
      expect((caughtImport as Error).message).not.toContain(f.dir);
      expect((caughtImport as NodeJS.ErrnoException).code).toBeUndefined();
      expect((caughtImport as Error & { cause?: unknown }).cause).toBe(rawError);
      expect(fs.existsSync(f.dir)).toBe(true);
    });

    it('rethrows non-filesystem errors from assertQuota without wrapping', async () => {
      const f = await single();
      const authError = new Error('authorization changed');
      vi.spyOn(fsAsync, 'readdir').mockRejectedValueOnce(authError);
      await expect(f.s.assertQuota('art', [1])).rejects.toBe(authError);
    });

    it.each(['EIO', 'EBUSY', 'EACCES', 'EPERM', 'EMFILE'])('keeps the entry when checking the metadata type fails with %s', async (code) => {
      const f = await single();
      const lstat = fsAsync.lstat.bind(fsAsync);
      vi.spyOn(fsAsync, 'lstat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
        if (String(file) === f.metadata) throw Object.assign(new Error(code), { code });
        return lstat(file, options);
      }) as typeof fsAsync.lstat);
      await expectKept(f, { code });
    });

    it.each(['EIO', 'EBUSY', 'EACCES', 'EPERM', 'EMFILE'])('keeps the entry when opening regular metadata fails with %s', async (code) => {
      const f = await single();
      const open = fsAsync.open.bind(fsAsync);
      vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
        if (String(file) === f.metadata) throw Object.assign(new Error(code), { code });
        return open(file, ...options);
      });
      await expectKept(f, { code });
    });

    it.each(['EISDIR', 'ELOOP', 'ENOTDIR'])('removes the entry and imports again when metadata is replaced between lstat and open with %s', async (code) => {
      const f = await single();
      const lstat = fsAsync.lstat.bind(fsAsync);
      let lstatHits = 0;
      vi.spyOn(fsAsync, 'lstat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
        if (String(file) === f.metadata) lstatHits += 1;
        return lstat(file, options);
      }) as typeof fsAsync.lstat);
      const open = fsAsync.open.bind(fsAsync);
      vi.spyOn(fsAsync, 'open').mockImplementation(async (file, ...options) => {
        if (String(file) === f.metadata) throw Object.assign(new Error(code), { code });
        return open(file, ...options);
      });
      expect(await f.next()).toHaveLength(1);
      expect(lstatHits).toBeGreaterThan(0);
      expect(fs.existsSync(f.dir)).toBe(false);
    });

    it('removes the entry when metadata lstat fails with ENOTDIR after the entry directory turns into a file', async () => {
      const f = await single();
      const lstat = fsAsync.lstat.bind(fsAsync);
      let replaced = false;
      vi.spyOn(fsAsync, 'lstat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
        if (String(file) === f.metadata && !replaced) {
          replaced = true;
          fs.rmSync(f.dir, { recursive: true });
          fs.writeFileSync(f.dir, 'not a directory');
          throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
        }
        return lstat(file, options);
      }) as typeof fsAsync.lstat);
      expect(await f.next()).toHaveLength(1);
      expect(replaced).toBe(true);
      expect(fs.existsSync(f.dir)).toBe(false);
    });

    const attachmentKinds = canCreateSymlink ? ['directory', 'symbolic link'] : ['directory'];

    it.each(attachmentKinds)('removes an entry whose attachment is a %s', async (kind) => {
      const f = await single();
      const target = outsideFile('one');
      fs.rmSync(f.blob);
      if (kind === 'directory') fs.mkdirSync(f.blob);
      else fs.symlinkSync(target, f.blob);
      expect(await f.next()).toHaveLength(1);
      expect(fs.existsSync(f.dir)).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('one');
    });
  });

  it('expires exactly at seven days and removes the copy on access', async () => {
    const now = { value: 1_000 };
    const { root, store: s } = store(now);
    const [file] = await s.import('art', [{ name: 'a.csv', bytes: bytes('a,b') }], () => {});
    expect(file).toMatchObject({ name: 'a.csv', size: 3, mimeType: 'text/csv; charset=utf-8', expiresAt: 1_000 + GHOST_HANDOFF_TTL_MS });

    now.value = file!.expiresAt - 1;
    const live = await s.open('art', file!.ref);
    expect(await live!.file.readFile({ encoding: 'utf8' })).toBe('a,b');
    await live!.file.close();

    now.value = file!.expiresAt;
    expect(await s.open('art', file!.ref)).toBeNull();
    expect(await s.list('art')).toEqual([]);
    expect(fs.readdirSync(path.join(root, 'art')).filter((name) => name !== '.tmp')).toEqual([]);
  });

  it('sweeps stale staging and unreadable entries but keeps complete copies', async () => {
    const now = { value: Date.now() };
    const { root, store: s } = store(now);
    const [kept] = await s.import('art', [{ name: 'kept.csv', bytes: bytes('1') }], () => {});
    const staging = path.join(root, 'art', '.tmp', '11111111-1111-4111-8111-111111111111');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'kept.csv'), 'partial');
    const old = new Date(now.value - 2 * 60 * 60_000);
    fs.utimesSync(staging, old, old);
    const metaless = path.join(root, 'art', '22222222-2222-4222-8222-222222222222');
    fs.mkdirSync(metaless);
    fs.writeFileSync(path.join(metaless, 'orphan.csv'), 'orphan');

    await s.sweep();

    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(metaless)).toBe(false);
    expect((await s.list('art')).map((file) => file.ref)).toEqual([kept!.ref]);
  });

  it('removes the staging directory of a batch that fails before publishing', async () => {
    const { root, store: s } = store({ value: Date.now() });
    let checks = 0;
    await expect(s.import('art', [{ name: 'a.csv', bytes: bytes('x') }], () => {
      if (++checks === 2) throw new Error('authorization changed');
    })).rejects.toThrow('authorization changed');
    expect(fs.readdirSync(path.join(root, 'art', '.tmp'))).toEqual([]);
    expect(await s.list('art')).toEqual([]);
  });

  it('stores each copy under a readable portable name next to hidden metadata', async () => {
    const { root, store: s } = store({ value: Date.now() });
    const long = '季度销售数据汇总'.repeat(10) + '.xlsx';
    const reservedLong = 'CON.' + 'a'.repeat(56) + '.csv';
    const names = [long, 'CON.csv', 'report..', '???.csv', 'a:b.tsv', reservedLong, 'COM¹.csv'];
    const files = await s.import('art', names.map((name) => ({ name, bytes: bytes(name) })), () => {});
    const onDisk = files.map((file) => {
      const dir = path.join(root, 'art', file.ref.slice('handoff:'.length));
      return fs.readdirSync(dir).filter((entry) => entry !== '.cindy-handoff.json');
    });

    expect(onDisk).toEqual([
      ['季度销售数据汇总'.repeat(10).slice(0, 59) + '.xlsx'],
      ['_CON.csv'], ['report'], ['file.csv'], ['ab.tsv'], ['_CON.' + 'a'.repeat(55) + '.csv'], ['_COM¹.csv'],
    ]);
    expect(files.map((file) => file.name)).toEqual(names);
    expect((await s.list('art')).map((file) => file.name).sort()).toEqual([...names].sort());
    const opened = await s.open('art', files[0]!.ref);
    expect(await opened!.file.readFile({ encoding: 'utf8' })).toBe(long);
    await opened!.file.close();
    expect(await s.folder('art')).toBe(path.join(root, 'art'));
    expect(await s.folder('other')).toBeNull();
  });

  it('drops an entry whose file was renamed or deleted in the folder', async () => {
    const { root, store: s } = store({ value: Date.now() }, { files: 2, bytes: 1024 });
    const [renamed, deleted] = await s.import('art', [{ name: 'a.csv', bytes: bytes('1') }, { name: 'b.csv', bytes: bytes('2') }], () => {});
    const dir = (ref: string) => path.join(root, 'art', ref.slice('handoff:'.length));
    fs.renameSync(path.join(dir(renamed!.ref), 'a.csv'), path.join(dir(renamed!.ref), 'a-edited.csv'));
    fs.rmSync(path.join(dir(deleted!.ref), 'b.csv'));

    expect(await s.list('art')).toEqual([]);
    expect(fs.existsSync(dir(renamed!.ref))).toBe(false);
    await expect(s.import('art', [{ name: 'c.csv', bytes: bytes('3') }], () => {})).resolves.toHaveLength(1);
  });

  it('renews on use at most once an hour and never on listing', async () => {
    const now = { value: 0 };
    const { store: s } = store(now);
    const [file] = await s.import('art', [{ name: 'a.csv', bytes: bytes('1') }], () => {});
    const expiry = async () => (await s.list('art'))[0]?.expiresAt;
    now.value = 30 * 60_000;
    await s.touch('art', [file!.ref]);
    expect(await expiry()).toBe(GHOST_HANDOFF_TTL_MS);
    now.value = 60 * 60_000;
    await s.touch('art', [file!.ref]);
    now.value = 90 * 60_000;
    await s.touch('art', [file!.ref]);
    await s.list('art');
    expect(await expiry()).toBe(60 * 60_000 + GHOST_HANDOFF_TTL_MS);
  });

  it('skips renewal during a delete or a source change', async () => {
    const now = { value: 0 };
    const { root, store: s } = store(now);
    const [gone, kept] = await s.import('art', [{ name: 'a.csv', bytes: bytes('1') }, { name: 'b.csv', bytes: bytes('2') }], () => {});
    now.value = 2 * 60 * 60_000;
    await Promise.all([s.delete('art', gone!.ref), s.touch('art', [gone!.ref])]);
    expect(fs.existsSync(path.join(root, 'art', gone!.ref.slice('handoff:'.length)))).toBe(false);
    const unblock = s.blockForRelocation(['art']);
    await expect(s.touch('art', [kept!.ref])).resolves.toBeUndefined();
    unblock();
    expect((await s.list('art')).map((file) => [file.name, file.expiresAt])).toEqual([['b.csv', GHOST_HANDOFF_TTL_MS]]);
    expect(s.isBusy('art')).toBe(false);
  });

  it('does not recheck the write lease after committing a deletion', async () => {
    const { root, store: handoffStore } = store({ value: Date.now() });
    const [file] = await handoffStore.import('art', [{ name: 'a.csv', bytes: bytes('1') }], () => {});
    const directory = path.join(root, 'art');
    const entry = path.join(directory, file!.ref.slice('handoff:'.length));
    await expect(handoffStore.delete('art', file!.ref, root, () => {
      if (!fs.existsSync(entry)) throw new Error('write lease expired after commit');
    })).resolves.toBe(true);
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.readdirSync(path.join(directory, '.tmp'))).toEqual([]);
  });

  it('does not open another instance reference', async () => {
    const { store: s } = store({ value: Date.now() });
    const [file] = await s.import('art', [{ name: 'a.csv', bytes: bytes('x') }], () => {});
    expect(await s.open('other', file!.ref)).toBeNull();
    expect(await s.delete('other', file!.ref)).toBe(false);
    expect(await s.list('art')).toHaveLength(1);
  });

  it('rejects the copy that would exceed the per-instance file quota', async () => {
    const { store: s } = store({ value: Date.now() }, { files: 2, bytes: 1024 });
    await s.import('art', [{ name: '1.csv', bytes: bytes('x') }, { name: '2.csv', bytes: bytes('y') }], () => {});
    await expect(s.assertQuota('art', [1])).rejects.toBeInstanceOf(GhostHandoffQuotaError);
    await expect(s.import('art', [{ name: 'late.csv', bytes: bytes('z') }], () => {})).rejects.toBeInstanceOf(GhostHandoffQuotaError);
    expect((await s.list('art')).map((file) => file.name).sort()).toEqual(['1.csv', '2.csv']);
  });

  it('reads bounded byte ranges and rejects out-of-range, oversized, or mutated files', async () => {
    const { root, store: s } = store({ value: Date.now() });
    const [file] = await s.import('art', [{ name: 'clip.bin', bytes: bytes('0123456789') }], () => {});
    const mid = await s.readRange('art', file!.ref, 2, 4, 16);
    expect(mid).toMatchObject({ totalSize: 10, name: 'clip.bin' });
    expect((mid as { bytes: Buffer }).bytes.toString('utf8')).toBe('2345');
    const tail = await s.readRange('art', file!.ref, 6, undefined, 16);
    expect((tail as { bytes: Buffer }).bytes.toString('utf8')).toBe('6789');
    expect(await s.readRange('art', file!.ref, 10, undefined, 16)).toBe('range_invalid');
    expect(await s.readRange('art', file!.ref, 8, 5, 16)).toBe('range_invalid');
    expect(await s.readRange('art', file!.ref, -1, 2, 16)).toBe('range_invalid');
    expect(await s.readRange('art', file!.ref, 0, undefined, 5)).toBe('too_large');
    expect(await s.readRange('other', file!.ref, 0, 2, 16)).toBeNull();
    const blob = path.join(root, 'art', file!.ref.slice('handoff:'.length), 'clip.bin');
    const mutating = new (class extends GhostHandoffStore {
      override async open(instance: string, ref: string) {
        const opened = await super.open(instance, ref);
        fs.truncateSync(blob, 3);
        return opened;
      }
    })({ root: () => root });
    expect(await mutating.readRange('art', file!.ref, 0, 5, 16)).toBe('changed');
  });
});
