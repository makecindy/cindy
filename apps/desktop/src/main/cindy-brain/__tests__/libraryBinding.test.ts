import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { LibraryBindingStore, assertLibraryMetaOwner, relocateLibraryMetaOwner, toLibraryValidationMessage, validateLibraryCandidateLocation, type LibraryBindingDeps } from '../libraryBinding.js';
import { libraryOrphanStateFile, readEffectiveLibraryOrphaned } from '../libraryVault.js';
import { createMainI18n } from '../../i18n.js';
import { SUPPORTED_LOCALES } from '../../../shared/locale.js';

const GHOST_ID = 'mivo-canvas';

describe('LibraryBindingStore', () => {
  let tmp: string;
  let bindingFile: string;
  let candidate: string;
  let managedRoot: string;
  let defaultRootBase: string;
  let deps: LibraryBindingDeps;

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-binding-'));
    bindingFile = path.join(tmp, 'owners', 'k1', 'libraries-binding.json');
    candidate = path.join(tmp, 'picked-parent');
    managedRoot = path.join(tmp, 'managed');
    defaultRootBase = path.join(tmp, 'owners', 'k1', 'libraries');
    await fs.promises.mkdir(candidate, { recursive: true });
    await fs.promises.mkdir(managedRoot, { recursive: true });
    deps = {
      getFile: () => bindingFile,
      getManagedRoots: () => [managedRoot],
      getDefaultRoot: (ghostId) => path.join(defaultRootBase, ghostId),
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  async function createArchiveSource() {
    const store = new LibraryBindingStore(deps);
    const result = await store.setBinding('hello', candidate);
    expect(result.ok).toBe(true);
    await fs.promises.mkdir(path.join(candidate, 'hello'));
    await fs.promises.writeFile(path.join(candidate, 'hello', 'keep.txt'), 'original');
    await store.markLibraryReady('hello');
    const record = await store.getBinding('hello');
    const contents = await fs.promises.readFile(bindingFile, 'utf8');
    return { store, record, contents };
  }

  async function expectArchiveReadFailure(store: LibraryBindingStore): Promise<void> {
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow();
    await expect(store.assertCanRelocateBinding('hello', '_ns__acme__hello')).rejects.toThrow();
    await expect(store.getBinding('_ns__acme__hello', { strict: true })).rejects.toThrow();
  }

  async function seedPluginA() {
    const store = new LibraryBindingStore(deps);
    expect((await store.setBinding('plugin-a', candidate)).ok).toBe(true);
    return { store, contents: await fs.promises.readFile(bindingFile, 'utf8') };
  }

  it.each([
    ['setBinding', (store: LibraryBindingStore) => store.setBinding('plugin-b', candidate)],
    ['removeBinding', (store: LibraryBindingStore) => store.removeBinding('plugin-b')],
    ['markLibraryReady', (store: LibraryBindingStore) => store.markLibraryReady('plugin-a')],
  ] as const)('rejects %s on an unparseable binding file and leaves it untouched', async (_name, write) => {
    const { store } = await seedPluginA();
    await fs.promises.writeFile(bindingFile, '{corrupt');

    const outcome = await write(store).then(() => 'resolved', () => 'rejected');

    expect({ outcome, bytes: await fs.promises.readFile(bindingFile, 'utf8') })
      .toEqual({ outcome: 'rejected', bytes: '{corrupt' });
    expect(await store.resolveLibraryRoot('plugin-a')).toEqual({
      kind: 'default', root: path.join(defaultRootBase, 'plugin-a'),
    });
  });

  it.each(['newer version', 'array bindings', 'incomplete record'] as const)(
    'refuses to overwrite a binding file with %s', async (shape) => {
      const { store, contents } = await seedPluginA();
      const data = JSON.parse(contents);
      if (shape === 'newer version') data.version = 2;
      if (shape === 'array bindings') data.bindings = [];
      if (shape === 'incomplete record') delete data.bindings['plugin-a'].generation;
      const stored = JSON.stringify(data);
      await fs.promises.writeFile(bindingFile, stored);

      await expect(store.setBinding('plugin-b', candidate)).rejects.toThrow();
      expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(stored);
    },
  );

  it.each(['EACCES', 'EIO'])('keeps other bindings when a write hits %s while reading', async (code) => {
    const { store, contents } = await seedPluginA();
    const readFile = fs.promises.readFile.bind(fs.promises);
    const failure = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      if (args[0] === bindingFile) throw Object.assign(new Error(code), { code });
      return readFile(...args);
    });

    await expect(store.setBinding('plugin-b', candidate)).rejects.toThrow();
    failure.mockRestore();
    expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(contents);

    expect((await store.setBinding('plugin-b', candidate)).ok).toBe(true);
    expect(Object.keys(JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).bindings).sort())
      .toEqual(['plugin-a', 'plugin-b']);
  });

  it.each(['EACCES', 'EIO', 'malformed JSON', 'invalid schema', 'invalid bindings'] as const)(
    'fails custom library archive on %s and preserves the readable source for retry', async (failure) => {
      const { store, record, contents } = await createArchiveSource();
      const readFile = fs.promises.readFile.bind(fs.promises);
      const error = Object.assign(new Error(failure), { code: failure });
      const readFailure = failure === 'EACCES' || failure === 'EIO'
        ? vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
          if (args[0] === bindingFile) throw error;
          return readFile(...args);
        })
        : null;
      let corrupted = contents;
      if (!readFailure) {
        const data = JSON.parse(contents);
        corrupted = failure === 'malformed JSON' ? '{corrupt'
          : JSON.stringify(failure === 'invalid schema' ? { ...data, version: 2 } : { ...data, bindings: [] });
        await fs.promises.writeFile(bindingFile, corrupted);
      }
      try {
        expect(await store.resolveLibraryRoot('hello')).toEqual({
          kind: 'default', root: path.join(defaultRootBase, 'hello'),
        });
        await expectArchiveReadFailure(store);
        expect(await readFile(bindingFile, 'utf8')).toBe(corrupted);
      } finally {
        readFailure?.mockRestore();
        if (!readFailure) await fs.promises.writeFile(bindingFile, contents);
      }
      expect(await store.getBinding('hello', { strict: true })).toEqual(record);
      expect(await store.getBinding('_ns__acme__hello', { strict: true })).toBeNull();
      expect(await fs.promises.readFile(path.join(candidate, 'hello', 'keep.txt'), 'utf8')).toBe('original');
      expect(fs.existsSync(path.join(candidate, '_ns__acme__hello'))).toBe(false);
      await store.relocateBinding('hello', '_ns__acme__hello');
      expect(await store.getBinding('hello', { strict: true })).toBeNull();
      expect(await store.getBinding('_ns__acme__hello', { strict: true })).toEqual(record);
      expect(await fs.promises.readFile(path.join(candidate, '_ns__acme__hello', 'keep.txt'), 'utf8')).toBe('original');
    },
  );

  it.each([
    ['null record', null],
    ['false record', false],
    ['missing fields', {}],
    ['relative root', { root: 'relative' }],
    ['relative snapshot', { realPathAtGrant: 'relative' }],
    ['invalid identity', { identity: {} }],
    ['invalid grant time', { grantedAt: 'yesterday' }],
    ['invalid generation', { generation: 0 }],
    ['invalid readiness', { libraryReady: 'false' }],
  ] as const)('rejects %s instead of treating an untrusted binding as an empty archive', async (_label, invalid) => {
    const { store, record, contents } = await createArchiveSource();
    const data = JSON.parse(contents);
    data.bindings.hello = invalid === null || invalid === false || Object.keys(invalid).length === 0
      ? invalid : { ...record, ...invalid };
    const corrupted = JSON.stringify(data);
    await fs.promises.writeFile(bindingFile, corrupted);
    await expectArchiveReadFailure(store);
    expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(corrupted);
    expect(await fs.promises.readFile(path.join(candidate, 'hello', 'keep.txt'), 'utf8')).toBe('original');
    await fs.promises.writeFile(bindingFile, contents);
    expect(await store.getBinding('hello', { strict: true })).toEqual(record);
  });

  it.each(['legacy readiness', 'zero inode', 'null identity'] as const)(
    'preserves %s records and unknown fields through strict archive reads', async (compatibility) => {
      const { store, contents } = await createArchiveSource();
      const data = JSON.parse(contents);
      const record = data.bindings.hello;
      if (compatibility === 'legacy readiness') delete record.libraryReady;
      if (compatibility === 'zero inode') record.identity.ino = 0;
      if (compatibility === 'null identity') record.identity = null;
      record.futureField = 'preserved';
      await fs.promises.writeFile(bindingFile, JSON.stringify(data));
      expect(await store.getBinding('hello', { strict: true })).toEqual(record);
      await store.assertCanRelocateBinding('hello', '_ns__acme__hello');
      await store.relocateBinding('hello', '_ns__acme__hello');
      expect(await store.getBinding('_ns__acme__hello', { strict: true })).toEqual(record);
      expect(await fs.promises.readFile(path.join(candidate, '_ns__acme__hello', 'keep.txt'), 'utf8')).toBe('original');
    },
  );

  it('preserves and relocates a binding whose 64-bit NTFS inode overflows signed int64', async () => {
    const { store, contents } = await createArchiveSource();
    const signedHighBitIno = -6597773454096469751n;
    const data = JSON.parse(contents);
    const record = data.bindings.hello;
    record.identity = {
      dev: record.identity.dev,
      ino: Number(signedHighBitIno),
      exact: [String(record.identity.dev), signedHighBitIno.toString()],
    };
    await fs.promises.writeFile(bindingFile, JSON.stringify(data));

    const realLstat = fs.promises.lstat.bind(fs.promises);
    const realCandidate = (await fs.promises.realpath(candidate)).toLowerCase();
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      const stat = await realLstat(target, options as never);
      if (
        options && typeof options === 'object' && 'bigint' in options && options.bigint
        && typeof target === 'string' && path.resolve(target).toLowerCase() === realCandidate
      ) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: signedHighBitIno });
      }
      return stat;
    }) as typeof fs.promises.lstat);
    try {
      expect(await store.getBinding('hello', { strict: true })).toEqual(record);
      await store.assertCanRelocateBinding('hello', '_ns__acme__hello');
      await store.relocateBinding('hello', '_ns__acme__hello');
      expect(await store.getBinding('_ns__acme__hello', { strict: true })).toEqual(record);
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('accepts a missing binding file on archive paths without creating storage', async () => {
    const store = new LibraryBindingStore(deps);
    await expect(store.getBinding('_ns__acme__hello', { strict: true })).resolves.toBeNull();
    await expect(store.assertCanRelocateBinding('hello', '_ns__acme__hello')).resolves.toBeUndefined();
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).resolves.toBeUndefined();
    expect(fs.existsSync(bindingFile)).toBe(false);
  });

  async function interruptRelocation(stage: 'before-folder' | 'folder' | 'binding'): Promise<void> {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    await fs.promises.mkdir(path.join(candidate, 'hello'));
    await fs.promises.writeFile(path.join(candidate, 'hello', 'keep.txt'), 'original');
    const rename = fs.promises.rename.bind(fs.promises);
    let bindingWrites = 0;
    const interrupted = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (stage === 'before-folder' && path.basename(String(to)) === '_ns__acme__hello') {
        throw new Error('simulated process interruption');
      }
      await rename(from, to);
      if (to === bindingFile) bindingWrites += 1;
      if ((stage === 'folder' && path.basename(String(to)) === '_ns__acme__hello') ||
          (stage === 'binding' && to === bindingFile && bindingWrites === 2)) {
        throw new Error('simulated process interruption');
      }
    });
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('interruption');
    interrupted.mockRestore();
  }

  it('recovers a durable custom relocation after rename but before binding commit', async () => {
    await interruptRelocation('folder');
    const restarted = new LibraryBindingStore(deps);
    await expect(restarted.assertCanRelocateBinding('hello', '_ns__acme__hello')).resolves.toBeUndefined();
    await restarted.relocateBinding('hello', '_ns__acme__hello');
    expect(await restarted.getBinding('hello')).toBeNull();
    expect((await restarted.getBinding('_ns__acme__hello'))?.generation).toBe(1);
    expect(await fs.promises.readFile(path.join(candidate, '_ns__acme__hello', 'keep.txt'), 'utf8')).toBe('original');
    expect(JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).pendingRelocation).toBeUndefined();
  });

  it('recovers binding committed before marker cleanup and supports reverse rollback', async () => {
    await interruptRelocation('binding');
    const interrupted = JSON.parse(await fs.promises.readFile(bindingFile, 'utf8'));
    expect(interrupted.bindings.hello).toBeUndefined();
    expect(interrupted.bindings._ns__acme__hello.generation).toBe(1);
    expect(interrupted.pendingRelocation).toBeDefined();
    const restarted = new LibraryBindingStore(deps);
    await restarted.relocateBinding('hello', '_ns__acme__hello');
    expect(await restarted.getBinding('hello')).toBeNull();
    expect((await restarted.getBinding('_ns__acme__hello'))?.generation).toBe(1);
    await restarted.relocateBinding('_ns__acme__hello', 'hello');
    expect((await restarted.getBinding('hello'))?.generation).toBe(1);
    expect(await restarted.getBinding('_ns__acme__hello')).toBeNull();
    expect(await fs.promises.readFile(path.join(candidate, 'hello', 'keep.txt'), 'utf8')).toBe('original');
  });

  it('supports reverse rollback directly from an interrupted forward rename', async () => {
    await interruptRelocation('folder');
    const restarted = new LibraryBindingStore(deps);
    await restarted.relocateBinding('_ns__acme__hello', 'hello');
    expect((await restarted.getBinding('hello'))?.generation).toBe(1);
    expect(await restarted.getBinding('_ns__acme__hello')).toBeNull();
    expect(await fs.promises.readFile(path.join(candidate, 'hello', 'keep.txt'), 'utf8')).toBe('original');
  });

  async function mockChangedDirectoryIdentity(root: string, recordedInode: number) {
    const realRoot = await fs.promises.realpath(root);
    const lstat = fs.promises.lstat.bind(fs.promises);
    return vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === realRoot) {
        Object.assign(stat, { ino: recordedInode === 1 ? 2 : 1 });
      }
      return stat;
    });
  }

  it('rejects a foreign target even with an unfinished relocation journal and retries after restoration', async () => {
    await interruptRelocation('folder');
    const target = path.join(candidate, '_ns__acme__hello');
    const original = path.join(candidate, 'saved-original');
    await fs.promises.rename(target, original);
    await fs.promises.mkdir(target);
    await fs.promises.writeFile(path.join(target, 'foreign.txt'), 'foreign');
    const { libraryIdentity } = JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).pendingRelocation;
    const targetIdentity = await mockChangedDirectoryIdentity(target, libraryIdentity.ino);
    const restarted = new LibraryBindingStore(deps);
    await expect(restarted.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('directory identity changed');
    await expect(restarted.getBinding('_ns__acme__hello')).rejects.toThrow('directory identity changed');
    expect(await fs.promises.readFile(path.join(target, 'foreign.txt'), 'utf8')).toBe('foreign');
    expect(JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).bindings.hello.generation).toBe(1);
    targetIdentity.mockRestore();
    await fs.promises.rm(target, { recursive: true });
    await fs.promises.rename(original, target);
    await restarted.relocateBinding('hello', '_ns__acme__hello');
    expect(await fs.promises.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('original');
  });

  it('rejects a changed parent identity without rewriting the binding or marker', async () => {
    await interruptRelocation('folder');
    const contents = await fs.promises.readFile(bindingFile, 'utf8');
    const saved = path.join(tmp, 'saved-parent');
    await fs.promises.rename(candidate, saved);
    await fs.promises.mkdir(candidate);
    const { rootIdentity } = JSON.parse(contents).pendingRelocation;
    const parentIdentity = await mockChangedDirectoryIdentity(candidate, rootIdentity.ino);
    const restarted = new LibraryBindingStore(deps);
    await expect(restarted.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('root identity changed');
    expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(contents);
    parentIdentity.mockRestore();
    await fs.promises.rm(candidate, { recursive: true });
    await fs.promises.rename(saved, candidate);
    await restarted.relocateBinding('hello', '_ns__acme__hello');
    expect((await restarted.getBinding('_ns__acme__hello'))?.generation).toBe(1);
  });

  it('rejects a replaced source identity before a recorded rename', async () => {
    await interruptRelocation('before-folder');
    const source = path.join(candidate, 'hello');
    const original = path.join(candidate, 'saved-original');
    await fs.promises.rename(source, original);
    await fs.promises.mkdir(source);
    await fs.promises.writeFile(path.join(source, 'foreign.txt'), 'foreign');
    const { libraryIdentity } = JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).pendingRelocation;
    const sourceIdentity = await mockChangedDirectoryIdentity(source, libraryIdentity.ino);
    const restarted = new LibraryBindingStore(deps);
    await expect(restarted.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('directory identity changed');
    expect(await fs.promises.readFile(path.join(source, 'foreign.txt'), 'utf8')).toBe('foreign');
    expect(fs.existsSync(path.join(candidate, '_ns__acme__hello'))).toBe(false);
    sourceIdentity.mockRestore();
    await fs.promises.rm(source, { recursive: true });
    await fs.promises.rename(original, source);
    await restarted.relocateBinding('hello', '_ns__acme__hello');
    expect(await fs.promises.readFile(path.join(candidate, '_ns__acme__hello', 'keep.txt'), 'utf8')).toBe('original');
  });

  it.each(['generation', 'owner', 'malformed', 'schema'] as const)('rejects %s journal drift', async (drift) => {
    await interruptRelocation('folder');
    const data = JSON.parse(await fs.promises.readFile(bindingFile, 'utf8'));
    if (drift === 'generation') data.bindings.hello.generation += 1;
    if (drift === 'owner') data.pendingRelocation.ownerFile = path.join(tmp, 'other-owner', 'libraries-binding.json');
    if (drift === 'malformed') data.pendingRelocation.libraryIdentity = { dev: 1, ino: 0 };
    if (drift === 'schema') data.version = 2;
    const contents = JSON.stringify(data);
    await fs.promises.writeFile(bindingFile, contents);
    await expect(new LibraryBindingStore(deps).relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow(
      drift === 'generation' ? 'generation changed' : 'journal is invalid',
    );
    expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(contents);
    expect(await fs.promises.readFile(path.join(candidate, '_ns__acme__hello', 'keep.txt'), 'utf8')).toBe('original');
  });

  it('retains intent after a rename error and recovers only the recorded source', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    await fs.promises.mkdir(path.join(candidate, 'hello'));
    await fs.promises.writeFile(path.join(candidate, 'hello', 'keep.txt'), 'original');
    const rename = fs.promises.rename.bind(fs.promises);
    const failure = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === '_ns__acme__hello') throw new Error('rename unavailable');
      await rename(from, to);
    });
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('rename unavailable');
    failure.mockRestore();
    expect(JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).pendingRelocation).toBeDefined();
    const restarted = new LibraryBindingStore(deps);
    expect((await restarted.getBinding('_ns__acme__hello'))?.generation).toBe(1);
    expect(await fs.promises.readFile(path.join(candidate, '_ns__acme__hello', 'keep.txt'), 'utf8')).toBe('original');
  });

  it('rejects a symlink target rather than following the original directory identity', async () => {
    await interruptRelocation('folder');
    const target = path.join(candidate, '_ns__acme__hello');
    const original = path.join(candidate, 'saved-original');
    await fs.promises.rename(target, original);
    await fs.promises.symlink(original, target, 'junction');
    await expect(new LibraryBindingStore(deps).relocateBinding('hello', '_ns__acme__hello'))
      .rejects.toThrow('directory identity unavailable');
    expect(await fs.promises.readFile(path.join(original, 'keep.txt'), 'utf8')).toBe('original');
  });

  it('does not recover an owner journal through a different owner-scoped binding file', async () => {
    await interruptRelocation('folder');
    const otherFile = path.join(tmp, 'owners', 'k2', 'libraries-binding.json');
    await fs.promises.mkdir(path.dirname(otherFile), { recursive: true });
    const contents = await fs.promises.readFile(bindingFile, 'utf8');
    await fs.promises.writeFile(otherFile, contents);
    const otherStore = new LibraryBindingStore({ ...deps, getFile: () => otherFile });
    await expect(otherStore.getBinding('_ns__acme__hello')).rejects.toThrow('journal is invalid');
    expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(contents);
    expect(await fs.promises.readFile(otherFile, 'utf8')).toBe(contents);
  });

  it('preserves a never-opened custom binding without creating a library directory', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    await store.relocateBinding('hello', '_ns__acme__hello');
    expect(await store.getBinding('hello')).toBeNull();
    expect(await store.getBinding('_ns__acme__hello')).toMatchObject({ generation: 1, libraryReady: false });
    expect(fs.existsSync(path.join(candidate, '_ns__acme__hello'))).toBe(false);
    await store.relocateBinding('_ns__acme__hello', 'hello');
    expect(await store.getBinding('hello')).toMatchObject({ generation: 1, libraryReady: false });
  });

  it('rejects a dangling foreign target before recording a relocation intent', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    const target = path.join(candidate, '_ns__acme__hello');
    await fs.promises.symlink(path.join(tmp, 'missing-foreign'), target, 'junction');
    await expect(store.assertCanRelocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('destination already exists');
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow('destination already exists');
    expect(JSON.parse(await fs.promises.readFile(bindingFile, 'utf8')).pendingRelocation).toBeUndefined();
    expect((await fs.promises.lstat(target)).isSymbolicLink()).toBe(true);
  });

  it('rejects an owner change while reading a pending relocation without touching either owner', async () => {
    await interruptRelocation('folder');
    const contents = await fs.promises.readFile(bindingFile, 'utf8');
    const originalFile = bindingFile;
    const readFile = fs.promises.readFile.bind(fs.promises);
    const changed = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const value = await readFile(...args);
      bindingFile = path.join(tmp, 'owners', 'k2', 'libraries-binding.json');
      return value;
    });
    await expect(new LibraryBindingStore(deps).getBinding('_ns__acme__hello')).rejects.toThrow('owner changed');
    changed.mockRestore();
    expect(fs.existsSync(bindingFile)).toBe(false);
    bindingFile = originalFile;
    expect(await fs.promises.readFile(bindingFile, 'utf8')).toBe(contents);
  });

  it.each(['ready-mark lock acquisition', 'relocation recovery lock acquisition', 'location validation'] as const)(
    'does not change either binding file if the owner changes during %s', async (phase) => {
      const originalFile = bindingFile;
      const otherFile = path.join(tmp, 'owners', 'k2', 'libraries-binding.json');
      const store = new LibraryBindingStore(deps);
      const otherStore = new LibraryBindingStore({ ...deps, getFile: () => otherFile });
      expect((await store.setBinding(GHOST_ID, candidate)).ok).toBe(true);
      expect((await otherStore.setBinding(GHOST_ID, candidate)).ok).toBe(true);
      if (phase === 'relocation recovery lock acquisition') await interruptRelocation('folder');
      const originalContents = await fs.promises.readFile(originalFile, 'utf8');
      const otherContents = await fs.promises.readFile(otherFile, 'utf8');

      if (phase === 'location validation') {
        await expect(store.setBinding(GHOST_ID, candidate, async () => {
          bindingFile = otherFile;
          return null;
        })).rejects.toThrow('library binding owner changed');
      } else {
        const open = fs.promises.open.bind(fs.promises);
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (args[0] === `${originalFile}.lock`) bindingFile = otherFile;
          return handle;
        });
        const operation = phase === 'ready-mark lock acquisition'
          ? store.markLibraryReady(GHOST_ID)
          : store.getBinding('_ns__acme__hello');
        await expect(operation).rejects.toThrow('library binding owner changed');
      }

      expect(await fs.promises.readFile(originalFile, 'utf8')).toBe(originalContents);
      expect(await fs.promises.readFile(otherFile, 'utf8')).toBe(otherContents);
      expect(fs.existsSync(`${originalFile}.lock`)).toBe(false);
    },
  );

  it('moves a library owner exactly once without losing other metadata or reassigning another plugin', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const file = path.join(root, '.cindy-library', 'meta.json');
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1, orphaned: { at: 2, name: 'old' } }));
    await expect(assertLibraryMetaOwner(root, 'other')).rejects.toThrow('different plugin');
    await expect(assertLibraryMetaOwner(root, 'hello')).resolves.toBeUndefined();
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    await expect(assertLibraryMetaOwner(root, '_ns__acme__hello')).resolves.toBeUndefined();
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(false);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1, orphaned: { at: 2, name: 'old' },
    });
    await expect(relocateLibraryMetaOwner(root, 'other', 'hello')).rejects.toThrow('different plugin');
    expect(await relocateLibraryMetaOwner(path.join(defaultRootBase, 'missing'), 'hello', '_ns__acme__hello')).toBe(false);
  });

  it('carries a generation-file orphan state across owner moves without reviving it on a round trip', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 }));
    await fs.promises.writeFile(libraryOrphanStateFile(dir, 'hello', 1), JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 7, name: 'old',
    }));

    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1, orphaned: { at: 7, name: 'old' },
    });
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: '_ns__acme__hello', createdAt: 1 }))
      .toEqual({ at: 7, name: 'old' });

    expect(await relocateLibraryMetaOwner(root, '_ns__acme__hello', 'hello')).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: 'hello', createdAt: 1, orphaned: { at: 7, name: 'old' },
    });
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: 'hello', createdAt: 1 }))
      .toEqual({ at: 7, name: 'old' });

    expect(await relocateLibraryMetaOwner(root, '_ns__acme__hello', 'hello')).toBe(false);
  });

  it('clearOrphaned on relocate writes a cleared target generation and leaves meta.json legacy bytes alone', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 }));
    await fs.promises.writeFile(libraryOrphanStateFile(dir, 'hello', 1), JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 7, name: 'old',
    }));
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, { clearOrphaned: true })).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1,
    });
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: '_ns__acme__hello', createdAt: 1 })).toBeUndefined();
    expect(JSON.parse(await fs.promises.readFile(libraryOrphanStateFile(dir, '_ns__acme__hello', 1), 'utf8')))
      .toMatchObject({ state: 'cleared', ghostId: '_ns__acme__hello', metaCreatedAt: 1 });
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, { clearOrphaned: true })).toBe(false);
  });

  it('clears a generation-file orphan when the owner is already the target and leaves meta.json bytes alone', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 });
    await fs.promises.writeFile(file, metaBytes);
    await fs.promises.writeFile(libraryOrphanStateFile(dir, 'hello', 1), JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 2, name: 'old',
    }));
    const options = { clearOrphaned: true };
    expect(await relocateLibraryMetaOwner(root, 'hello', 'hello', () => {}, options)).toBe(true);
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: 'hello', createdAt: 1 })).toBeUndefined();
    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(await relocateLibraryMetaOwner(root, 'hello', 'hello', () => {}, options)).toBe(false);
  });

  it('clears a legacy meta.orphaned by masking it with a cleared generation state', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const legacyBytes = JSON.stringify({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1, orphaned: { at: 2, name: 'old' },
    });
    await fs.promises.writeFile(file, legacyBytes);
    const options = { clearOrphaned: true };
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, options)).toBe(true);
    expect(await fs.promises.readFile(file, 'utf8')).toBe(legacyBytes);
    expect(await readEffectiveLibraryOrphaned(dir, {
      ghostId: '_ns__acme__hello', createdAt: 1, orphaned: { at: 2, name: 'old' },
    })).toBeUndefined();
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, options)).toBe(false);
  });

  it('prefers the current generation state over legacy (even malformed) fields and keeps round trips stable', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({
      version: 1, ghostId: 'hello', createdAt: 1, orphaned: 'malformed-legacy',
    }));
    await fs.promises.writeFile(libraryOrphanStateFile(dir, 'hello', 1), JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 3, name: 'current',
    }));

    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1, orphaned: { at: 3, name: 'current' },
    });
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: '_ns__acme__hello', createdAt: 1 }))
      .toEqual({ at: 3, name: 'current' });

    expect(await relocateLibraryMetaOwner(root, '_ns__acme__hello', 'hello')).toBe(true);
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    expect(await relocateLibraryMetaOwner(root, '_ns__acme__hello', '_ns__acme__hello', () => {}, { clearOrphaned: true })).toBe(true);
    expect(await relocateLibraryMetaOwner(root, '_ns__acme__hello', 'hello')).toBe(true);
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: 'hello', createdAt: 1 })).toBeUndefined();
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: 'hello', createdAt: 1,
    });

    expect(await relocateLibraryMetaOwner(root, '_ns__acme__hello', 'hello')).toBe(false);
  });

  it.each(['state', 'meta'] as const)('preserves the new generation when the library is replaced while preparing %s', async (phase) => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 }));
    const oldStateFile = libraryOrphanStateFile(dir, 'hello', 1);
    await fs.promises.writeFile(oldStateFile, JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 6, name: 'old',
    }));
    const newStateFile = libraryOrphanStateFile(dir, 'hello', 999);
    const newStateBytes = JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 999, state: 'orphaned', at: 7, name: 'new',
    });
    const newMetaBytes = JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 999 });
    const oldDir = path.join(tmp, 'old-library-meta');
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);
    const publicationFile = phase === 'meta' ? file : targetState;
    let swapped = false;
    const realOpen = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags: string | number, mode?: number) => {
      if (!swapped && String(target).startsWith(publicationFile + '.') && String(target).endsWith('.tmp')) {
        swapped = true;
        await fs.promises.rename(dir, oldDir);
        await fs.promises.mkdir(dir);
        await fs.promises.writeFile(file, newMetaBytes);
        await fs.promises.writeFile(newStateFile, newStateBytes);
      }
      return realOpen(target, flags, mode);
    }) as typeof fs.promises.open);
    try {
      await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello'))
        .rejects.toMatchObject({ code: 'LIBRARY_META_CHANGED' });
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(await fs.promises.readFile(file, 'utf8')).toBe(newMetaBytes);
    expect(await fs.promises.readFile(newStateFile, 'utf8')).toBe(newStateBytes);
    expect((await fs.promises.readdir(dir)).sort()).toEqual(['meta.json', path.basename(newStateFile)].sort());
    await expect(fs.promises.readFile(path.join(oldDir, path.basename(oldStateFile)), 'utf8')).resolves.toContain('old');
  });

  it('aborts a clear on an already-moved owner when admission is revoked right after reading state', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 });
    await fs.promises.writeFile(file, metaBytes);
    const stateFile = libraryOrphanStateFile(dir, 'hello', 1);
    const stateBytes = JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 3, name: 'current',
    });
    await fs.promises.writeFile(stateFile, stateBytes);

    let checks = 0;
    await expect(relocateLibraryMetaOwner(root, 'hello', 'hello', () => {
      checks += 1;
      if (checks === 2) throw new Error('REVOKED_AFTER_READ');
    }, { clearOrphaned: true })).rejects.toThrow('REVOKED_AFTER_READ');
    expect(checks).toBe(2);
    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(await fs.promises.readFile(stateFile, 'utf8')).toBe(stateBytes);
    expect(fs.existsSync(path.join(dir, 'tmp')) ? fs.readdirSync(path.join(dir, 'tmp')) : []).toEqual([]);
  });

  it('aborts before publishing the target state when admission is revoked during the state write', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 });
    await fs.promises.writeFile(file, metaBytes);
    const sourceState = libraryOrphanStateFile(dir, 'hello', 1);
    await fs.promises.writeFile(sourceState, JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 3, name: 'current',
    }));
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);

    let revoked = false;
    const realOpen = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags: string | number, mode?: number) => {
      if (!revoked && String(target).endsWith('.tmp') && String(target).includes('cindy-library')) revoked = true;
      return realOpen(target, flags, mode);
    }) as typeof fs.promises.open);
    try {
      await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {
        if (revoked) throw new Error('REVOKED_DURING_STATE_WRITE');
      })).rejects.toThrow('REVOKED_DURING_STATE_WRITE');
    } finally {
      spy.mockRestore();
    }
    expect(revoked).toBe(true);
    expect(fs.existsSync(targetState)).toBe(false);
    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(JSON.parse(await fs.promises.readFile(sourceState, 'utf8'))).toMatchObject({ state: 'orphaned' });
    expect(fs.existsSync(path.join(dir, 'tmp')) ? fs.readdirSync(path.join(dir, 'tmp')) : []).toEqual([]);
  });

  it('revoking after the target state is legally published only blocks the later meta commit', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 }));
    await fs.promises.writeFile(libraryOrphanStateFile(dir, 'hello', 1), JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 3, name: 'current',
    }));
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);

    let published = false;
    const realRename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation((async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === targetState) published = true;
    }) as typeof fs.promises.rename);
    try {
      await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {
        if (published) throw new Error('REVOKED_AFTER_STATE_PUBLISH');
      })).rejects.toThrow('REVOKED_AFTER_STATE_PUBLISH');
    } finally {
      spy.mockRestore();
    }
    expect(published).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(targetState, 'utf8'))).toMatchObject({ state: 'orphaned', name: 'current' });
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toMatchObject({ ghostId: 'hello' });
    expect(fs.existsSync(path.join(dir, 'tmp')) ? fs.readdirSync(path.join(dir, 'tmp')) : []).toEqual([]);

    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toMatchObject({
      ghostId: '_ns__acme__hello', orphaned: { at: 3, name: 'current' },
    });
  });

  it('keeps the source library and writes no cleared target when the migration state read fails with EIO', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 });
    await fs.promises.writeFile(file, metaBytes);
    const sourceState = libraryOrphanStateFile(dir, 'hello', 1);
    const sourceStateBytes = JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 3, name: 'current',
    });
    await fs.promises.writeFile(sourceState, sourceStateBytes);
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);

    let failed = false;
    const realOpen = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation((async (target: fs.PathLike, flags: string | number, mode?: number) => {
      if (!failed && String(target) === sourceState) {
        failed = true;
        throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
      }
      return realOpen(target, flags, mode);
    }) as typeof fs.promises.open);
    try {
      await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(await fs.promises.readFile(sourceState, 'utf8')).toBe(sourceStateBytes);
    expect(fs.existsSync(targetState)).toBe(false);

    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toMatchObject({
      ghostId: '_ns__acme__hello', orphaned: { at: 3, name: 'current' },
    });
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: '_ns__acme__hello', createdAt: 1 }))
      .toEqual({ at: 3, name: 'current' });
  });

  it('rejects malformed or wrong-generation existing state instead of treating it as cleared', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 });
    await fs.promises.writeFile(file, metaBytes);
    const sourceState = libraryOrphanStateFile(dir, 'hello', 1);
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);

    await fs.promises.writeFile(sourceState, '{not json');
    await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello'))
      .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
    await fs.promises.writeFile(sourceState, JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 999, state: 'cleared', at: 4,
    }));
    await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello'))
      .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });

    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(fs.existsSync(targetState)).toBe(false);
  });

  it('carries a known cleared generation across a migration without reviving legacy orphaned', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({
      version: 1, ghostId: 'hello', createdAt: 1, orphaned: { at: 2, name: 'legacy' },
    }));
    await fs.promises.writeFile(libraryOrphanStateFile(dir, 'hello', 1), JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'cleared', at: 3,
    }));
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello')).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1,
    });
    expect(await readEffectiveLibraryOrphaned(dir, { ghostId: '_ns__acme__hello', createdAt: 1 })).toBeUndefined();
    expect(JSON.parse(await fs.promises.readFile(
      libraryOrphanStateFile(dir, '_ns__acme__hello', 1), 'utf8',
    ))).toMatchObject({ state: 'cleared' });
  });

  it('rejects a symlinked generation state when O_NOFOLLOW is unavailable and keeps the source', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({
      version: 1, ghostId: 'hello', createdAt: 1, orphaned: { at: 2, name: 'legacy' },
    });
    await fs.promises.writeFile(file, metaBytes);
    const sourceState = libraryOrphanStateFile(dir, 'hello', 1);
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);
    const outside = path.join(tmp, 'outside-cleared.json');
    if (process.platform === 'win32') {
      await fs.promises.mkdir(outside);
      await fs.promises.symlink(outside, sourceState, 'junction');
    } else {
      await fs.promises.writeFile(outside, JSON.stringify({
        version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'cleared', at: 3,
      }));
      await fs.promises.symlink(outside, sourceState, 'file');
    }

    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, { noFollowFlag: null }))
        .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
      expect(openSpy.mock.calls.some(([target]) => target === sourceState)).toBe(false);
    } finally {
      openSpy.mockRestore();
    }
    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(fs.existsSync(targetState)).toBe(false);

    await fs.promises.rm(sourceState);
    await fs.promises.writeFile(sourceState, JSON.stringify({
      version: 1, ghostId: 'hello', metaCreatedAt: 1, state: 'orphaned', at: 5, name: 'current',
    }));
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, { noFollowFlag: null })).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toMatchObject({
      ghostId: '_ns__acme__hello', orphaned: { at: 5, name: 'current' },
    });
  });

  it('does not treat a dangling symlinked generation state as missing when O_NOFOLLOW is unavailable', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    const metaBytes = JSON.stringify({
      version: 1, ghostId: 'hello', createdAt: 1, orphaned: { at: 2, name: 'legacy' },
    });
    await fs.promises.writeFile(file, metaBytes);
    const sourceState = libraryOrphanStateFile(dir, 'hello', 1);
    const targetState = libraryOrphanStateFile(dir, '_ns__acme__hello', 1);
    await fs.promises.symlink(path.join(tmp, 'absent-target.json'), sourceState, 'junction');

    await expect(relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, { noFollowFlag: null }))
      .rejects.toMatchObject({ code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE' });
    expect(await fs.promises.readFile(file, 'utf8')).toBe(metaBytes);
    expect(fs.existsSync(targetState)).toBe(false);
  });

  it('skips the state read for a no-op and for an explicit migration clear', async () => {
    const root = path.join(defaultRootBase, 'hello');
    const dir = path.join(root, '.cindy-library');
    const file = path.join(dir, 'meta.json');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, ghostId: 'hello', createdAt: 1 }));
    const sourceState = libraryOrphanStateFile(dir, 'hello', 1);
    await fs.promises.writeFile(sourceState, '{not json');

    expect(await relocateLibraryMetaOwner(root, 'hello', 'hello')).toBe(false);
    expect(await relocateLibraryMetaOwner(root, 'hello', '_ns__acme__hello', () => {}, { clearOrphaned: true })).toBe(true);
    expect(JSON.parse(await fs.promises.readFile(file, 'utf8'))).toEqual({
      version: 1, ghostId: '_ns__acme__hello', createdAt: 1,
    });
    expect(JSON.parse(await fs.promises.readFile(
      libraryOrphanStateFile(dir, '_ns__acme__hello', 1), 'utf8',
    ))).toMatchObject({ state: 'cleared' });
  });

  it('无 binding → 默认根;绑定后解析到 <candidate>/<ghostId>', async () => {
    const store = new LibraryBindingStore(deps);
    const before = await store.resolveLibraryRoot(GHOST_ID);
    expect(before.kind).toBe('default');
    if (before.kind === 'default') expect(before.root).toBe(path.join(defaultRootBase, GHOST_ID));

    const set = await store.setBinding(GHOST_ID, candidate);
    expect(set.ok).toBe(true);
    if (!set.ok) return;
    expect(set.record.generation).toBe(1);
    expect(set.record.libraryReady).toBe(false);
    await store.markLibraryReady(GHOST_ID);
    expect((await store.getBinding(GHOST_ID))?.libraryReady).toBe(true);
    expect((await store.getBinding(GHOST_ID))?.generation).toBe(1);

    const after = await store.resolveLibraryRoot(GHOST_ID);
    expect(after.kind).toBe('custom');
    if (after.kind === 'custom' && after.root !== null) {
      expect(after.root).toBe(path.join(await fs.promises.realpath(candidate), GHOST_ID));
    }
    const fresh = new LibraryBindingStore(deps);
    const reread = await fresh.resolveLibraryRoot(GHOST_ID);
    expect(reread.kind).toBe('custom');
  });

  it('企业实例 storage part 可绑定且与 root 分键;斜杠 id 非法', async () => {
    const store = new LibraryBindingStore(deps);
    const orgId = '_ns__acme__mivo-canvas';
    const set = await store.setBinding(orgId, candidate);
    expect(set.ok).toBe(true);
    const resolved = await store.resolveLibraryRoot(orgId);
    expect(resolved.kind).toBe('custom');
    if (resolved.kind === 'custom' && resolved.root !== null) {
      expect(resolved.root).toBe(path.join(await fs.promises.realpath(candidate), orgId));
    }
    const rootResolved = await store.resolveLibraryRoot(GHOST_ID);
    expect(rootResolved.kind).toBe('default');
    const bad = await store.setBinding('_ns/acme/mivo-canvas', candidate);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errorCode).toBe('PATH_INVALID');
  });

  it('relocates a custom binding key and folder after an in-place instance moves', async () => {
    const store = new LibraryBindingStore(deps);
    const fromId = 'hello';
    const toId = '_ns__acme__hello';
    const set = await store.setBinding(fromId, candidate);
    expect(set.ok).toBe(true);
    const fromRoot = path.join(await fs.promises.realpath(candidate), fromId);
    await fs.promises.mkdir(fromRoot, { recursive: true });
    await fs.promises.writeFile(path.join(fromRoot, 'keep.txt'), 'org');
    await store.relocateBinding(fromId, toId);
    expect(await store.getBinding(fromId)).toBeNull();
    expect(await store.getBinding(toId)).not.toBeNull();
    const resolved = await store.resolveLibraryRoot(toId);
    expect(resolved.kind).toBe('custom');
    if (resolved.kind === 'custom' && resolved.root !== null) {
      expect(resolved.root).toBe(path.join(await fs.promises.realpath(candidate), toId));
      await expect(fs.promises.readFile(path.join(resolved.root, 'keep.txt'), 'utf8')).resolves.toBe('org');
    }
  });

  it('refuses to relocate a binding onto an existing destination', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    await store.setBinding('_ns__acme__hello', candidate);
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow(
      'library binding destination already exists',
    );
    expect(await store.getBinding('hello')).not.toBeNull();
  });

  it('detects a binding conflict before moving the plugin directory', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    await store.setBinding('_ns__acme__hello', candidate);
    await expect(store.assertCanRelocateBinding('hello', '_ns__acme__hello')).rejects.toThrow(
      'library binding destination already exists',
    );
    expect(await store.getBinding('hello')).not.toBeNull();
  });


  it('refuses to relocate onto an existing custom library folder without deleting source', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    const fromRoot = path.join(await fs.promises.realpath(candidate), 'hello');
    const toRoot = path.join(await fs.promises.realpath(candidate), '_ns__acme__hello');
    await fs.promises.mkdir(fromRoot, { recursive: true });
    await fs.promises.writeFile(path.join(fromRoot, 'keep.txt'), 'org');
    await fs.promises.mkdir(toRoot, { recursive: true });
    await fs.promises.writeFile(path.join(toRoot, 'old.txt'), 'orphan');
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow(
      'library custom root destination already exists',
    );
    expect(await store.getBinding('hello')).not.toBeNull();
    await expect(fs.promises.readFile(path.join(fromRoot, 'keep.txt'), 'utf8')).resolves.toBe('org');
    await expect(fs.promises.readFile(path.join(toRoot, 'old.txt'), 'utf8')).resolves.toBe('orphan');
  });

  it('does not claim an existing destination folder when the source folder is missing', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding('hello', candidate);
    const destination = path.join(await fs.promises.realpath(candidate), '_ns__acme__hello');
    await fs.promises.mkdir(destination);
    await fs.promises.writeFile(path.join(destination, 'keep.txt'), 'other');
    await expect(store.assertCanRelocateBinding('hello', '_ns__acme__hello')).rejects.toThrow(
      'library custom root destination already exists',
    );
    await expect(store.relocateBinding('hello', '_ns__acme__hello')).rejects.toThrow(
      'library custom root destination already exists',
    );
    expect(await store.getBinding('hello')).not.toBeNull();
    expect(await store.getBinding('_ns__acme__hello')).toBeNull();
    await expect(fs.promises.readFile(path.join(destination, 'keep.txt'), 'utf8')).resolves.toBe('other');
  });

  it('重新绑定 generation 递增;撤销后回落默认', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding(GHOST_ID, candidate);
    const second = path.join(tmp, 'picked-parent-2');
    await fs.promises.mkdir(second, { recursive: true });
    const set2 = await store.setBinding(GHOST_ID, second);
    if (set2.ok) expect(set2.record.generation).toBe(2);
    await store.removeBinding(GHOST_ID);
    const resolved = await store.resolveLibraryRoot(GHOST_ID);
    expect(resolved.kind).toBe('default');
  });

  it('目录被删 → disk-missing;同路径删后重建 → POSIX 上 binding-moved', async () => {
    const store = new LibraryBindingStore(deps);
    const set = await store.setBinding(GHOST_ID, candidate);
    expect(set.ok).toBe(true);

    await fs.promises.rm(candidate, { recursive: true });
    const missing = await store.resolveLibraryRoot(GHOST_ID);
    expect(missing.kind).toBe('custom');
    if (missing.kind === 'custom' && missing.root === null) {
      expect(missing.drift).toBe('disk-missing');
    }

    await fs.promises.mkdir(candidate, { recursive: true });
    const rebuilt = await store.resolveLibraryRoot(GHOST_ID);
    expect(rebuilt.kind).toBe('custom');
    if (rebuilt.kind === 'custom' && rebuilt.root === null) {
      expect(rebuilt.drift).toBe('binding-moved');
    }
  });

  it('binding 文件损坏 → 回落默认根且不抛(数据本体不动)', async () => {
    const store = new LibraryBindingStore(deps);
    await store.setBinding(GHOST_ID, candidate);
    await fs.promises.writeFile(bindingFile, '{corrupt', 'utf8');
    const resolved = await store.resolveLibraryRoot(GHOST_ID);
    expect(resolved.kind).toBe('default');
  });
});

describe('validateLibraryCandidateLocation', () => {
  let tmp: string;
  let managedRoot: string;
  let deps: LibraryBindingDeps;

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-candidate-'));
    managedRoot = path.join(tmp, 'managed');
    await fs.promises.mkdir(managedRoot, { recursive: true });
    deps = {
      getFile: () => path.join(tmp, 'binding.json'),
      getManagedRoots: () => [managedRoot],
      getDefaultRoot: (ghostId) => path.join(tmp, 'default', ghostId),
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  it('合法目录通过并创建库根路径;返回 libraryRoot', async () => {
    const res = await validateLibraryCandidateLocation({
      candidate: path.join(tmp, 'plain-dir'),
      ghostId: GHOST_ID,
      deps,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.libraryRoot).toBe(path.join(tmp, 'plain-dir', GHOST_ID));
  });

  it('受管根内拒绝;UNC 网络路径拒绝;相对路径拒绝', async () => {
    const inside = await validateLibraryCandidateLocation({
      candidate: path.join(managedRoot, 'sub'),
      ghostId: GHOST_ID,
      deps,
    });
    expect(inside.ok).toBe(false);
    if (!inside.ok) expect(inside.errorCode).toBe('PATH_INVALID');

    const unc = await validateLibraryCandidateLocation({
      candidate: '\\\\server\\share',
      ghostId: GHOST_ID,
      deps,
    });
    expect(unc.ok).toBe(false);
    if (!unc.ok && process.platform === 'win32') {
      expect(unc.message).toContain('网络');
    }

    const rel = await validateLibraryCandidateLocation({ candidate: 'relative/path', ghostId: GHOST_ID, deps });
    expect(rel.ok).toBe(false);
  });

  it('云同步目录特征 → 强警告但放行', async () => {
    const res = await validateLibraryCandidateLocation({
      candidate: path.join(tmp, 'My Dropbox Files'),
      ghostId: GHOST_ID,
      deps,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.warnings.length).toBe(1);
  });

  it('磁盘余量低于阈值 → DISK_FULL', async () => {
    const res = await validateLibraryCandidateLocation({
      candidate: path.join(tmp, 'small-disk'),
      ghostId: GHOST_ID,
      deps,
      getDiskFreeBytes: async () => 1024,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errorCode).toBe('DISK_FULL');
  });

  it('探针文件 stat 返回 ino=0n → PATH_INVALID（提示换到本机硬盘）且关闭并删除探针', async () => {
    const targetDir = path.join(tmp, 'zero-ino-disk');
    const realOpen = fs.promises.open.bind(fs.promises);
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    let probedPath: string | null = null;
    let statOptions: unknown;
    const events: string[] = [];

    vi.spyOn(fs.promises, 'open').mockImplementation(async (filePath, ...rest) => {
      const fh = await realOpen(filePath, ...rest);
      const p = String(filePath);
      if (path.basename(p).startsWith('.cindy-probe-')) {
        probedPath = p;
        const realStat = fh.stat.bind(fh);
        vi.spyOn(fh, 'stat').mockImplementation((async (opts?: fs.StatOptions) => {
          events.push('stat');
          statOptions = opts;
          if (opts?.bigint) {
            const st = await realStat({ bigint: true });
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
          }
          return realStat(opts);
        }) as typeof fh.stat);
        const realClose = fh.close.bind(fh);
        vi.spyOn(fh, 'close').mockImplementation(async () => {
          events.push('close');
          return realClose();
        });
      }
      return fh;
    });
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (filePath) => {
      if (probedPath !== null && String(filePath) === probedPath) {
        events.push('unlink');
      }
      return realUnlink(filePath);
    });

    const res = await validateLibraryCandidateLocation({
      candidate: targetDir,
      ghostId: GHOST_ID,
      deps,
    });
    expect(res).toEqual({
      ok: false,
      errorCode: 'PATH_INVALID',
      reason: 'NO_FILE_IDENTITY',
      message: '该磁盘不提供文件身份信息，作品库无法在这里可靠读写；请选择本机硬盘上的目录（NTFS / APFS）',
    });
    const i18n = createMainI18n(() => ['en']);
    expect(toLibraryValidationMessage(res as Exclude<typeof res, { ok: true }>, (key) => i18n.t(key, 'en'))).toBe(
      'This disk does not provide file IDs, so the library cannot be read or written reliably here. Choose a location on a local drive (NTFS / APFS).',
    );
    expect(statOptions).toEqual({ bigint: true });
    expect(probedPath).not.toBeNull();
    expect(fs.existsSync(probedPath!)).toBe(false);
    expect(await fs.promises.readdir(targetDir)).toEqual([]);
    expect(events).toEqual(['stat', 'close', 'unlink']);
  });

  it('探针文件 stat 失败 → LIBRARY_UNAVAILABLE 且关闭并清理探针', async () => {
    const targetDir = path.join(tmp, 'stat-fail-disk');
    const realOpen = fs.promises.open.bind(fs.promises);
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    let probedPath: string | null = null;
    const events: string[] = [];

    vi.spyOn(fs.promises, 'open').mockImplementation(async (filePath, ...rest) => {
      const fh = await realOpen(filePath, ...rest);
      const p = String(filePath);
      if (path.basename(p).startsWith('.cindy-probe-')) {
        probedPath = p;
        vi.spyOn(fh, 'stat').mockImplementation((async () => {
          events.push('stat');
          throw Object.assign(new Error('probe stat EIO'), { code: 'EIO' });
        }) as typeof fh.stat);
        const realClose = fh.close.bind(fh);
        vi.spyOn(fh, 'close').mockImplementation(async () => {
          events.push('close');
          return realClose();
        });
      }
      return fh;
    });
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (filePath) => {
      if (probedPath !== null && String(filePath) === probedPath) {
        events.push('unlink');
      }
      return realUnlink(filePath);
    });

    const res = await validateLibraryCandidateLocation({
      candidate: targetDir,
      ghostId: GHOST_ID,
      deps,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errorCode).toBe('LIBRARY_UNAVAILABLE');
      expect(res.message).toContain('probe stat EIO');
    }
    expect(probedPath).not.toBeNull();
    expect(fs.existsSync(probedPath!)).toBe(false);
    expect(await fs.promises.readdir(targetDir)).toEqual([]);
    expect(events).toEqual(['stat', 'close', 'unlink']);
  });

  it('换盘提示在每种界面语言都有译文；没有 reason 的失败沿用原 message', () => {
    const i18n = createMainI18n(() => ['en']);
    const key = 'settings.ghosts.library.noFileIdentity';
    const zhCN = i18n.t(key, 'zh-CN');
    expect(zhCN).toBe('该磁盘不提供文件身份信息，作品库无法在这里可靠读写；请选择本机硬盘上的目录（NTFS / APFS）');
    for (const locale of SUPPORTED_LOCALES) {
      const text = toLibraryValidationMessage(
        { message: '中文兜底', reason: 'NO_FILE_IDENTITY' },
        (k) => i18n.t(k, locale),
      );
      expect(text, locale).not.toBe(key);
      expect(text, locale).toContain('NTFS / APFS');
      if (!locale.startsWith('zh')) expect(text, locale).not.toBe(zhCN);
    }
    expect(toLibraryValidationMessage({ message: '目录必须是绝对路径' }, (k) => i18n.t(k, 'en'))).toBe('目录必须是绝对路径');
  });

  it('目标为当前作品库自身、子目录、父目录或符号链接指向内部 → PATH_INVALID；同级前缀相似目录放行', async () => {
    const currentLibraryRoot = path.join(tmp, 'external', GHOST_ID);
    await fs.promises.mkdir(path.join(currentLibraryRoot, 'sub'), { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const linkToCurrent = path.join(tmp, 'link-current');
    await fs.promises.symlink(currentLibraryRoot, linkToCurrent, linkType);

    for (const bad of [
      currentLibraryRoot,
      `${currentLibraryRoot}${path.sep}`,
      path.join(currentLibraryRoot, 'sub'),
      path.join(currentLibraryRoot, 'uncreated', 'deep'),
      path.dirname(currentLibraryRoot),
      linkToCurrent,
      path.join(linkToCurrent, 'uncreated'),
    ]) {
      const res = await validateLibraryCandidateLocation({
        candidate: bad,
        ghostId: GHOST_ID,
        currentLibraryRoot,
        deps,
      });
      expect(res.ok, bad).toBe(false);
      if (!res.ok) expect(res.errorCode, bad).toBe('PATH_INVALID');
    }
    expect(fs.existsSync(path.join(currentLibraryRoot, 'uncreated'))).toBe(false);

    const sibling = `${currentLibraryRoot}-2`;
    const allowed = await validateLibraryCandidateLocation({
      candidate: sibling,
      ghostId: GHOST_ID,
      currentLibraryRoot,
      deps,
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.libraryRoot).toBe(path.join(sibling, GHOST_ID));
  });

  it('经符号链接配合 .. 穿越回受管目录或当前作品库(含已存在与未创建目标) → PATH_INVALID', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const managedSub = path.join(managedRoot, 'sub');
    const managedTarget = path.join(managedRoot, 'target');
    await fs.promises.mkdir(managedSub, { recursive: true });
    await fs.promises.mkdir(managedTarget, { recursive: true });

    const currentLibraryRoot = path.join(tmp, 'external-lib', GHOST_ID);
    const currentSub = path.join(currentLibraryRoot, 'sub');
    const currentTarget = path.join(currentLibraryRoot, 'target');
    await fs.promises.mkdir(currentSub, { recursive: true });
    await fs.promises.mkdir(currentTarget, { recursive: true });

    const externalDir = path.join(tmp, 'external');
    await fs.promises.mkdir(path.join(externalDir, 'target'), { recursive: true });
    const linkToManaged = path.join(externalDir, 'link-managed');
    const linkToCurrent = path.join(externalDir, 'link-current');
    await fs.promises.symlink(managedSub, linkToManaged, linkType);
    await fs.promises.symlink(currentSub, linkToCurrent, linkType);

    const resolvesDotDotThroughLink =
      (await fs.promises.realpath(`${linkToManaged}${path.sep}..`)).toLowerCase() ===
      (await fs.promises.realpath(managedRoot)).toLowerCase();

    const targets = [
      `${linkToManaged}${path.sep}..${path.sep}newdir`,
      `${linkToCurrent}${path.sep}..${path.sep}newdir`,
      ...(resolvesDotDotThroughLink
        ? [
          `${linkToManaged}${path.sep}..`,
          `${linkToManaged}${path.sep}..${path.sep}target`,
          `${linkToCurrent}${path.sep}..`,
          `${linkToCurrent}${path.sep}..${path.sep}target`,
          `${linkToCurrent}${path.sep}..${path.sep}..`,
        ]
        : []),
    ];

    for (const bad of targets) {
      const res = await validateLibraryCandidateLocation({
        candidate: bad,
        ghostId: GHOST_ID,
        currentLibraryRoot,
        deps,
      });
      expect(res.ok, bad).toBe(false);
      if (!res.ok) expect(res.errorCode, bad).toBe('PATH_INVALID');
    }
    expect(fs.existsSync(path.join(managedRoot, 'newdir'))).toBe(false);
    expect(fs.existsSync(path.join(currentLibraryRoot, 'newdir'))).toBe(false);
  });

  it('受管目录为符号链接别名且候选路径含链接/.. 写回受管目录时 → PATH_INVALID；普通符号链接目标放行', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const realManaged = path.join(tmp, 'real-managed');
    const managedAlias = path.join(tmp, 'user-data-alias');
    const managedNew = path.join(realManaged, 'new');
    const externalDir = path.join(tmp, 'external-target');
    const externalSub = path.join(externalDir, 'sub');
    await fs.promises.mkdir(managedNew, { recursive: true });
    await fs.promises.mkdir(externalSub, { recursive: true });
    await fs.promises.symlink(realManaged, managedAlias, linkType);

    const linkInManaged = path.join(realManaged, 'link');
    await fs.promises.symlink(externalSub, linkInManaged, linkType);

    const aliasedDeps: LibraryBindingDeps = {
      ...deps,
      getManagedRoots: () => [managedAlias],
    };

    const bad = `${linkInManaged}${path.sep}..${path.sep}new`;
    const rejected = await validateLibraryCandidateLocation({
      candidate: bad,
      ghostId: GHOST_ID,
      deps: aliasedDeps,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.errorCode).toBe('PATH_INVALID');
    expect(fs.existsSync(path.join(externalDir, 'new'))).toBe(false);

    const normalLink = path.join(tmp, 'normal-external-link');
    await fs.promises.symlink(externalSub, normalLink, linkType);
    const allowed = await validateLibraryCandidateLocation({
      candidate: normalLink,
      ghostId: GHOST_ID,
      deps: aliasedDeps,
    });
    expect(allowed.ok).toBe(true);
  });

  it('tolerates reboot st_dev drift for custom binding and interrupted pendingRelocation while rejecting volume-root legacy swap, recreated dir, and same-run drift', async () => {
    if (process.platform === 'win32') return;
    const candidate = path.join(tmp, 'picked-parent');
    await fs.promises.mkdir(candidate, { recursive: true });
    const store = new LibraryBindingStore(deps);
    const boundA = await store.setBinding('plugin-a', candidate);
    expect(boundA.ok).toBe(true);
    if (!boundA.ok) throw new Error('expected binding');
    expect(boundA.record.identity?.birthtimeNs).toMatch(/^[1-9][0-9]*$/);
    await fs.promises.mkdir(path.join(candidate, 'plugin-a'));
    await fs.promises.writeFile(path.join(candidate, 'plugin-a', 'keep.txt'), 'a');
    await store.markLibraryReady('plugin-a');
    expect((await store.setBinding('plugin-b', candidate)).ok).toBe(true);

    const realCandidate = await fs.promises.realpath(candidate);
    const realParent = path.dirname(realCandidate);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    const realStat = fs.promises.stat.bind(fs.promises);
    const realDev = (await realLstat(realCandidate, { bigint: true })).dev;
    let devShift = 0n;
    let simulateVolumeRoot = false;
    let birthOverride: bigint | null = null;
    const rewriteStat = <T extends fs.Stats | fs.BigIntStats>(target: string, stat: T): T => {
      const resolved = path.resolve(target);
      const isCandidateOrChild = resolved === realCandidate || resolved.startsWith(realCandidate + path.sep);
      const isParent = resolved === realParent;
      if (!isCandidateOrChild && !isParent) return stat;
      let nextDev = typeof stat.dev === 'bigint' ? stat.dev : BigInt(stat.dev);
      if (isCandidateOrChild || (isParent && !simulateVolumeRoot)) {
        if (nextDev === realDev) nextDev = realDev + devShift;
      }
      const hasBirth = 'birthtimeNs' in stat && typeof stat.birthtimeNs === 'bigint';
      const nextBirth = isCandidateOrChild && birthOverride !== null
        ? birthOverride
        : (hasBirth ? stat.birthtimeNs : undefined);
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        dev: typeof stat.dev === 'bigint' ? nextDev : Number(nextDev),
        ...(hasBirth && nextBirth !== undefined ? { birthtimeNs: nextBirth } : {}),
      });
    };
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      const st = await realLstat(target, options as never);
      return typeof target === 'string' ? rewriteStat(target, st) : st;
    }) as typeof fs.promises.lstat);
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
      const st = await realStat(target, options as never);
      return typeof target === 'string' ? rewriteStat(target, st) : st;
    }) as typeof fs.promises.stat);

    devShift = 7n;
    const resolvedAfterReboot = await store.resolveLibraryRoot('plugin-a');
    expect(resolvedAfterReboot).toMatchObject({ kind: 'custom', root: path.join(realCandidate, 'plugin-a') });

    const legacyRecord = {
      ...boundA.record,
      identity: { dev: boundA.record.identity!.dev, ino: boundA.record.identity!.ino },
    };
    expect(await store.resolveSnapshotRoot('plugin-a', legacyRecord)).toMatchObject({
      kind: 'custom',
      root: path.join(realCandidate, 'plugin-a'),
    });
    simulateVolumeRoot = true;
    expect(await store.resolveSnapshotRoot('plugin-a', legacyRecord)).toMatchObject({
      kind: 'custom',
      root: null,
      drift: 'binding-moved',
    });
    expect(await store.resolveSnapshotRoot('plugin-a', boundA.record)).toMatchObject({
      kind: 'custom',
      root: path.join(realCandidate, 'plugin-a'),
    });
    birthOverride = BigInt(boundA.record.identity!.birthtimeNs!) + 9999n;
    expect(await store.resolveSnapshotRoot('plugin-a', boundA.record)).toMatchObject({
      kind: 'custom',
      root: null,
      drift: 'binding-moved',
    });
    simulateVolumeRoot = false;
    birthOverride = 0n;
    expect(await store.resolveSnapshotRoot('plugin-a', legacyRecord)).toMatchObject({
      kind: 'custom',
      root: null,
      drift: 'binding-moved',
    });
    birthOverride = null;

    const bindingFilePath = deps.getFile();
    const raw = JSON.parse(await fs.promises.readFile(bindingFilePath, 'utf8'));
    const libStatBefore = await realLstat(path.join(realCandidate, 'plugin-a'), { bigint: true });
    raw.pendingRelocation = {
      version: 1,
      ownerFile: path.resolve(bindingFilePath),
      fromGhostId: 'plugin-a',
      toGhostId: '_ns__acme__plugin-a',
      record: raw.bindings['plugin-a'],
      rootIdentity: raw.bindings['plugin-a'].identity,
      libraryIdentity: {
        dev: Number(libStatBefore.dev),
        ino: Number(libStatBefore.ino),
        birthtimeNs: libStatBefore.birthtimeNs.toString(),
      },
    };
    await fs.promises.writeFile(bindingFilePath, JSON.stringify(raw, null, 2));
    expect(await store.getBinding('plugin-b')).not.toBeNull();
    expect(await store.getBinding('_ns__acme__plugin-a')).not.toBeNull();
    expect(await store.getBinding('plugin-a')).toBeNull();
    expect(await fs.promises.readFile(path.join(realCandidate, '_ns__acme__plugin-a', 'keep.txt'), 'utf8')).toBe('a');

    const freshStore = new LibraryBindingStore(deps);
    const currentRecord = (await freshStore.getBinding('_ns__acme__plugin-a'))!;
    const libNow = await realLstat(path.join(realCandidate, '_ns__acme__plugin-a'), { bigint: true });
    const raw2 = JSON.parse(await fs.promises.readFile(bindingFilePath, 'utf8'));
    raw2.pendingRelocation = {
      version: 1,
      ownerFile: path.resolve(bindingFilePath),
      fromGhostId: '_ns__acme__plugin-a',
      toGhostId: 'plugin-a',
      record: currentRecord,
      rootIdentity: currentRecord.identity,
      libraryIdentity: {
        dev: Number(libNow.dev),
        ino: Number(libNow.ino),
        birthtimeNs: libNow.birthtimeNs.toString(),
      },
    };
    await fs.promises.writeFile(bindingFilePath, JSON.stringify(raw2, null, 2));
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      const out = await realRename(from, to);
      if (String(from) === path.join(realCandidate, '_ns__acme__plugin-a')) {
        devShift += 5n;
      }
      return out;
    });
    await expect(freshStore.getBinding('plugin-b')).rejects.toThrow(/library relocation root identity changed/);
    renameSpy.mockRestore();

    devShift = 0n;
    const freshBinding = (await store.resolveSnapshotRoot('plugin-b', {
      ...boundA.record,
      identity: boundA.record.identity,
    }));
    expect(freshBinding.root).not.toBeNull();
    await fs.promises.rm(realCandidate, { recursive: true, force: true });
    await fs.promises.mkdir(realCandidate, { recursive: true });
    expect(await store.resolveSnapshotRoot('plugin-b', boundA.record)).toMatchObject({
      kind: 'custom',
      root: null,
      drift: 'binding-moved',
    });
  });
});
