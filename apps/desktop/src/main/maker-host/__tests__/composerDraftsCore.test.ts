import { constants, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_MAX_ENTRIES,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_TTL_MS,
  buildAttachmentOssRef,
  type ComposerDraftChangedEvent,
} from '@cindy/device-link';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import * as pinnedDirectory from '../../utils/pinnedDirectory.js';
import {
  createComposerDraftStore,
  sanitizeDraftAttachmentSegment,
} from '../composerDraftsCore.js';
import { cleanupDraftStagedFile, copyDraftStagedFile, draftStagedPathKey } from '../remoteOutboxStoreCore.js';

const BLOB_A = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const BLOB_B = `cindy-media://blobs/${'b'.repeat(64)}.jpg`;

describe('composerDraftsCore', () => {
  let tmpDir: string;
  let owner: string;
  let clock: number;
  let events: ComposerDraftChangedEvent[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-drafts-core-'));
    owner = 'owner-a';
    await fs.mkdir(path.join(tmpDir, owner));
    await fs.mkdir(path.join(tmpDir, 'owner-b'));
    clock = 1_700_000_000_000;
    events = [];
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeStore(overrides?: Partial<Parameters<typeof createComposerDraftStore>[0]>) {
    return createComposerDraftStore({
      resolveOwnerScope: () => owner,
      resolveProfileRoot: () => tmpDir,
      resolveFilePath: () => path.join(tmpDir, owner, 'composer-drafts.json'),
      now: () => clock,
      onChanged: (event) => events.push(event),
      ...overrides,
    });
  }

  it.each(['file', 'directory'] as const)('rejects a %s link into another owner before reading or publishing', async kind => {
    owner = 'owner-b';
    await makeStore().mutate({ op: 'setText', sessionKey: 'private', text: 'second account' }, { caller: 'local' });
    const destination = path.join(tmpDir, owner);
    const filename = 'composer-drafts.json';
    const before = await fs.readFile(path.join(destination, filename));
    owner = 'owner-a';
    const directory = path.join(tmpDir, owner);
    if (kind === 'file') await fs.symlink(path.join(destination, filename), path.join(directory, filename));
    else {
      await fs.rmdir(directory);
      await fs.symlink(destination, directory, 'junction');
    }
    const store = makeStore();
    await expect(store.listSnapshot()).rejects.toThrow();
    await expect(store.mutate({ op: 'setText', sessionKey: 'private', text: 'changed' }, { caller: 'local' })).rejects.toThrow();
    expect(await fs.readFile(path.join(destination, filename))).toEqual(before);
  });

  it('keeps temporary draft files in the pinned owner directory during creation', async () => {
    const dir = path.join(tmpDir, owner);
    const moved = path.join(tmpDir, 'original');
    const replacement = path.join(tmpDir, 'owner-b');
    const store = makeStore();
    await store.list();
    const open = fs.open.bind(fs);
    const spy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      await fs.rename(dir, moved);
      await fs.symlink(replacement, dir, 'junction');
      return open(...args);
    });
    try {
      await expect(store.mutate({ op: 'setText', sessionKey: 'one', text: 'updated' }, { caller: 'local' })).rejects.toThrow();
      expect(await fs.readdir(replacement)).toEqual([]);
      const original = await fs.stat(moved).then(() => moved, () => dir);
      expect(await fs.readdir(original)).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it('publishes only in the pinned directory if its name changes before rename', async () => {
    const dir = path.join(tmpDir, owner);
    const moved = path.join(tmpDir, 'original');
    const replacement = path.join(tmpDir, 'owner-b');
    const identity = await fs.stat(dir, { bigint: true });
    const rename = fs.rename.bind(fs);
    const publish = pinnedDirectory.replacePinnedSibling;
    const spy = vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementationOnce(async (src, dest, ...rest) => {
      await rename(dir, moved);
      await fs.symlink(replacement, dir, 'junction');
      const parent = await fs.stat(path.dirname(String(dest)), { bigint: true });
      expect([parent.dev, parent.ino]).toEqual([identity.dev, identity.ino]);
      return publish(src, dest, ...rest);
    });
    try {
      await expect(makeStore().mutate({ op: 'setText', sessionKey: 'one', text: 'updated' }, { caller: 'local' })).rejects.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(replacement)).toEqual([]);
      if (process.platform !== 'win32') expect(await fs.readdir(moved)).toEqual(['composer-drafts.json']);
    } finally { spy.mockRestore(); }
  });

  it('preserves the cold file on a read failure and retries before the next edit', async () => {
    const writer = makeStore();
    const local = { caller: 'local' } as const;
    for (const key of ['one', 'two', 'cleared']) {
      await writer.mutate({ op: 'setText', sessionKey: key, text: key }, local);
    }
    await writer.clearForLifecycle('cleared', 'sent');
    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    const original = await fs.readFile(file);
    const reader = makeStore();
    const read = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(Object.assign(new Error(), { code: 'EIO' }));
    try {
      await expect(reader.list()).rejects.toThrow();
    } finally {
      read.mockRestore();
    }
    expect(await fs.readFile(file)).toEqual(original);
    await reader.mutate({ op: 'setText', sessionKey: 'three', text: 'three' }, local);
    const snapshot = await makeStore().list();
    expect(snapshot.drafts.map(row => row.text).sort()).toEqual(['one', 'three', 'two']);
    expect(snapshot.clearedBySessionKey!.cleared).toBe(clock);
  });

  it.each([
    ['list', false], ['listSnapshot', false], ['list', true], ['listSnapshot', true],
    ['list', 'missing file'], ['list', 'close'], ['listSnapshot', 'close'],
  ] as const)(
    'rejects a changed directory identity during cold %s (restored before delivery = %s)', async (method, earlyRestore) => {
      const dir = path.join(tmpDir, owner);
      const file = path.join(dir, 'composer-drafts.json');
      const stagedPath = path.join(dir, 'important.pdf');
      await fs.writeFile(stagedPath, 'attachment');
      const seed = makeStore();
      const local = { caller: 'local' } as const;
      await seed.mutate({ op: 'setText', sessionKey: 'important', text: 'important' }, local);
      await seed.mutate({ op: 'addAttachment', sessionKey: 'important', attachment: {
        id: 'pdf', name: 'important.pdf', stagedPath, mimeType: 'application/pdf', ext: '.pdf', size: 10, category: 'pdf',
      } }, local);
      await seed.clearForLifecycle('cleared', 'sent');
      const original = await seed.list();
      const bytes = await fs.readFile(file);
      const other = path.join(tmpDir, 'owner-b');
      const saved = path.join(tmpDir, 'saved');
      if (earlyRestore !== 'missing file') {
        await fs.writeFile(path.join(other, path.basename(file)), JSON.stringify({ version: 1, drafts: {}, nextRevision: 1 }));
      }
      const reader = makeStore();
      let swapped = false;
      const swap = async () => {
        if (swapped) return;
        await fs.rename(dir, saved);
        await fs.rename(other, dir);
        swapped = true;
      };
      const restore = async () => {
        await fs.rename(dir, other);
        await fs.rename(saved, dir);
        swapped = false;
      };
      const open = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
        await swap();
        const handle = await open(...args);
        if (earlyRestore === 'close') {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
            await close();
            await restore();
          });
        }
        return handle;
      });
      const readFile = fs.readFile.bind(fs);
      const read = vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args) => {
        await swap();
        const data = await readFile(...args);
        if (earlyRestore === true) await restore();
        return data;
      });
      const readdir = fs.readdir.bind(fs);
      const scan = vi.spyOn(fs, 'readdir').mockImplementationOnce(async (...args) => {
        const entries = await readdir(...args);
        if (earlyRestore === 'missing file') await restore();
        return entries;
      });
      try {
        if (earlyRestore === 'close') {
          const [result] = await Promise.allSettled([reader[method]()]);
          expect.soft(result).toMatchObject({ status: 'rejected', reason: { code: 'PRECONDITION_FAILED' } });
        } else {
          await expect(reader[method]()).rejects.toThrow();
        }
      } finally {
        read.mockRestore();
        openSpy.mockRestore();
        scan.mockRestore();
        if (swapped) await restore();
      }
      expect(await fs.readFile(file)).toEqual(bytes);
      await reader.mutate({ op: 'setText', sessionKey: 'new', text: 'third' }, local);
      const after = await makeStore().list();
      expect(after.drafts).toContainEqual(original.drafts[0]);
      expect(after.drafts.map(d => d.text).sort()).toEqual(['important', 'third']);
      expect(after.clearedBySessionKey).toEqual(original.clearedBySessionKey);
      expect(await fs.readFile(stagedPath, 'utf8')).toBe('attachment');
    },
  );

  it('refuses a cached write when only the ancestor directory identity changed', async () => {
    const ancestor = path.join(tmpDir, 'active');
    const moved = path.join(tmpDir, 'previous');
    await fs.mkdir(ancestor);
    const dir = path.join(ancestor, owner);
    await fs.rename(path.join(tmpDir, owner), dir);
    const file = path.join(dir, 'composer-drafts.json');
    const store = makeStore({ resolveFilePath: () => file });
    const setText = (text: string) => store.mutate({ op: 'setText', sessionKey: 'task', text }, { caller: 'local' });
    await setText('original');
    const bytes = await fs.readFile(file);
    await fs.rename(ancestor, moved);
    await fs.mkdir(ancestor);
    await fs.rename(path.join(moved, owner), dir);
    await expect(setText('replacement')).rejects.toThrow();
    expect(await fs.readFile(file)).toEqual(bytes);
    expect(events).toHaveLength(1);
  });

  it.each(['setText', 'addAttachment'] as const)('recovers on retry after a %s is refused for a replaced ancestor', async (firstOp) => {
    const ancestor = path.join(tmpDir, 'active');
    const moved = path.join(tmpDir, 'previous');
    await fs.mkdir(ancestor);
    const dir = path.join(ancestor, owner);
    await fs.rename(path.join(tmpDir, owner), dir);
    const file = path.join(dir, 'composer-drafts.json');
    const store = makeStore({ resolveFilePath: () => file });
    const local = { caller: 'local' } as const;
    await store.mutate({ op: 'setText', sessionKey: 'task', text: 'original' }, local);
    await fs.rename(ancestor, moved);
    await fs.mkdir(ancestor);
    await fs.rename(path.join(moved, owner), dir);
    const stagedPath = path.join(dir, 'retry.pdf');
    await fs.writeFile(stagedPath, 'attachment');
    await expect(firstOp === 'setText'
      ? store.mutate({ op: 'setText', sessionKey: 'task', text: 'refused' }, local)
      : store.mutate({ op: 'addAttachment', sessionKey: 'task', attachment: {
        id: 'pdf', name: 'retry.pdf', stagedPath, mimeType: 'application/pdf', ext: '.pdf', size: 10, category: 'pdf',
      } }, local)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await store.mutate({ op: 'setText', sessionKey: 'task', text: 'retried' }, local);
    expect((await store.list()).drafts.map(row => row.text)).toEqual(['retried']);
    expect((await makeStore({ resolveFilePath: () => file }).list()).drafts.map(row => row.text)).toEqual(['retried']);
  });

  it.each([
    ['future version', JSON.stringify({ version: 2, drafts: {}, futureField: 'retain me' }), 'UNSUPPORTED_CAPABILITY'],
    ['truncated bytes', '{"version":1,', 'INTERNAL'],
    ['invalid drafts', '{"version":1,"drafts":[]}', 'INTERNAL'],
  ])('preserves %s across every first access', async (_label, bytes, code) => {
    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    await fs.writeFile(file, bytes);
    const materializeAttachment = vi.fn();
    const cleanupMaterializedAttachment = vi.fn();
    const local = { caller: 'local' } as const;
    const readOrWrite = [
      (s: ReturnType<typeof makeStore>) => s.listSnapshot(),
      (s: ReturnType<typeof makeStore>) => s.get('task'),
      (s: ReturnType<typeof makeStore>) => s.mutate({ op: 'setText', sessionKey: 'task', text: 'edit' }, local),
      (s: ReturnType<typeof makeStore>) => s.mutate({ op: 'importLegacy', entries: [
        { sessionKey: 'task', text: 'old', updatedAt: clock },
      ] }, local),
      (s: ReturnType<typeof makeStore>) => s.clearForLifecycle('task', 'deleted'),
      (s: ReturnType<typeof makeStore>) => s.mutate({ op: 'addAttachment', sessionKey: 'task',
        attachment: { id: 'pdf', name: 'a.pdf', mimeType: 'application/pdf', ext: '.pdf', category: 'pdf',
          size: 3, remoteRef: buildAttachmentOssRef({ ossKey: 'mock/a.pdf', originalName: 'a.pdf' }) },
      }, { caller: 'remote' }),
    ];
    for (const first of readOrWrite) {
      await expect(first(makeStore({ materializeAttachment, cleanupMaterializedAttachment }))).rejects.toMatchObject({ code });
      expect(await fs.readFile(file, 'utf8')).toBe(bytes);
    }
    expect(materializeAttachment).not.toHaveBeenCalled();
    expect(cleanupMaterializedAttachment).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('initializes only a missing file in the confirmed owner directory', async () => {
    const store = makeStore();
    expect(await store.listSnapshot()).toEqual({ drafts: [], clearedBySessionKey: {}, revision: 0 });
    expect(await fs.readdir(path.join(tmpDir, owner))).toEqual([]);
    await fs.symlink('absent', path.join(tmpDir, owner, 'composer-drafts.json'), 'file');
    await expect(store.listSnapshot()).rejects.toMatchObject({ code: 'INTERNAL' });
    owner = 'absent-owner';
    expect(await store.listSnapshot()).toEqual({ drafts: [], clearedBySessionKey: {}, revision: 0 });
    await expect(fs.lstat(path.join(tmpDir, owner))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads a missing owner directory as empty without creating it', async () => {
    owner = 'fresh-owner';
    const store = makeStore();
    const empty = { drafts: [], clearedBySessionKey: {}, revision: 0 };
    expect(await store.get('task')).toEqual({ sessionKey: 'task', draft: null, revision: 0 });
    expect(await store.list()).toEqual(empty);
    expect(await store.listSnapshot()).toEqual(empty);
    expect(await makeStore().listSnapshot()).toEqual(empty);
    await expect(fs.lstat(path.join(tmpDir, owner))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['setText', false], ['setText', true], ['addAttachment', true],
  ] as const)('creates a missing owner directory on the first %s (after a read = %s)', async (op, readFirst) => {
    owner = 'fresh-owner';
    const dir = path.join(tmpDir, 'nested', owner);
    const file = path.join(dir, 'composer-drafts.json');
    const stagedPath = path.join(tmpDir, 'first.pdf');
    await fs.writeFile(stagedPath, 'attachment');
    const store = makeStore({ resolveFilePath: () => file });
    const local = { caller: 'local' } as const;
    if (readFirst) expect((await store.list()).drafts).toEqual([]);
    await store.mutate(op === 'setText'
      ? { op: 'setText', sessionKey: 'task', text: 'first' }
      : { op: 'addAttachment', sessionKey: 'task', attachment: {
        id: 'pdf', name: 'first.pdf', stagedPath, mimeType: 'application/pdf', ext: '.pdf', size: 10, category: 'pdf',
      } }, local);
    if (process.platform !== 'win32') {
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path.dirname(dir))).mode & 0o777).toBe(0o700);
    }
    const reread = await makeStore({ resolveFilePath: () => file }).list();
    if (op === 'setText') expect(reread.drafts.map(row => row.text)).toEqual(['first']);
    else expect(reread.drafts[0].attachments.map(row => row.id)).toEqual(['pdf']);
    await store.mutate({ op: 'setText', sessionKey: 'next', text: 'next' }, local);
    expect((await makeStore({ resolveFilePath: () => file }).list()).drafts.map(row => row.sessionKey).sort()).toEqual(['next', 'task']);
  });

  it.each(['dangling symlink', 'file', 'unreadable'] as const)('refuses a %s in place of the owner directory path', async (kind) => {
    if (kind === 'unreadable' && (process.platform === 'win32' || process.getuid?.() === 0)) return;
    const blocker = path.join(tmpDir, 'blocker');
    if (kind === 'dangling symlink') await fs.symlink(path.join(tmpDir, 'nowhere'), blocker, 'file');
    else if (kind === 'file') await fs.writeFile(blocker, 'not a directory');
    else await fs.mkdir(blocker, { mode: 0o000 });
    const file = path.join(blocker, owner, 'composer-drafts.json');
    const store = makeStore({ resolveFilePath: () => file });
    try {
      await expect(store.list()).rejects.toMatchObject({ code: 'INTERNAL' });
      await expect(store.mutate({ op: 'setText', sessionKey: 'task', text: 'x' }, { caller: 'local' }))
        .rejects.toMatchObject({ code: 'INTERNAL' });
    } finally {
      if (kind === 'unreadable') await fs.chmod(blocker, 0o700);
    }
    await expect(fs.lstat(path.join(tmpDir, 'nowhere'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (kind === 'unreadable') expect(await fs.readdir(blocker)).toEqual([]);
  });

  it('refuses a cached missing-directory write after another writer creates the draft file', async () => {
    owner = 'fresh-owner';
    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    const store = makeStore();
    const local = { caller: 'local' } as const;
    expect((await store.list()).drafts).toEqual([]);
    await makeStore().mutate({ op: 'setText', sessionKey: 'external', text: 'external' }, local);
    const bytes = await fs.readFile(file);
    await expect(store.mutate({ op: 'setText', sessionKey: 'mine', text: 'mine' }, local))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await fs.readFile(file)).toEqual(bytes);
    await store.mutate({ op: 'setText', sessionKey: 'mine', text: 'mine' }, local);
    expect((await makeStore().list()).drafts.map(row => row.text).sort()).toEqual(['external', 'mine']);
  });

  it.each([['0755', 0o755], ['0777', 0o777]] as const)('refuses to adopt an owner directory created concurrently with mode %s', async (_label, mode) => {
    owner = 'fresh-owner';
    const dir = path.join(tmpDir, owner);
    const file = path.join(dir, 'composer-drafts.json');
    const store = makeStore();
    const local = { caller: 'local' } as const;
    expect((await store.list()).drafts).toEqual([]);
    let initialMode: number | undefined;
    const realMkdir = fs.mkdir.bind(fs);
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementationOnce(async (target, options) => {
      await realMkdir(dir);
      await fs.chmod(dir, mode);
      initialMode = (await fs.stat(dir)).mode & 0o777;
      return realMkdir(target, options);
    });
    try {
      await expect(store.mutate({ op: 'setText', sessionKey: 'task', text: 'refused' }, local))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      mkdir.mockRestore();
    }
    expect(await fs.readdir(dir)).toEqual([]);
    expect((await fs.stat(dir)).mode & 0o777).toBe(initialMode);
    if (process.platform !== 'win32') expect(initialMode).toBe(mode);
    await store.mutate({ op: 'setText', sessionKey: 'task', text: 'retried' }, local);
    expect((await fs.readFile(file, 'utf8'))).toContain('retried');
  });

  it.each(['its parent is replaced', 'the account boundary starts changing'] as const)('does not create the next level after %s', async (change) => {
    const ancestor = path.join(tmpDir, 'active');
    const moved = path.join(tmpDir, 'previous');
    await fs.mkdir(ancestor);
    owner = 'fresh-owner';
    const file = path.join(ancestor, 'nested', owner, 'composer-drafts.json');
    let boundaryPending = false;
    const store = makeStore({ resolveFilePath: () => file, isBoundaryPending: () => boundaryPending });
    const realMkdir = fs.mkdir.bind(fs);
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementationOnce(async (target, options) => {
      const created = await realMkdir(target, options);
      if (change === 'the account boundary starts changing') {
        boundaryPending = true;
      } else {
        await fs.rename(ancestor, moved);
        await fs.mkdir(path.join(ancestor, 'nested'), { recursive: true, mode: 0o700 });
      }
      return created;
    });
    const windowsDeniesRename = process.platform === 'win32' && change === 'its parent is replaced';
    try {
      await expect(store.mutate({ op: 'setText', sessionKey: 'task', text: 'refused' }, { caller: 'local' }))
        .rejects.toMatchObject({ code: windowsDeniesRename ? expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/) : 'PRECONDITION_FAILED' });
    } finally {
      mkdir.mockRestore();
    }
    expect(await fs.readdir(path.join(ancestor, 'nested'))).toEqual([]);
    if (windowsDeniesRename) await expect(fs.stat(moved)).rejects.toMatchObject({ code: 'ENOENT' });
    else if (change === 'its parent is replaced') expect(await fs.readdir(path.join(moved, 'nested'))).toEqual([]);
  });

  it('refuses the first write when an ancestor is replaced while creating the owner directory', async () => {
    const ancestor = path.join(tmpDir, 'active');
    const moved = path.join(tmpDir, 'previous');
    await fs.mkdir(ancestor);
    owner = 'fresh-owner';
    const file = path.join(ancestor, owner, 'composer-drafts.json');
    const store = makeStore({ resolveFilePath: () => file });
    const local = { caller: 'local' } as const;
    const realMkdir = fs.mkdir.bind(fs);
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementationOnce(async (target, options) => {
      const created = await realMkdir(target, options);
      await fs.rename(ancestor, moved);
      await fs.mkdir(ancestor);
      await fs.rename(path.join(moved, owner), path.join(ancestor, owner));
      return created;
    });
    try {
      await expect(store.mutate({ op: 'setText', sessionKey: 'task', text: 'refused' }, local))
        .rejects.toMatchObject({ code: process.platform === 'win32' ? expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/) : 'PRECONDITION_FAILED' });
      if (process.platform === 'win32') await expect(fs.stat(moved)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      mkdir.mockRestore();
    }
    expect(await fs.readdir(path.join(ancestor, owner))).toEqual([]);
    await store.mutate({ op: 'setText', sessionKey: 'task', text: 'retried' }, local);
    expect((await makeStore({ resolveFilePath: () => file }).list()).drafts.map(row => row.text)).toEqual(['retried']);
  });

  it('projects the latest committed file without publishing or reclaiming any attachment', async () => {
    const parent = path.join(tmpDir, owner);
    const file = path.join(parent, 'composer-drafts.json');
    const media = ['expired.pdf', 'shared.pdf', 'live.pdf'];
    const outbox = path.join(parent, 'desktop-remote-outbox.json');
    await fs.writeFile(outbox, JSON.stringify({ path: path.join(parent, 'shared.pdf') }));
    for (const name of media) await fs.writeFile(path.join(parent, name), name);
    const cleanupMaterializedAttachment = vi.fn(async (att: { stagedPath?: string }) => {
      if (att.stagedPath) await fs.unlink(att.stagedPath);
    });
    const materializeAttachment = vi.fn();
    const store = makeStore({ cleanupMaterializedAttachment, materializeAttachment });
    for (const name of media) {
      await store.mutate({ op: 'addAttachment', sessionKey: name, attachment: {
        id: name, name, mimeType: 'application/pdf', ext: '.pdf', category: 'pdf', size: name.length,
        stagedPath: path.join(parent, name),
      } }, { caller: 'local' });
      if (name === 'shared.pdf') clock += 1;
    }
    clock += COMPOSER_DRAFT_TTL_MS;
    const originals = await Promise.all([file, outbox, ...media.map(name => path.join(parent, name))]
      .map(async target => [target, await fs.readFile(target)] as const));
    const writes = [vi.spyOn(fs, 'mkdir'), vi.spyOn(fs, 'writeFile'), vi.spyOn(fs, 'rename'),
      vi.spyOn(fs, 'copyFile'), vi.spyOn(fs, 'unlink'), vi.spyOn(fs, 'rm')];
    const opens = vi.spyOn(fs, 'open');
    try {
      const n = events.length;
      for (const candidate of [store, makeStore({ cleanupMaterializedAttachment, materializeAttachment })]) {
        expect((await candidate.listSnapshot()).drafts.map(row => row.sessionKey)).toEqual(['live.pdf']);
      }
      for (const spy of writes) expect(spy).not.toHaveBeenCalled();
      for (const [, flags] of opens.mock.calls) {
        if (typeof flags === 'number') {
          const writeFlags = constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND;
          expect(flags & writeFlags).toBe(0);
        } else {
          expect(flags ?? 'r').toMatch(/^rs?$/);
        }
      }
      expect(cleanupMaterializedAttachment).not.toHaveBeenCalled();
      expect(materializeAttachment).not.toHaveBeenCalled();
      expect(events).toHaveLength(n);
      for (const [target, bytes] of originals) expect(await fs.readFile(target)).toEqual(bytes);
    } finally {
      opens.mockRestore();
      for (const spy of writes) spy.mockRestore();
    }
  });

  it('persists text and attachments independently across restarts without overwriting concurrent ops', async () => {
    const store = makeStore();
    const textRes = await store.mutate(
      {
        op: 'setText',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'hello from desktop',
        richDoc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello from desktop' }] }] },
      },
      { caller: 'local', sourceDeviceId: 'mac-1' },
    );
    expect(textRes.applied).toBe(true);
    expect(textRes.revision).toBe(1);

    clock += 500;
    const attRes = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        attachment: {
          id: 'att-1',
          name: 'photo.png',
          mimeType: 'image/png',
          size: 4096,
          ext: '.png',
          category: 'image',
          mediaUrl: BLOB_A,
        },
      },
      { caller: 'remote', sourceDeviceId: 'iphone-1' },
    );
    expect(attRes.applied).toBe(true);
    expect(attRes.draft?.text).toBe('hello from desktop');
    expect(attRes.draft?.richDoc).toBeTruthy();
    expect(attRes.draft?.attachments).toHaveLength(1);
    expect(attRes.draft?.attachments[0]?.mediaUrl).toBe(BLOB_A);
    expect(store.getAllProtectedMediaUrlsSync()).toEqual([BLOB_A]);

    const restarted = makeStore();
    const loaded = await restarted.get(COMPOSER_DRAFT_NEW_SESSION_KEY);
    expect(loaded.draft?.text).toBe('hello from desktop');
    expect(loaded.draft?.attachments).toHaveLength(1);
    expect(restarted.getAllProtectedMediaUrlsSync()).toEqual([BLOB_A]);
  });

  it('withholds media protection when the drafts file cannot be verified instead of reporting no references', async () => {
    expect(makeStore().getAllProtectedMediaUrlsSync()).toEqual([]);
    const store = makeStore();
    await store.mutate({
      op: 'addAttachment',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      attachment: { id: 'att-1', name: 'photo.png', mimeType: 'image/png', size: 4096, ext: '.png', category: 'image', mediaUrl: BLOB_A },
    }, { caller: 'remote', sourceDeviceId: 'iphone-1' });
    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    await fs.link(file, path.join(tmpDir, 'linked-drafts.json'));
    expect(() => makeStore().getAllProtectedMediaUrlsSync()).toThrow();
    expect(() => store.getAllProtectedMediaUrlsSync()).toThrow();
    await fs.unlink(path.join(tmpDir, 'linked-drafts.json'));
    expect(makeStore().getAllProtectedMediaUrlsSync()).toEqual([BLOB_A]);
    await fs.writeFile(file, '{');
    expect(() => makeStore().getAllProtectedMediaUrlsSync()).toThrow();
  });

  it.each(['untraversable', 'linked'] as const)('fails the protection scan when the drafts directory is %s', async kind => {
    const attachment = { id: 'att-1', name: 'photo.png', mimeType: 'image/png', size: 4096, ext: '.png', category: 'image' as const, mediaUrl: BLOB_A };
    await makeStore().mutate({ op: 'addAttachment', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, attachment }, { caller: 'local' });
    if (kind === 'untraversable') {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      await fs.chmod(tmpDir, 0o000);
      try {
        expect(() => makeStore().getAllProtectedMediaUrlsSync()).toThrow();
      } finally { await fs.chmod(tmpDir, 0o700); }
      return;
    }
    const directory = path.join(tmpDir, owner);
    const moved = path.join(tmpDir, 'moved-owner');
    await fs.rename(directory, moved);
    await fs.symlink(moved, directory, 'junction');
    expect(() => makeStore().getAllProtectedMediaUrlsSync()).toThrow();
  });

  it('keeps media protection unavailable without a resolvable owner boundary', () => {
    expect(makeStore({ isBoundaryPending: () => true }).getAllProtectedMediaUrlsSync()).toEqual([]);
    expect(makeStore({ resolveOwnerScope: () => { throw new Error('no owner'); } }).getAllProtectedMediaUrlsSync()).toEqual([]);
    const resolveFilePath = vi.fn(() => { throw new Error('draft path unavailable'); });
    expect(makeStore({ hasDataOwner: () => false, resolveFilePath }).getAllProtectedMediaUrlsSync()).toEqual([]);
    expect(resolveFilePath).not.toHaveBeenCalled();
    expect(() => makeStore({ resolveFilePath }).getAllProtectedMediaUrlsSync()).toThrow('draft path unavailable');
  });

  it.each([{ isBoundaryPending: () => true }, { hasDataOwner: () => false }])('rejects an unavailable owner in a required protection scan (%#)', overrides => {
    const store = makeStore(overrides);
    expect(() => store.getAllProtectedMediaUrlsSync({ requireOwner: true })).toThrow('Draft media protection requires an active account');
  });

  it('reads the current drafts file for media protection after an in-place update', async () => {
    const store = makeStore();
    await store.mutate({ op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'text only' }, { caller: 'local' });
    expect(store.getAllProtectedMediaUrlsSync()).toEqual([]);
    owner = 'owner-b';
    const attachment = { id: 'att-1', name: 'photo.png', mimeType: 'image/png', size: 4096, ext: '.png', category: 'image' as const, mediaUrl: BLOB_A };
    await makeStore().mutate({ op: 'addAttachment', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, attachment }, { caller: 'local' });
    const withAttachment = await fs.readFile(path.join(tmpDir, owner, 'composer-drafts.json'));
    owner = 'owner-a';
    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    const before = await fs.stat(file, { bigint: true });
    await fs.writeFile(file, withAttachment);
    const after = await fs.stat(file, { bigint: true });
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    expect(store.getAllProtectedMediaUrlsSync()).toEqual([BLOB_A]);
    expect(makeStore().getAllProtectedMediaUrlsSync()).toEqual([BLOB_A]);
    await fs.writeFile(file, '{');
    expect(() => store.getAllProtectedMediaUrlsSync()).toThrow(SyntaxError);
  });

  it('fails the protection scan when a live draft record is malformed instead of dropping its attachments', async () => {
    const attachment = { id: 'att-1', name: 'photo.png', mimeType: 'image/png', size: 4096, ext: '.png', category: 'image' as const, mediaUrl: BLOB_A };
    await makeStore().mutate({ op: 'addAttachment', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, attachment }, { caller: 'local' });
    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
    persisted.drafts[COMPOSER_DRAFT_NEW_SESSION_KEY].revision = 'invalid';
    await fs.writeFile(file, JSON.stringify(persisted));
    expect(() => makeStore().getAllProtectedMediaUrlsSync()).toThrow();
  });

  it('returns live non-new draft session keys synchronously and fails closed on unreadable draft files', async () => {
    let clock = 1_700_000_000_000;
    const store = makeStore({ now: () => clock });
    expect(store.getProtectedDraftSessionKeysSync({ requireOwner: true })).toEqual([]);

    await store.mutate({ op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'new task' }, { caller: 'local' });
    await store.mutate({ op: 'setText', sessionKey: 'sess-text', text: 'hello' }, { caller: 'remote', sourceDeviceId: 'phone-1' });
    await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-attach',
        attachment: { id: 'att-1', name: 'photo.png', mimeType: 'image/png', size: 4096, ext: '.png', category: 'image', mediaUrl: BLOB_A },
      },
      { caller: 'local' },
    );
    expect(new Set(store.getProtectedDraftSessionKeysSync({ requireOwner: true }))).toEqual(new Set(['sess-text', 'sess-attach']));
    expect(new Set(store.getProtectedDraftSessionKeysSync({ requireOwner: true }))).toEqual(new Set(['sess-text', 'sess-attach']));

    await store.mutate({ op: 'clear', sessionKey: 'sess-text' }, { caller: 'local' });
    expect(store.getProtectedDraftSessionKeysSync({ requireOwner: true })).toEqual(['sess-attach']);

    clock += COMPOSER_DRAFT_TTL_MS + 1;
    expect(store.getProtectedDraftSessionKeysSync({ requireOwner: true })).toEqual([]);

    const file = path.join(tmpDir, owner, 'composer-drafts.json');
    await fs.writeFile(file, '{corrupt');
    expect(() => store.getProtectedDraftSessionKeysSync({ requireOwner: true })).toThrow();

    expect(() => makeStore({ hasDataOwner: () => false }).getProtectedDraftSessionKeysSync({ requireOwner: true })).toThrow(
      'Draft session protection requires an active account',
    );
  });

  it('clears stale richDoc when mobile updates plain text and keeps richDoc on same text', async () => {
    const store = makeStore();
    await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-1',
        text: 'initial',
        richDoc: { type: 'doc', content: [] },
      },
      { caller: 'local' },
    );
    clock += 100;
    const mobileEdit = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-1',
        text: 'edited on phone',
      },
      { caller: 'remote', sourceDeviceId: 'iphone-1' },
    );
    expect(mobileEdit.applied).toBe(true);
    expect(mobileEdit.draft?.text).toBe('edited on phone');
    expect(mobileEdit.draft?.richDoc).toBeUndefined();
  });

  it('rejects stale setText and stale offline clear without clobbering newer edits', async () => {
    const store = makeStore();
    const first = await store.mutate(
      { op: 'setText', sessionKey: 'sess-1', text: 'v1', updatedAt: clock },
      { caller: 'local' },
    );
    clock += 1000;
    const second = await store.mutate(
      { op: 'setText', sessionKey: 'sess-1', text: 'v2 newer', updatedAt: clock },
      { caller: 'local' },
    );
    expect(second.revision).toBeGreaterThan(first.revision);

    const staleText = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-1',
        text: 'stale v1 unload',
        baseRevision: first.revision,
        updatedAt: clock - 500,
      },
      { caller: 'local' },
    );
    expect(staleText.applied).toBe(false);
    expect(staleText.draft?.text).toBe('v2 newer');

    const staleClear = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-1',
        reason: 'sent',
        baseRevision: first.revision,
        updatedAt: clock - 500,
      },
      { caller: 'remote' },
    );
    expect(staleClear.applied).toBe(false);
    expect(staleClear.draft?.text).toBe('v2 newer');

    const deleteClear = await store.mutate(
      { op: 'clear', sessionKey: 'sess-1', reason: 'deleted', baseRevision: first.revision, updatedAt: clock - 500 },
      { caller: 'local' },
    );
    expect(deleteClear.applied).toBe(true);
    expect(deleteClear.draft).toBeNull();
  });

  it('evicts expired and over-cap entries silently without emitting clear events', async () => {
    const store = makeStore();
    for (let i = 0; i < COMPOSER_DRAFT_MAX_ENTRIES + 5; i += 1) {
      clock += 10;
      await store.mutate(
        { op: 'setText', sessionKey: `sess-${i}`, text: `draft ${i}` },
        { caller: 'local' },
      );
    }
    const clearEvents = events.filter((ev) => ev.op === 'clear');
    expect(clearEvents).toHaveLength(0);
    const listed = await store.list();
    expect(listed.drafts).toHaveLength(COMPOSER_DRAFT_MAX_ENTRIES);

    clock += COMPOSER_DRAFT_TTL_MS + 1000;
    const afterTtl = await store.list();
    expect(afterTtl.drafts).toHaveLength(0);
    expect(events.filter((ev) => ev.op === 'clear')).toHaveLength(0);
  });

  it('materializes remoteRef attachments and rejects remote stagedPath', async () => {
    const materialize = vi.fn(async () => ({ mediaUrl: BLOB_B, mimeType: 'image/jpeg' }));
    const store = makeStore({ materializeAttachment: materialize });

    await expect(
      store.mutate(
        {
          op: 'addAttachment',
          sessionKey: '__new__',
          attachment: {
            id: 'bad-1',
            name: 'secret.txt',
            mimeType: 'text/plain',
            size: 10,
            ext: '.txt',
            category: 'text',
            stagedPath: '/etc/passwd',
          },
        },
        { caller: 'remote' },
      ),
    ).rejects.toThrow();

    const ok = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: '__new__',
        attachment: {
          id: 'img-2',
          name: 'cam.jpg',
          mimeType: 'image/jpeg',
          size: 2048,
          ext: '.jpg',
          category: 'image',
          remoteRef: buildAttachmentOssRef({
            ossKey: 'cindy/device-link/att/cam.jpg',
            mimeType: 'image/jpeg',
            originalName: 'cam.jpg',
            size: 2048,
            sha256: 'e'.repeat(64),
          }),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(materialize).toHaveBeenCalledTimes(1);
    expect(ok.attachment?.mediaUrl).toBe(BLOB_B);
    expect(ok.draft?.attachments[0]?.mediaUrl).toBe(BLOB_B);
  });

  it('imports legacy localStorage entries idempotently without overwriting live or newer cleared drafts', async () => {
    const store = makeStore();
    await store.mutate({ op: 'setText', sessionKey: 'live-1', text: 'new text' }, { caller: 'local' });
    await store.mutate({ op: 'clear', sessionKey: 'sent-1', reason: 'sent' }, { caller: 'local' });

    const imported = await store.mutate(
      {
        op: 'importLegacy',
        entries: [
          { sessionKey: 'live-1', text: 'old localStorage', updatedAt: clock - 100 },
          { sessionKey: 'sent-1', text: 'already sent', updatedAt: clock - 100 },
          { sessionKey: 'legacy-1', text: 'migrated ok', updatedAt: clock - 100 },
        ],
      },
      { caller: 'local' },
    );
    expect(imported.applied).toBe(true);
    expect((await store.get('live-1')).draft?.text).toBe('new text');
    expect((await store.get('sent-1')).draft).toBeNull();
    expect((await store.get('legacy-1')).draft?.text).toBe('migrated ok');

    await expect(
      store.mutate(
        { op: 'importLegacy', entries: [{ sessionKey: 'x', text: 'nope', updatedAt: clock }] },
        { caller: 'remote' },
      ),
    ).rejects.toThrow();
  });

  it('isolates drafts per owner scope', async () => {
    const store = makeStore();
    await store.mutate({ op: 'setText', sessionKey: '__new__', text: 'owner A secret' }, { caller: 'local' });
    owner = 'owner-b';
    expect((await store.get('__new__')).draft).toBeNull();
    owner = 'owner-a';
    expect((await store.get('__new__')).draft?.text).toBe('owner A secret');
  });

  it('rejects addAttachment superseded by clear while materializing and cleans up materialized file', async () => {
    let releaseDownload!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let finishDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    const cleanup = vi.fn();
    const store = makeStore({
      materializeAttachment: async () => {
        releaseDownload();
        await downloadGate;
        return { stagedPath: '/tmp/staged-superseded.pdf', mimeType: 'application/pdf' };
      },
      cleanupMaterializedAttachment: cleanup,
    });

    await store.mutate({ op: 'setText', sessionKey: 'sess-race', text: 'draft' }, { caller: 'local' });

    const addPromise = store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-race',
        baseRevision: 1,
        updatedAt: clock + 10,
        attachment: {
          id: 'slow-1',
          name: 'doc.pdf',
          mimeType: 'application/pdf',
          size: 512,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: buildAttachmentOssRef({
            ossKey: 'cindy/device-link/att/doc.pdf',
            mimeType: 'application/pdf',
            originalName: 'doc.pdf',
            size: 512,
            sha256: 'a'.repeat(64),
          }),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );

    await downloadStarted;
    clock += 100;
    const clearRes = await store.mutate(
      { op: 'clear', sessionKey: 'sess-race', reason: 'sent', updatedAt: clock },
      { caller: 'local' },
    );
    expect(clearRes.applied).toBe(true);

    finishDownload();
    const addRes = await addPromise;
    expect(addRes.applied).toBe(false);
    expect(addRes.draft).toBeNull();
    expect(cleanup).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'slow-1', stagedPath: '/tmp/staged-superseded.pdf' }),
      expect.objectContaining({
        ownerDirectory: path.join(tmpDir, 'owner-a'),
        profileRoot: tmpDir,
        expectedOwnerDirectory: expect.objectContaining({
          dev: expect.any(BigInt),
          ino: expect.any(BigInt),
        }),
      }),
    );
    const fetched = await store.get('sess-race');
    expect(fetched.draft).toBeNull();
    expect(fetched.clearedAt).toBeDefined();
  });

  it('rejects stale addAttachment with baseRevision older than clearedRevision', async () => {
    const cleanup = vi.fn();
    const store = makeStore({
      materializeAttachment: async () => ({
        stagedPath: '/tmp/staged-stale.pdf',
        mimeType: 'application/pdf',
      }),
      cleanupMaterializedAttachment: cleanup,
    });

    await store.mutate({ op: 'setText', sessionKey: 'sess-stale', text: 'v1' }, { caller: 'local' });
    clock += 100;
    const cleared = await store.mutate(
      { op: 'clear', sessionKey: 'sess-stale', reason: 'sent', updatedAt: clock },
      { caller: 'local' },
    );

    const lateRes = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-stale',
        baseRevision: 1,
        updatedAt: clock + 500,
        attachment: {
          id: 'late-1',
          name: 'late.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: buildAttachmentOssRef({
            ossKey: 'cindy/device-link/att/late.pdf',
            mimeType: 'application/pdf',
            originalName: 'late.pdf',
            size: 128,
            sha256: 'b'.repeat(64),
          }),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(lateRes.applied).toBe(false);
    expect(lateRes.draft).toBeNull();
    expect(lateRes.revision).toBe(cleared.revision);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect((await store.get('sess-stale')).draft).toBeNull();
  });

  it('accepts post-clear setText when baseRevision acknowledges clear even if client clock is behind host', async () => {
    const store = makeStore();
    await store.mutate({ op: 'setText', sessionKey: 'sess-skew', text: 'first' }, { caller: 'local' });
    clock += 1000;
    const cleared = await store.mutate(
      { op: 'clear', sessionKey: 'sess-skew', reason: 'sent', updatedAt: clock },
      { caller: 'local' },
    );
    expect(cleared.applied).toBe(true);

    const staleBeforeClear = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-skew',
        text: 'stale before clear',
        baseRevision: cleared.revision - 1,
        updatedAt: clock + 5000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-fast-clock' },
    );
    expect(staleBeforeClear.applied).toBe(false);
    expect(staleBeforeClear.draft).toBeNull();

    const afterClearBehindClock = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-skew',
        text: 'new draft after acked clear',
        baseRevision: cleared.revision,
        updatedAt: clock - 2000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-slow-clock' },
    );
    expect(afterClearBehindClock.applied).toBe(true);
    expect(afterClearBehindClock.draft?.text).toBe('new draft after acked clear');
  });

  it('preserves newer overlapping setText edits from the same controller even when host receipt time is ahead of client timestamps', async () => {
    const store = makeStore();
    const clientBaseTime = clock - 500;
    const first = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-overlap',
        text: 'A',
        baseRevision: 0,
        updatedAt: clientBaseTime,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(first.applied).toBe(true);
    expect(first.draft?.updatedAt).toBe(clock);

    const newerOverlap = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-overlap',
        text: 'AB',
        baseRevision: 0,
        updatedAt: clientBaseTime + 50,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(newerOverlap.applied).toBe(true);
    expect(newerOverlap.draft?.text).toBe('AB');

    const olderFromSameDevice = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-overlap',
        text: 'stale',
        baseRevision: 0,
        updatedAt: clientBaseTime + 10,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(olderFromSameDevice.applied).toBe(false);
    expect(olderFromSameDevice.draft?.text).toBe('AB');
  });

  it('reclaims materialized staged files on removal, replacement, unsent clear, and TTL eviction, but preserves sent clear files', async () => {
    const cleanedPaths: string[] = [];
    let fileSeq = 0;
    const store = makeStore({
      materializeAttachment: async () => {
        fileSeq += 1;
        return {
          stagedPath: `/tmp/drafts/file-${fileSeq}.pdf`,
          mimeType: 'application/pdf',
        };
      },
      cleanupMaterializedAttachment: async (att) => {
        if (att.stagedPath) cleanedPaths.push(att.stagedPath);
      },
    });

    const makePdfRef = (name: string) =>
      buildAttachmentOssRef({
        ossKey: `cindy/device-link/att/${name}`,
        mimeType: 'application/pdf',
        originalName: name,
        size: 256,
        sha256: 'c'.repeat(64),
      });

    const add1 = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-reclaim',
        attachment: {
          id: 'att-1',
          name: 'one.pdf',
          mimeType: 'application/pdf',
          size: 256,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('one.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(add1.attachment?.stagedPath).toBe('/tmp/drafts/file-1.pdf');

    const replace1 = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-reclaim',
        attachment: {
          id: 'att-1',
          name: 'one-v2.pdf',
          mimeType: 'application/pdf',
          size: 256,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('one-v2.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(replace1.attachment?.stagedPath).toBe('/tmp/drafts/file-2.pdf');
    expect(cleanedPaths).toEqual(['/tmp/drafts/file-1.pdf']);

    await store.mutate(
      { op: 'removeAttachment', sessionKey: 'sess-reclaim', attachmentId: 'att-1' },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(cleanedPaths).toEqual(['/tmp/drafts/file-1.pdf', '/tmp/drafts/file-2.pdf']);

    await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-manual-clear',
        attachment: {
          id: 'att-2',
          name: 'two.pdf',
          mimeType: 'application/pdf',
          size: 256,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('two.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    await store.mutate(
      { op: 'clear', sessionKey: 'sess-manual-clear', reason: 'manual' },
      { caller: 'local' },
    );
    expect(cleanedPaths).toContain('/tmp/drafts/file-3.pdf');

    await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-sent-clear',
        attachment: {
          id: 'att-3',
          name: 'three.pdf',
          mimeType: 'application/pdf',
          size: 256,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('three.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    await store.mutate(
      { op: 'clear', sessionKey: 'sess-sent-clear', reason: 'sent' },
      { caller: 'local' },
    );
    expect(cleanedPaths).not.toContain('/tmp/drafts/file-4.pdf');

    await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-ttl',
        attachment: {
          id: 'att-4',
          name: 'four.pdf',
          mimeType: 'application/pdf',
          size: 256,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('four.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    clock += COMPOSER_DRAFT_TTL_MS + 1000;
    await store.list();
    expect(cleanedPaths).toContain('/tmp/drafts/file-5.pdf');
  });

  it('preserves unrelated pending addAttachment when removeAttachment or empty setText empties the draft', async () => {
    let releaseB!: () => void;
    const bStarted = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let finishB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      finishB = resolve;
    });
    const cleanup = vi.fn();
    let seq = 0;
    const store = makeStore({
      materializeAttachment: async ({ attachment }) => {
        seq += 1;
        if (attachment.id === 'att-b') {
          releaseB();
          await bGate;
        }
        return {
          stagedPath: `/tmp/drafts/concurrent-${seq}-${attachment.id}.pdf`,
          mimeType: 'application/pdf',
        };
      },
      cleanupMaterializedAttachment: cleanup,
    });

    const makePdfRef = (name: string) =>
      buildAttachmentOssRef({
        ossKey: `cindy/device-link/att/${name}`,
        mimeType: 'application/pdf',
        originalName: name,
        size: 128,
        sha256: 'd'.repeat(64),
      });

    const addA = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-concurrent-att',
        attachment: {
          id: 'att-a',
          name: 'a.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('a.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(addA.applied).toBe(true);

    const addBPromise = store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-concurrent-att',
        baseRevision: addA.revision,
        updatedAt: clock + 10,
        attachment: {
          id: 'att-b',
          name: 'b.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('b.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );

    await bStarted;
    clock += 50;
    const removeA = await store.mutate(
      {
        op: 'removeAttachment',
        sessionKey: 'sess-concurrent-att',
        attachmentId: 'att-a',
        baseRevision: addA.revision,
        updatedAt: clock,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(removeA.applied).toBe(true);
    expect(removeA.draft).toBeNull();

    finishB();
    const addB = await addBPromise;
    expect(addB.applied).toBe(true);
    expect(addB.draft?.attachments.map((att) => att.id)).toEqual(['att-b']);
    expect(cleanup.mock.calls.some(([att]) => att?.id === 'att-b')).toBe(false);
    const fetched = await store.get('sess-concurrent-att');
    expect(fetched.draft?.attachments.map((att) => att.id)).toEqual(['att-b']);

    let releaseC!: () => void;
    const cStarted = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    let finishC!: () => void;
    const cGate = new Promise<void>((resolve) => {
      finishC = resolve;
    });
    const textStore = makeStore({
      materializeAttachment: async () => {
        releaseC();
        await cGate;
        return { stagedPath: '/tmp/drafts/att-c.pdf', mimeType: 'application/pdf' };
      },
    });
    const setHello = await textStore.mutate(
      { op: 'setText', sessionKey: 'sess-concurrent-text', text: 'hello', updatedAt: clock },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    const addCPromise = textStore.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-concurrent-text',
        baseRevision: setHello.revision,
        updatedAt: clock + 5,
        attachment: {
          id: 'att-c',
          name: 'c.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makePdfRef('c.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    await cStarted;
    clock += 20;
    const eraseText = await textStore.mutate(
      { op: 'setText', sessionKey: 'sess-concurrent-text', text: '', baseRevision: setHello.revision, updatedAt: clock },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(eraseText.applied).toBe(true);
    expect(events.at(-1)).toMatchObject({
      sessionKey: 'sess-concurrent-text',
      op: 'setText',
      draft: null,
    });
    finishC();
    const addC = await addCPromise;
    expect(addC.applied).toBe(true);
    expect(addC.draft?.attachments.map((att) => att.id)).toEqual(['att-c']);
  });

  it('aborts attachment ingestion via assertScopeCurrent when owner switches mid-download', async () => {
    let releaseDownload!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let finishDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    const ingestedOwners: string[] = [];
    const store = makeStore({
      materializeAttachment: async ({ assertScopeCurrent }) => {
        assertScopeCurrent();
        releaseDownload();
        await downloadGate;
        assertScopeCurrent();
        ingestedOwners.push(owner);
        return { mediaUrl: BLOB_A, mimeType: 'image/png' };
      },
    });

    const addPromise = store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-owner-switch',
        attachment: {
          id: 'img-switch',
          name: 'secret.png',
          mimeType: 'image/png',
          size: 128,
          ext: '.png',
          category: 'image',
          remoteRef: buildAttachmentOssRef({
            ossKey: 'cindy/device-link/att/secret.png',
            mimeType: 'image/png',
            originalName: 'secret.png',
            size: 128,
            sha256: 'f'.repeat(64),
          }),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );

    await downloadStarted;
    owner = 'owner-b';
    finishDownload();

    await expect(addPromise).rejects.toThrow('Account boundary changed');
    expect(ingestedOwners).toEqual([]);
    expect((await store.get('sess-owner-switch')).draft).toBeNull();
  });

  it('does not broadcast persisted draft or reclaim attachments when owner switches during atomic write', async () => {
    const cleaned: string[] = [];
    const store = makeStore({
      cleanupMaterializedAttachment: async (att) => {
        if (att.stagedPath) cleaned.push(att.stagedPath);
      },
    });
    const publish = pinnedDirectory.replacePinnedSibling;
    let releaseRenameStarted!: () => void;
    const renameStarted = new Promise<void>((resolve) => {
      releaseRenameStarted = resolve;
    });
    let allowRenameFinish!: () => void;
    const renameGate = new Promise<void>((resolve) => {
      allowRenameFinish = resolve;
    });
    const renameSpy = vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementationOnce(async (...args) => {
      releaseRenameStarted();
      await renameGate;
      return publish(...args);
    });

    try {
      const mutatePromise = store.mutate(
        {
          op: 'setText',
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'owner-a secret draft',
        },
        { caller: 'local' },
      );

      await renameStarted;
      owner = 'owner-b';
      store.resetCache();
      allowRenameFinish();

      const res = await mutatePromise;
      expect(res.applied).toBe(true);
      expect(events).toEqual([]);
      expect(cleaned).toEqual([]);
      expect((await store.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft).toBeNull();

      owner = 'owner-a';
      expect((await store.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft?.text).toBe(
        'owner-a secret draft',
      );
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('aborts mutation without writing or broadcasting when owner switches during disk read', async () => {
    const store = makeStore();
    await store.mutate(
      { op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'owner-a initial' },
      { caller: 'local' },
    );
    store.resetCache();
    events = [];

    const realReadFile = fs.readFile.bind(fs);
    let releaseReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      releaseReadStarted = resolve;
    });
    let allowReadFinish!: () => void;
    const readGate = new Promise<void>((resolve) => {
      allowReadFinish = resolve;
    });
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args) => {
      releaseReadStarted();
      await readGate;
      return realReadFile(...(args as Parameters<typeof fs.readFile>));
    });

    try {
      const mutatePromise = store.mutate(
        { op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'owner-a updated' },
        { caller: 'local' },
      );

      await readStarted;
      owner = 'owner-b';
      allowReadFinish();

      await expect(mutatePromise).rejects.toThrow('Account boundary changed');
      expect(events).toEqual([]);
      expect((await store.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft).toBeNull();

      owner = 'owner-a';
      expect((await store.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft?.text).toBe(
        'owner-a initial',
      );
    } finally {
      readSpy.mockRestore();
    }
  });

  it('accepts same-controller clears that supersede overlapping in-flight text or attachment writes while rejecting stale or foreign clears', async () => {
    const store = makeStore({
      materializeAttachment: async () => ({
        stagedPath: '/tmp/drafts/overlap-att.pdf',
        mimeType: 'application/pdf',
      }),
    });

    clock = 1000;
    const rev1 = await store.mutate(
      { op: 'setText', sessionKey: 'sess-clear-causal', text: 'A', updatedAt: 1000 },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(rev1.revision).toBe(1);

    clock = 2000;
    const rev2 = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-clear-causal',
        text: 'AB',
        baseRevision: 1,
        updatedAt: 1800,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(rev2.applied).toBe(true);
    expect(rev2.revision).toBe(2);
    expect(rev2.draft?.updatedAt).toBe(2000);

    const staleSameSourceClear = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-clear-causal',
        reason: 'manual',
        baseRevision: 1,
        updatedAt: 1700,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(staleSameSourceClear.applied).toBe(false);
    expect(staleSameSourceClear.draft?.text).toBe('AB');

    const foreignStaleClear = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-clear-causal',
        reason: 'sent',
        baseRevision: 1,
        updatedAt: 1900,
      },
      { caller: 'remote', sourceDeviceId: 'phone-2' },
    );
    expect(foreignStaleClear.applied).toBe(false);
    expect(foreignStaleClear.draft?.text).toBe('AB');

    const sameSourceSupersedingClear = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-clear-causal',
        reason: 'sent',
        baseRevision: 1,
        updatedAt: 1900,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(sameSourceSupersedingClear.applied).toBe(true);
    expect(sameSourceSupersedingClear.draft).toBeNull();
    expect((await store.get('sess-clear-causal')).draft).toBeNull();

    clock = 3000;
    const attBase = await store.mutate(
      { op: 'setText', sessionKey: 'sess-clear-att-causal', text: 'hello', updatedAt: 3000 },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    clock = 4000;
    const attAdded = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-clear-att-causal',
        baseRevision: attBase.revision,
        updatedAt: 3800,
        attachment: {
          id: 'att-causal',
          name: 'doc.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: buildAttachmentOssRef({
            ossKey: 'cindy/device-link/att/doc.pdf',
            mimeType: 'application/pdf',
            originalName: 'doc.pdf',
            size: 128,
            sha256: 'e'.repeat(64),
          }),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(attAdded.applied).toBe(true);

    const clearAfterAtt = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-clear-att-causal',
        reason: 'sent',
        baseRevision: attBase.revision,
        updatedAt: 3900,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(clearAfterAtt.applied).toBe(true);
    expect(clearAfterAtt.draft).toBeNull();
  });

  it('keeps attachment timestamps separate from text conflict ordering while still protecting attachments from older clears', async () => {
    const store = makeStore({
      materializeAttachment: async ({ attachment }) => ({
        stagedPath: `/tmp/drafts/${attachment.id}.pdf`,
        mimeType: 'application/pdf',
      }),
    });
    const makeRef = (name: string) =>
      buildAttachmentOssRef({
        ossKey: `cindy/device-link/att/${name}`,
        mimeType: 'application/pdf',
        originalName: name,
        size: 128,
        sha256: '1'.repeat(64),
      });

    clock = 1000;
    const rev1 = await store.mutate(
      { op: 'setText', sessionKey: 'sess-att-text-sep', text: 'old', updatedAt: 1000 },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(rev1.revision).toBe(1);

    clock = 2000;
    const attAdd = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-att-text-sep',
        baseRevision: 1,
        updatedAt: 2000,
        attachment: {
          id: 'att-overtake',
          name: 'a.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makeRef('a.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(attAdd.applied).toBe(true);
    expect(attAdd.revision).toBe(2);

    const lateText = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-att-text-sep',
        text: 'new typing',
        baseRevision: 1,
        updatedAt: 1800,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(lateText.applied).toBe(true);
    expect(lateText.draft?.text).toBe('new typing');
    expect(lateText.draft?.attachments.map((item) => item.id)).toEqual(['att-overtake']);

    const staleClearBeforeAtt = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-att-text-sep',
        reason: 'manual',
        baseRevision: 1,
        updatedAt: 1900,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(staleClearBeforeAtt.applied).toBe(false);
    expect(staleClearBeforeAtt.draft?.text).toBe('new typing');

    const newerClearAfterAtt = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-att-text-sep',
        reason: 'sent',
        baseRevision: 1,
        updatedAt: 2100,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(newerClearAfterAtt.applied).toBe(true);
    expect(newerClearAfterAtt.draft).toBeNull();

    clock = 3000;
    const beforeRestart = await store.mutate(
      { op: 'setText', sessionKey: 'sess-att-restart', text: 'persisted', updatedAt: 3000 },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    store.resetCache();

    clock = 4000;
    await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-att-restart',
        baseRevision: beforeRestart.revision,
        updatedAt: 4000,
        attachment: {
          id: 'att-after-restart',
          name: 'b.pdf',
          mimeType: 'application/pdf',
          size: 128,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: makeRef('b.pdf'),
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-2' },
    );

    const textAfterForeignAtt = await store.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-att-restart',
        text: 'typed concurrently',
        baseRevision: beforeRestart.revision,
        updatedAt: 3800,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(textAfterForeignAtt.applied).toBe(true);
    expect(textAfterForeignAtt.draft?.text).toBe('typed concurrently');
    expect(textAfterForeignAtt.draft?.attachments.map((item) => item.id)).toEqual([
      'att-after-restart',
    ]);
  });

  it('persists and reads drafts when the configured userData root or its ancestor is a startup-approved link while rejecting post-startup swaps', async () => {
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    const previousUserDataDir = getUserDataDir();
    const physicalBase = await fs.realpath(tmpDir);
    try {
      const physicalRoot = path.join(physicalBase, 'physical-userdata');
      const linkedRoot = path.join(physicalBase, 'linked-userdata');
      const alternateRoot = path.join(physicalBase, 'alternate-userdata');
      await fs.mkdir(physicalRoot, { recursive: true });
      await fs.mkdir(alternateRoot, { recursive: true });
      await fs.symlink(physicalRoot, linkedRoot, dirLinkType);
      configureUserDataDir(linkedRoot);

      const linkedStore = makeStore({
        resolveProfileRoot: () => linkedRoot,
        resolveFilePath: () => path.join(linkedRoot, owner, 'composer-drafts.json'),
      });
      const written = await linkedStore.mutate(
        { op: 'setText', sessionKey: 'sess-linked', text: 'saved via link' },
        { caller: 'local' },
      );
      expect(written.applied).toBe(true);
      linkedStore.resetCache();
      expect((await linkedStore.get('sess-linked')).draft?.text).toBe('saved via link');

      await fs.unlink(linkedRoot);
      await fs.symlink(alternateRoot, linkedRoot, dirLinkType);
      configureUserDataDir(linkedRoot);
      await expect(
        linkedStore.mutate({ op: 'setText', sessionKey: 'sess-linked', text: 'hijack' }, { caller: 'local' }),
      ).rejects.toThrow();

      const physicalRoaming = path.join(physicalBase, 'physical-roaming');
      const linkedRoaming = path.join(physicalBase, 'linked-roaming');
      const ancestorUserData = path.join(linkedRoaming, 'Cindy');
      await fs.mkdir(path.join(physicalRoaming, 'Cindy'), { recursive: true });
      await fs.symlink(physicalRoaming, linkedRoaming, dirLinkType);
      configureUserDataDir(ancestorUserData);

      const ancestorStore = makeStore({
        resolveProfileRoot: () => ancestorUserData,
        resolveFilePath: () => path.join(ancestorUserData, owner, 'composer-drafts.json'),
      });
      const ancestorWritten = await ancestorStore.mutate(
        { op: 'setText', sessionKey: 'sess-ancestor', text: 'saved via ancestor link' },
        { caller: 'local' },
      );
      expect(ancestorWritten.applied).toBe(true);
      ancestorStore.resetCache();
      expect((await ancestorStore.get('sess-ancestor')).draft?.text).toBe('saved via ancestor link');
    } finally {
      configureUserDataDir(previousUserDataDir);
    }
  });

  it('reclaims newly materialized remote attachment when atomicWriteJson fails before publish and preserves existing replaced attachment', async () => {
    const ownerDir = path.join(tmpDir, owner);
    const draftsDir = path.join(ownerDir, 'chat-attachments', 'drafts');
    await fs.mkdir(draftsDir, { recursive: true });
    const existingStaged = path.join(draftsDir, 'existing-att.pdf');
    const candidateStaged = path.join(draftsDir, 'candidate-att.pdf');
    await fs.writeFile(existingStaged, 'existing payload', 'utf8');

    let failBeforePublish = false;
    const cleanedCalls: Array<{ stagedPath?: string; ownerDirectory?: string }> = [];
    const store = makeStore({
      withMediaLock: async (work) =>
        work(() => {
          if (failBeforePublish) throw new Error('media lock lost before publish');
        }),
      materializeAttachment: async ({ attachment }) => {
        if (attachment.id === 'att-replace') {
          await fs.writeFile(candidateStaged, 'new payload', 'utf8');
          return { stagedPath: candidateStaged, mimeType: 'application/pdf' };
        }
        return { stagedPath: existingStaged, mimeType: 'application/pdf' };
      },
      cleanupMaterializedAttachment: async (att, context?: { ownerDirectory: string }) => {
        cleanedCalls.push({ stagedPath: att.stagedPath, ownerDirectory: context?.ownerDirectory });
        cleanupDraftStagedFile(att.stagedPath, context?.ownerDirectory ?? ownerDir);
      },
    });

    const refA = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/att/existing.pdf',
      mimeType: 'application/pdf',
      originalName: 'existing.pdf',
      size: 16,
      sha256: 'a'.repeat(64),
    });
    const added = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-atomic-fail',
        attachment: {
          id: 'att-replace',
          name: 'existing.pdf',
          mimeType: 'application/pdf',
          size: 16,
          ext: '.pdf',
          category: 'pdf',
          stagedPath: existingStaged,
        },
      },
      { caller: 'local' },
    );
    expect(added.applied).toBe(true);

    failBeforePublish = true;
    await expect(
      store.mutate(
        {
          op: 'addAttachment',
          sessionKey: 'sess-atomic-fail',
          attachment: {
            id: 'att-replace',
            name: 'candidate.pdf',
            mimeType: 'application/pdf',
            size: 11,
            ext: '.pdf',
            category: 'pdf',
            remoteRef: refA,
          },
        },
        { caller: 'remote', sourceDeviceId: 'phone-1' },
      ),
    ).rejects.toThrow(/media lock lost before publish/);

    expect(cleanedCalls).toEqual([{ stagedPath: candidateStaged, ownerDirectory: ownerDir }]);
    await expect(fs.access(candidateStaged)).rejects.toThrow();
    expect(await fs.readFile(existingStaged, 'utf8')).toBe('existing payload');
  });

  it('passes original ownerDirectory to cleanupMaterializedAttachment when active owner switches after materialization', async () => {
    const ownerADir = path.join(tmpDir, 'owner-a');
    const ownerADraftsDir = path.join(ownerADir, 'chat-attachments', 'drafts');
    await fs.mkdir(ownerADraftsDir, { recursive: true });
    const stagedInOwnerA = path.join(ownerADraftsDir, 'owner-a-remote.pdf');

    const store = makeStore({
      materializeAttachment: async () => {
        await fs.writeFile(stagedInOwnerA, 'owner-a payload', 'utf8');
        owner = 'owner-b';
        return { stagedPath: stagedInOwnerA, mimeType: 'application/pdf' };
      },
      cleanupMaterializedAttachment: async (att, context?: { ownerDirectory: string }) => {
        const currentOwnerDir = path.join(tmpDir, owner);
        cleanupDraftStagedFile(att.stagedPath, context?.ownerDirectory ?? currentOwnerDir);
      },
    });

    const remoteRef = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/att/owner-a.pdf',
      mimeType: 'application/pdf',
      originalName: 'owner-a.pdf',
      size: 15,
      sha256: 'b'.repeat(64),
    });
    await expect(
      store.mutate(
        {
          op: 'addAttachment',
          sessionKey: 'sess-owner-switch',
          attachment: {
            id: 'att-owner-switch',
            name: 'owner-a.pdf',
            mimeType: 'application/pdf',
            size: 15,
            ext: '.pdf',
            category: 'pdf',
            remoteRef,
          },
        },
        { caller: 'remote', sourceDeviceId: 'phone-1' },
      ),
    ).rejects.toThrow(/Account boundary changed/);

    await expect(fs.access(stagedInOwnerA)).rejects.toThrow();
  });

  it('handles missing drafts dir, trailing separator ownerDirectory, and case-variant Windows outbox paths in cleanupDraftStagedFile', async () => {
    const ownerDir = path.join(tmpDir, owner);
    const missingPath = path.join(ownerDir, 'chat-attachments', 'drafts', 'absent.pdf');
    expect(() => cleanupDraftStagedFile(missingPath, ownerDir)).not.toThrow();

    const draftsDir = path.join(ownerDir, 'chat-attachments', 'drafts');
    await fs.mkdir(draftsDir, { recursive: true });
    const protectedFile = path.join(draftsDir, 'outbox-kept.pdf');
    const removableFile = path.join(draftsDir, 'removable.pdf');
    await fs.writeFile(protectedFile, 'keep-me', 'utf8');
    await fs.writeFile(removableFile, 'remove-me', 'utf8');

    const outboxPathVariant =
      process.platform === 'win32'
        ? protectedFile.replace(/^[A-Z]:/, (m) => m.toLowerCase())
        : protectedFile;
    await fs.writeFile(
      path.join(ownerDir, 'desktop-remote-outbox.json'),
      JSON.stringify({
        version: 1,
        nextSeq: 2,
        records: [
          {
            kind: 'message',
            deviceId: 'peer',
            sessionId: 'sess-1',
            clientId: 'client-1',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            localSeq: 1,
            queued: {
              clientId: 'client-1',
              content: 'send',
              createdAt: new Date().toISOString(),
              attachments: [
                {
                  id: 'att-outbox',
                  name: 'outbox-kept.pdf',
                  path: outboxPathVariant,
                  ext: '.pdf',
                  size: 7,
                  category: 'pdf',
                  mimeType: 'application/pdf',
                },
              ],
            },
          },
        ],
      }),
      'utf8',
    );

    const ownerDirWithSlash = `${ownerDir}${path.sep}`;
    cleanupDraftStagedFile(protectedFile, ownerDirWithSlash);
    expect(await fs.readFile(protectedFile, 'utf8')).toBe('keep-me');

    const removableOwnerVariant =
      process.platform === 'win32'
        ? ownerDirWithSlash.replace(/^[A-Z]:/, (m) => m.toLowerCase())
        : ownerDirWithSlash;
    cleanupDraftStagedFile(removableFile, removableOwnerVariant);
    await expect(fs.access(removableFile)).rejects.toThrow();
  });

  it('sanitizes remote draft attachment segments for Windows reserved names, trailing dots, separators, and length limits', () => {
    expect(sanitizeDraftAttachmentSegment('report.pdf.')).toBe('report.pdf');
    expect(sanitizeDraftAttachmentSegment('...report...')).toBe('report');
    expect(sanitizeDraftAttachmentSegment('CON.pdf')).toBe('_CON.pdf');
    expect(sanitizeDraftAttachmentSegment('nul')).toBe('_nul');
    expect(sanitizeDraftAttachmentSegment('COM1.log')).toBe('_COM1.log');
    expect(sanitizeDraftAttachmentSegment('C:\\Users\\alice\\nested\\brief.pdf')).toBe('brief.pdf');
    expect(sanitizeDraftAttachmentSegment('dir/sub/file?.txt.')).toBe('file_.txt');
    const longTruncated = sanitizeDraftAttachmentSegment(`${'a'.repeat(119)}.pdf`);
    expect(longTruncated.length).toBeLessThanOrEqual(80);
    expect(longTruncated.endsWith('.pdf')).toBe(true);
    expect(longTruncated.endsWith('.')).toBe(false);
    expect(sanitizeDraftAttachmentSegment('...')).toBe('attachment');
  });

  it('allows first remote non-image addAttachment to initialize a missing owner directory via ensureOwnerDirectory', async () => {
    owner = 'brand-new-owner';
    const ownerDir = path.join(tmpDir, owner);
    const draftsDir = path.join(ownerDir, 'chat-attachments', 'drafts');
    const store = makeStore({
      materializeAttachment: async ({ assertScopeCurrent, ensureOwnerDirectory }) => {
        await ensureOwnerDirectory?.();
        await fs.mkdir(draftsDir, { recursive: true, mode: 0o700 });
        assertScopeCurrent();
        const dest = path.join(draftsDir, 'first-remote.pdf');
        await fs.writeFile(dest, 'fresh owner pdf', 'utf8');
        assertScopeCurrent();
        return { stagedPath: dest, mimeType: 'application/pdf' };
      },
    });
    const ref = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/att/first-remote.pdf',
      mimeType: 'application/pdf',
      originalName: 'first-remote.pdf',
      size: 15,
      sha256: 'f'.repeat(64),
    });
    const res = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-fresh',
        attachment: {
          id: 'att-fresh',
          name: 'first-remote.pdf',
          mimeType: 'application/pdf',
          size: 15,
          ext: '.pdf',
          category: 'pdf',
          remoteRef: ref,
        },
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(res.applied).toBe(true);
    expect(res.attachment?.stagedPath).toBe(path.join(draftsDir, 'first-remote.pdf'));
    expect(await fs.readFile(path.join(draftsDir, 'first-remote.pdf'), 'utf8')).toBe('fresh owner pdf');
  });

  it('preserves replacement owner staged file when owner directory is swapped with a symlink before cleanup', async () => {
    const ownerADir = path.join(tmpDir, 'owner-a');
    const ownerADraftsDir = path.join(ownerADir, 'chat-attachments', 'drafts');
    const ownerAMovedDir = path.join(tmpDir, 'owner-a-moved');
    const replacementOwnerDir = path.join(tmpDir, 'owner-replacement');
    const replacementDraftsDir = path.join(replacementOwnerDir, 'chat-attachments', 'drafts');
    await fs.mkdir(ownerADraftsDir, { recursive: true });
    await fs.mkdir(replacementDraftsDir, { recursive: true });

    const basename = 'shared-staged.pdf';
    const stagedPath = path.join(ownerADraftsDir, basename);
    const replacementFile = path.join(replacementDraftsDir, basename);
    await fs.writeFile(replacementFile, 'replacement-owner-payload', 'utf8');

    let cleanupInvoked = false;
    const store = makeStore({
      withMediaLock: async (fn) => {
        if (process.platform !== 'win32') {
          return fn(() => {
            renameSync(ownerADir, ownerAMovedDir);
            symlinkSync(replacementOwnerDir, ownerADir, 'dir');
            throw new Error('forced publish failure after swap');
          });
        }
        return fn(() => undefined);
      },
      materializeAttachment: async () => {
        await fs.writeFile(stagedPath, 'original-owner-payload', 'utf8');
        if (process.platform === 'win32') {
          await fs.rename(ownerADir, ownerAMovedDir);
          await fs.symlink(replacementOwnerDir, ownerADir, 'junction');
        }
        return { stagedPath, mimeType: 'application/pdf' };
      },
      cleanupMaterializedAttachment: async (att, context) => {
        cleanupInvoked = true;
        cleanupDraftStagedFile(att.stagedPath, context?.ownerDirectory ?? ownerADir, context);
      },
    });

    const ref = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/att/shared-staged.pdf',
      mimeType: 'application/pdf',
      originalName: basename,
      size: 22,
      sha256: 'c'.repeat(64),
    });

    await expect(
      store.mutate(
        {
          op: 'addAttachment',
          sessionKey: 'sess-swap-publish',
          attachment: {
            id: 'att-swap-publish',
            name: basename,
            mimeType: 'application/pdf',
            size: 22,
            ext: '.pdf',
            category: 'pdf',
            remoteRef: ref,
          },
        },
        { caller: 'remote', sourceDeviceId: 'phone-1' },
      ),
    ).rejects.toThrow();

    expect(cleanupInvoked).toBe(false);
    expect(await fs.readFile(replacementFile, 'utf8')).toBe('replacement-owner-payload');
    expect(await fs.readFile(path.join(ownerAMovedDir, 'chat-attachments', 'drafts', basename), 'utf8')).toBe(
      'original-owner-payload',
    );
  });

  it('refuses to delete staged files when owner directory is a symlink or replaced directory identity', async () => {
    const ownerDir = path.join(tmpDir, 'owner-identity');
    const ownerDraftsDir = path.join(ownerDir, 'chat-attachments', 'drafts');
    const movedOwnerDir = path.join(tmpDir, 'owner-identity-moved');
    const replacementOwnerDir = path.join(tmpDir, 'owner-identity-replacement');
    const replacementDraftsDir = path.join(replacementOwnerDir, 'chat-attachments', 'drafts');
    await fs.mkdir(ownerDraftsDir, { recursive: true });
    await fs.mkdir(replacementDraftsDir, { recursive: true });

    const originalOwnerStat = await fs.lstat(ownerDir, { bigint: true });
    const basename = 'victim.pdf';
    const stagedAtOwnerPath = path.join(ownerDraftsDir, basename);
    const replacementVictim = path.join(replacementDraftsDir, basename);
    await fs.writeFile(replacementVictim, 'keep-replacement', 'utf8');

    await fs.rename(ownerDir, movedOwnerDir);
    await fs.symlink(replacementOwnerDir, ownerDir, 'junction');
    cleanupDraftStagedFile(stagedAtOwnerPath, ownerDir);
    expect(await fs.readFile(replacementVictim, 'utf8')).toBe('keep-replacement');

    await fs.unlink(ownerDir);
    await fs.mkdir(ownerDraftsDir, { recursive: true });
    await fs.writeFile(stagedAtOwnerPath, 'fresh-dir-file', 'utf8');
    cleanupDraftStagedFile(stagedAtOwnerPath, ownerDir, {
      profileRoot: tmpDir,
      expectedOwnerDirectory: { dev: originalOwnerStat.dev, ino: originalOwnerStat.ino },
    });
    expect(await fs.readFile(stagedAtOwnerPath, 'utf8')).toBe('fresh-dir-file');

    const freshOwnerStat = await fs.lstat(ownerDir, { bigint: true });
    cleanupDraftStagedFile(stagedAtOwnerPath, ownerDir, {
      profileRoot: tmpDir,
      expectedOwnerDirectory: { dev: freshOwnerStat.dev, ino: freshOwnerStat.ino },
    });
    await expect(fs.access(stagedAtOwnerPath)).rejects.toThrow();
  });

  it('preserves same-basename replacement when only chat-attachments/drafts is recreated before publish failure', async () => {
    const ownerADir = path.join(tmpDir, 'owner-a');
    const chatAttachmentsDir = path.join(ownerADir, 'chat-attachments');
    const draftsDir = path.join(chatAttachmentsDir, 'drafts');
    const movedDraftsDir = path.join(chatAttachmentsDir, 'drafts-moved');
    await fs.mkdir(draftsDir, { recursive: true });

    const basename = 'recreated-drafts-target.pdf';
    const stagedPath = path.join(draftsDir, basename);
    const ownerStatBefore = await fs.lstat(ownerADir, { bigint: true });

    let swapOnNextPublish = false;
    const store = makeStore({
      withMediaLock: async (fn) =>
        fn(() => {
          if (!swapOnNextPublish) return;
          swapOnNextPublish = false;
          renameSync(draftsDir, movedDraftsDir);
          mkdirSync(draftsDir, { recursive: true });
          writeFileSync(stagedPath, 'persisted-replacement-payload', 'utf8');
          throw new Error('forced publish failure after drafts swap');
        }),
      materializeAttachment: async () => {
        await fs.writeFile(stagedPath, 'original-download-payload', 'utf8');
        swapOnNextPublish = true;
        return { stagedPath, mimeType: 'application/pdf' };
      },
      cleanupMaterializedAttachment: async (att, context) => {
        cleanupDraftStagedFile(att.stagedPath, context?.ownerDirectory ?? ownerADir, context);
      },
    });

    await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-existing-draft',
        attachment: {
          id: 'att-persisted',
          name: basename,
          mimeType: 'application/pdf',
          size: 29,
          ext: '.pdf',
          category: 'pdf',
          stagedPath,
        },
      },
      { caller: 'local' },
    );

    const ref = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/att/recreated-drafts-target.pdf',
      mimeType: 'application/pdf',
      originalName: basename,
      size: 25,
      sha256: 'd'.repeat(64),
    });

    await expect(
      store.mutate(
        {
          op: 'addAttachment',
          sessionKey: 'sess-rollback-drafts-swap',
          attachment: {
            id: 'att-rollback-drafts-swap',
            name: basename,
            mimeType: 'application/pdf',
            size: 25,
            ext: '.pdf',
            category: 'pdf',
            remoteRef: ref,
          },
        },
        { caller: 'remote', sourceDeviceId: 'phone-1' },
      ),
    ).rejects.toThrow(/forced publish failure after drafts swap/);

    const ownerStatAfter = await fs.lstat(ownerADir, { bigint: true });
    expect(ownerStatAfter.dev).toBe(ownerStatBefore.dev);
    expect(ownerStatAfter.ino).toBe(ownerStatBefore.ino);
    expect(await fs.readFile(stagedPath, 'utf8')).toBe('persisted-replacement-payload');
    expect(await fs.readFile(path.join(movedDraftsDir, basename), 'utf8')).toBe(
      'original-download-payload',
    );
  });

  it('validates expectedDraftsDirectory and expectedStagedFile in cleanupDraftStagedFile and copyDraftStagedFile', async () => {
    const ownerDir = path.join(tmpDir, 'owner-staged-id');
    const chatDir = path.join(ownerDir, 'chat-attachments');
    const draftsDir = path.join(chatDir, 'drafts');
    const movedDraftsDir = path.join(chatDir, 'drafts-moved');
    await fs.mkdir(draftsDir, { recursive: true });

    const sourceFile = path.join(tmpDir, 'source-upload.bin');
    await fs.writeFile(sourceFile, 'staged-bytes', 'utf8');

    const staged = await copyDraftStagedFile({
      sourceFile,
      ownerDirectory: ownerDir,
      profileRoot: tmpDir,
      fileName: 'bound-file.bin',
      assertScopeCurrent: () => undefined,
    });
    expect(staged.stagedIdentity.draftsDirectory?.ino).toBeTruthy();
    expect(staged.stagedIdentity.file?.ino).toBeTruthy();
    expect(await fs.readFile(staged.stagedPath, 'utf8')).toBe('staged-bytes');

    const ownerStat = await fs.lstat(ownerDir, { bigint: true });
    const replacementSameDir = path.join(draftsDir, 'replacement-temp.bin');
    await fs.writeFile(replacementSameDir, 'same-dir-replacement', 'utf8');
    await fs.rename(replacementSameDir, staged.stagedPath);

    cleanupDraftStagedFile(staged.stagedPath, ownerDir, {
      profileRoot: tmpDir,
      expectedOwnerDirectory: { dev: ownerStat.dev, ino: ownerStat.ino },
      expectedDraftsDirectory: staged.stagedIdentity.draftsDirectory,
      expectedStagedFile: staged.stagedIdentity.file,
    });
    expect(await fs.readFile(staged.stagedPath, 'utf8')).toBe('same-dir-replacement');

    const replacementFileStat = await fs.lstat(staged.stagedPath, { bigint: true });
    cleanupDraftStagedFile(staged.stagedPath, ownerDir, {
      profileRoot: tmpDir,
      expectedOwnerDirectory: { dev: ownerStat.dev, ino: ownerStat.ino },
      expectedDraftsDirectory: staged.stagedIdentity.draftsDirectory,
      expectedStagedFile: { dev: replacementFileStat.dev, ino: replacementFileStat.ino },
    });
    await expect(fs.access(staged.stagedPath)).rejects.toThrow();

    let scopeChecks = 0;
    await expect(
      copyDraftStagedFile({
        sourceFile,
        ownerDirectory: ownerDir,
        profileRoot: tmpDir,
        fileName: 'rollback-unchanged.bin',
        assertScopeCurrent: () => {
          scopeChecks += 1;
          if (scopeChecks === 2) throw new Error('scope changed after write');
        },
      }),
    ).rejects.toThrow(/scope changed after write/);
    await expect(fs.access(path.join(draftsDir, 'rollback-unchanged.bin'))).rejects.toThrow();

    let swapChecks = 0;
    const swappedWrite = copyDraftStagedFile({
      sourceFile,
      ownerDirectory: ownerDir,
      profileRoot: tmpDir,
      fileName: 'rollback-swapped.bin',
      assertScopeCurrent: () => {
        swapChecks += 1;
        if (swapChecks === 2) {
          renameSync(draftsDir, movedDraftsDir);
          mkdirSync(draftsDir, { recursive: true });
          writeFileSync(path.join(draftsDir, 'rollback-swapped.bin'), 'keep-swapped', 'utf8');
          throw new Error('scope changed after drafts swap');
        }
      },
    });
    if (process.platform === 'win32') {
      await expect(swappedWrite).rejects.toMatchObject({
        code: expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/),
      });
      await expect(fs.stat(movedDraftsDir)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(path.join(draftsDir, 'rollback-swapped.bin'))).rejects.toThrow();
    } else {
      await expect(swappedWrite).rejects.toThrow(/scope changed after drafts swap/);
      expect(await fs.readFile(path.join(draftsDir, 'rollback-swapped.bin'), 'utf8')).toBe('keep-swapped');
      await expect(fs.access(path.join(movedDraftsDir, 'rollback-swapped.bin'))).rejects.toThrow();
    }
  });

  it('preserves a same-directory replacement created while copyDraftStagedFile is in flight', async () => {
    const ownerADir = path.join(tmpDir, 'owner-a');
    const draftsDir = path.join(ownerADir, 'chat-attachments', 'drafts');
    await fs.mkdir(draftsDir, { recursive: true });
    const sourceFile = path.join(tmpDir, 'in-flight-source.pdf');
    await fs.writeFile(sourceFile, 'downloaded-remote-payload', 'utf8');

    const targetName = 'in-flight-replaced.pdf';
    const targetPath = path.join(draftsDir, targetName);
    const replacementTempPath = path.join(draftsDir, 'in-flight-replacement-tmp.pdf');
    const originalOpen = fs.open;
    let replaced = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await originalOpen(filePath, flags, mode);
      if (
        !replaced &&
        typeof filePath === 'string' &&
        filePath.endsWith(targetName) &&
        typeof flags === 'number' &&
        (flags & constants.O_CREAT) !== 0
      ) {
        replaced = true;
        writeFileSync(replacementTempPath, 'persisted-replacement-payload', 'utf8');
        try {
          renameSync(replacementTempPath, targetPath);
        } catch (error) {
          await handle.close().catch(() => undefined);
          throw error;
        }
      }
      return handle;
    });

    const store = makeStore({
      materializeAttachment: async ({ assertScopeCurrent }) => {
        const staged = await copyDraftStagedFile({
          sourceFile,
          ownerDirectory: ownerADir,
          profileRoot: tmpDir,
          fileName: targetName,
          assertScopeCurrent,
        });
        return {
          stagedPath: staged.stagedPath,
          stagedIdentity: staged.stagedIdentity,
          mimeType: 'application/pdf',
        };
      },
      cleanupMaterializedAttachment: async (att, context) => {
        cleanupDraftStagedFile(att.stagedPath, context?.ownerDirectory ?? ownerADir, context);
      },
    });

    const ref = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/att/in-flight-replaced.pdf',
      mimeType: 'application/pdf',
      originalName: targetName,
      size: 25,
      sha256: 'e'.repeat(64),
    });

    try {
      const mutation = store.mutate(
        {
          op: 'addAttachment',
          sessionKey: 'sess-in-flight-replace',
          attachment: {
            id: 'att-in-flight-replace',
            name: targetName,
            mimeType: 'application/pdf',
            size: 25,
            ext: '.pdf',
            category: 'pdf',
            remoteRef: ref,
          },
        },
        { caller: 'remote', sourceDeviceId: 'phone-1' },
      );
      if (process.platform === 'win32') {
        await expect(mutation).rejects.toMatchObject({
          code: expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/),
        });
      } else {
        await expect(mutation).rejects.toThrow(/Draft attachments directory changed/);
      }
    } finally {
      openSpy.mockRestore();
    }

    expect(replaced).toBe(true);
    if (process.platform === 'win32') {
      expect(await fs.readFile(replacementTempPath, 'utf8')).toBe('persisted-replacement-payload');
      expect(await fs.readFile(targetPath, 'utf8')).toBe('');
    } else {
      expect(await fs.readFile(targetPath, 'utf8')).toBe('persisted-replacement-payload');
    }
  });

  it('persists image annotation strokes and crop across reload and supports remote annotation updates without re-materializing', async () => {
    const strokes = [
      { points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop' as const, points: [{ x: 0.15, y: 0.15 }, { x: 0.85, y: 0.85 }] },
    ];
    const imageSize = { width: 1600, height: 900 };
    const materialize = vi.fn(async () => ({
      mediaUrl: BLOB_A,
      mimeType: 'image/png',
      size: 2048,
      ext: '.png',
    }));
    const store = makeStore({ materializeAttachment: materialize });

    const initial = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-annot-persist',
        attachment: {
          id: 'img-1',
          name: 'secret.png',
          mimeType: 'image/png',
          size: 2048,
          ext: '.png',
          category: 'image',
          remoteRef: buildAttachmentOssRef({
            ossKey: 'cindy/device-link/att/secret.png',
            mimeType: 'image/png',
            originalName: 'secret.png',
            size: 2048,
            sha256: 'a'.repeat(64),
          }),
        },
      },
      { caller: 'remote', sourceDeviceId: 'laptop-a' },
    );
    expect(initial.applied).toBe(true);
    expect(materialize).toHaveBeenCalledTimes(1);

    const annotated = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-annot-persist',
        attachment: {
          id: 'img-1',
          name: 'secret.png',
          mimeType: 'image/png',
          size: 2048,
          ext: '.png',
          category: 'image',
          mediaUrl: BLOB_A,
          annotationStrokes: strokes,
          annotationImageSize: imageSize,
        },
      },
      { caller: 'remote', sourceDeviceId: 'laptop-a' },
    );
    expect(annotated.applied).toBe(true);
    expect(materialize).toHaveBeenCalledTimes(1);
    expect(annotated.attachment?.annotationStrokes).toEqual(strokes);
    expect(annotated.attachment?.annotationImageSize).toEqual(imageSize);

    const reloaded = makeStore();
    const fetched = await reloaded.get('sess-annot-persist');
    expect(fetched.draft?.attachments[0]?.annotationStrokes).toEqual(strokes);
    expect(fetched.draft?.attachments[0]?.annotationImageSize).toEqual(imageSize);

    const cleared = await reloaded.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-annot-persist',
        attachment: {
          id: 'img-1',
          name: 'secret.png',
          mimeType: 'image/png',
          size: 2048,
          ext: '.png',
          category: 'image',
          mediaUrl: BLOB_A,
        },
      },
      { caller: 'remote', sourceDeviceId: 'laptop-a' },
    );
    expect(cleared.applied).toBe(true);
    expect(cleared.attachment?.annotationStrokes).toBeUndefined();
    expect((await makeStore().get('sess-annot-persist')).draft?.attachments[0]?.annotationStrokes).toBeUndefined();
  });

  it('persists browserComments locally, rejects remote callers, enforces tombstones, and degrades missing screenshots', async () => {
    const availableBlobs = new Set([BLOB_A]);
    const store = makeStore({
      assertMediaAvailable: (url) => {
        if (!availableBlobs.has(url)) throw new Error('Outbox attachment is unavailable');
      },
    });
    const comment = {
      id: 'bc-core-1',
      markerNumber: 1,
      pageUrl: 'https://example.com/page',
      target: {
        kind: 'element' as const,
        point: { x: 10, y: 20 },
        viewport: { width: 1280, height: 720 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: 'button',
        targetLabel: 'Save',
        targetRole: 'button',
        targetSelector: '#save',
        targetPath: 'html > body > button',
        nearbyText: null,
        themeVariant: 'light' as const,
        designBaseline: null,
        markerNumber: 1,
      },
      comment: 'fix margin',
      screenshot: {
        id: 'shot-1',
        name: 'browser-comment-1.png',
        mimeType: 'image/png',
        size: 1024,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: BLOB_A,
        addedAt: 1000,
      },
    };

    await expect(
      store.mutate(
        { op: 'setBrowserComments', sessionKey: 'sess-bc-core', browserComments: [comment] },
        { caller: 'remote', sourceDeviceId: 'phone-1' },
      ),
    ).rejects.toThrow('setBrowserComments is only allowed locally');

    const saved = await store.mutate(
      { op: 'setBrowserComments', sessionKey: 'sess-bc-core', browserComments: [comment] },
      { caller: 'local' },
    );
    expect(saved.applied).toBe(true);
    expect(saved.draft?.browserComments).toEqual([comment]);
    expect(store.getAllProtectedMediaUrlsSync()).toEqual([BLOB_A]);
    expect(store.getProtectedDraftSessionKeysSync()).toEqual(['sess-bc-core']);

    const withText = await store.mutate(
      { op: 'setText', sessionKey: 'sess-bc-core', text: 'check this' },
      { caller: 'local' },
    );
    expect(withText.draft?.browserComments).toEqual([comment]);

    availableBlobs.delete(BLOB_A);
    const reloaded = makeStore({
      assertMediaAvailable: (url) => {
        if (!availableBlobs.has(url)) throw new Error('Outbox attachment is unavailable');
      },
    });
    const afterMissingBlob = await reloaded.get('sess-bc-core');
    expect(afterMissingBlob.draft?.text).toBe('check this');
    expect(afterMissingBlob.draft?.browserComments).toHaveLength(1);
    expect(afterMissingBlob.draft?.browserComments?.[0]?.comment).toBe('fix margin');
    expect(afterMissingBlob.draft?.browserComments?.[0]?.screenshot.mediaUrl).toBeUndefined();

    const cleared = await reloaded.clearForLifecycle('sess-bc-core', 'sent');
    expect(cleared?.applied).toBe(true);
    const staleWrite = await reloaded.mutate(
      {
        op: 'setBrowserComments',
        sessionKey: 'sess-bc-core',
        browserComments: [comment],
        baseRevision: saved.revision,
      },
      { caller: 'local' },
    );
    expect(staleWrite.applied).toBe(false);
    expect((await reloaded.get('sess-bc-core')).draft).toBeNull();
  });

  it('preserves local browserComments on remote sent/manual clear, confirms remote caller, rejects late text, and fully clears on remote deleted or local clear', async () => {
    const store = makeStore();
    const comment = {
      id: 'bc-remote-clear-1',
      markerNumber: 1,
      pageUrl: 'https://example.com/page',
      target: {
        kind: 'element' as const,
        point: { x: 10, y: 20 },
        viewport: { width: 1280, height: 720 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: 'button',
        targetLabel: 'Save',
        targetRole: 'button',
        targetSelector: '#save',
        targetPath: 'html > body > button',
        nearbyText: null,
        themeVariant: 'light' as const,
        designBaseline: null,
        markerNumber: 1,
      },
      comment: 'keep this web annotation',
      screenshot: {
        id: 'shot-rc-1',
        name: 'browser-comment-1.png',
        mimeType: 'image/png',
        size: 1024,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: BLOB_A,
        addedAt: 1000,
      },
    };

    clock = 1000;
    const textRev = await store.mutate(
      { op: 'setText', sessionKey: 'sess-rc', text: 'sent from phone', updatedAt: 1000 },
      { caller: 'local' },
    );
    const attRev = await store.mutate(
      {
        op: 'addAttachment',
        sessionKey: 'sess-rc',
        attachment: {
          id: 'att-rc',
          name: 'photo.png',
          mimeType: 'image/png',
          size: 512,
          ext: '.png',
          category: 'image',
          mediaUrl: BLOB_A,
        },
        updatedAt: 1005,
      },
      { caller: 'local' },
    );
    await store.mutate(
      { op: 'setBrowserComments', sessionKey: 'sess-rc', browserComments: [comment], updatedAt: 1010 },
      { caller: 'local' },
    );

    clock = 2000;
    const remoteSentClear = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-rc',
        reason: 'sent',
        baseRevision: attRev.revision,
        updatedAt: 2000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    const mobileConfirmed = Boolean(
      remoteSentClear &&
        (remoteSentClear.applied ||
          (remoteSentClear.draft === null && remoteSentClear.clearedAt !== undefined)),
    );
    expect(mobileConfirmed).toBe(true);
    expect(remoteSentClear.applied).toBe(true);
    expect(remoteSentClear.draft).toBeNull();
    expect(remoteSentClear.clearedAt).toBeDefined();

    const reloaded = makeStore();
    const afterRemoteSent = await reloaded.get('sess-rc');
    expect(afterRemoteSent.draft?.text).toBe('');
    expect(afterRemoteSent.draft?.attachments).toEqual([]);
    expect(afterRemoteSent.draft?.browserComments).toEqual([comment]);

    const lateTextByBaseRev = await reloaded.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-rc',
        text: 'stale text before clear',
        baseRevision: textRev.revision,
        updatedAt: 3000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(lateTextByBaseRev.applied).toBe(false);
    expect(lateTextByBaseRev.draft).toBeNull();
    expect(lateTextByBaseRev.clearedAt).toBe(remoteSentClear.clearedAt);

    const lateTextByTimestamp = await reloaded.mutate(
      {
        op: 'setText',
        sessionKey: 'sess-rc',
        text: 'stale text without baseRev',
        updatedAt: remoteSentClear.clearedAt! - 10,
      },
      { caller: 'remote', sourceDeviceId: 'phone-2' },
    );
    expect(lateTextByTimestamp.applied).toBe(false);
    expect(lateTextByTimestamp.draft).toBeNull();
    expect((await reloaded.get('sess-rc')).draft?.text).toBe('');
    expect((await reloaded.get('sess-rc')).draft?.browserComments).toEqual([comment]);

    const remoteManualClear = await reloaded.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-rc',
        reason: 'manual',
        updatedAt: 4000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(remoteManualClear.draft).toBeNull();
    expect(remoteManualClear.clearedAt).toBeDefined();
    expect(
      Boolean(
        remoteManualClear.applied ||
          (remoteManualClear.draft === null && remoteManualClear.clearedAt !== undefined),
      ),
    ).toBe(true);
    expect((await makeStore().get('sess-rc')).draft?.browserComments).toEqual([comment]);

    const remoteDeletedClear = await reloaded.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-rc',
        reason: 'deleted',
        updatedAt: 5000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(remoteDeletedClear.applied).toBe(true);
    expect(remoteDeletedClear.draft).toBeNull();
    expect((await makeStore().get('sess-rc')).draft).toBeNull();
  });

  it('rejects stale pre-clear setBrowserComments after clear plus setText while allowing post-clear comments, concurrent text edits, and remote-clear-preserved comment writes', async () => {
    const store = makeStore();
    const makeComment = (id: string, text: string) => ({
      id,
      markerNumber: 1,
      pageUrl: 'https://example.com/app',
      target: {
        kind: 'element' as const,
        point: { x: 10, y: 20 },
        viewport: { width: 1280, height: 720 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: 'button',
        targetLabel: 'Save',
        targetRole: 'button',
        targetSelector: '#save',
        targetPath: 'html > body > button',
        nearbyText: null,
        themeVariant: 'light' as const,
        designBaseline: null,
        markerNumber: 1,
      },
      comment: text,
      screenshot: {
        id: `shot-${id}`,
        name: `${id}.png`,
        mimeType: 'image/png',
        size: 1024,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: BLOB_A,
        addedAt: 1000,
      },
    });
    const oldComment = makeComment('bc-old', 'already sent');
    const freshComment = makeComment('bc-fresh', 'new comment after clear');

    clock = 1000;
    const r1 = await store.mutate(
      { op: 'setBrowserComments', sessionKey: 'sess-bc-clear-race', browserComments: [oldComment], updatedAt: 1000 },
      { caller: 'local' },
    );
    expect(r1.applied).toBe(true);

    clock = 2000;
    const r2 = await store.mutate(
      { op: 'clear', sessionKey: 'sess-bc-clear-race', reason: 'sent', updatedAt: 2000 },
      { caller: 'local' },
    );
    expect(r2.applied).toBe(true);

    clock = 3000;
    const r3 = await store.mutate(
      { op: 'setText', sessionKey: 'sess-bc-clear-race', text: 'fresh draft', updatedAt: 3000 },
      { caller: 'local' },
    );
    expect(r3.applied).toBe(true);

    const lateWithOldBase = await store.mutate(
      {
        op: 'setBrowserComments',
        sessionKey: 'sess-bc-clear-race',
        browserComments: [oldComment],
        baseRevision: r1.revision,
        updatedAt: 3500,
      },
      { caller: 'local' },
    );
    expect(lateWithOldBase.applied).toBe(false);
    expect(lateWithOldBase.draft?.text).toBe('fresh draft');
    expect(lateWithOldBase.draft?.browserComments).toBeUndefined();

    const lateWithoutBase = await store.mutate(
      {
        op: 'setBrowserComments',
        sessionKey: 'sess-bc-clear-race',
        browserComments: [oldComment],
        updatedAt: 1500,
      },
      { caller: 'local' },
    );
    expect(lateWithoutBase.applied).toBe(false);
    expect((await store.get('sess-bc-clear-race')).draft?.browserComments).toBeUndefined();

    const afterClearNew = await store.mutate(
      {
        op: 'setBrowserComments',
        sessionKey: 'sess-bc-clear-race',
        browserComments: [freshComment],
        baseRevision: r3.revision,
        updatedAt: 4000,
      },
      { caller: 'local' },
    );
    expect(afterClearNew.applied).toBe(true);
    expect(afterClearNew.draft?.browserComments).toEqual([freshComment]);

    clock = 5000;
    const textOnlyEdit = await store.mutate(
      { op: 'setText', sessionKey: 'sess-bc-clear-race', text: 'fresh draft edited in window B', updatedAt: 5000 },
      { caller: 'local' },
    );
    expect(textOnlyEdit.applied).toBe(true);

    const commentAfterTextEdit = await store.mutate(
      {
        op: 'setBrowserComments',
        sessionKey: 'sess-bc-clear-race',
        browserComments: [freshComment, makeComment('bc-second', 'second comment')],
        baseRevision: afterClearNew.revision,
        updatedAt: 5100,
      },
      { caller: 'local' },
    );
    expect(commentAfterTextEdit.applied).toBe(true);
    expect(commentAfterTextEdit.draft?.browserComments?.map((item) => item.id)).toEqual([
      'bc-fresh',
      'bc-second',
    ]);

    clock = 6000;
    const remotePreservingClear = await store.mutate(
      {
        op: 'clear',
        sessionKey: 'sess-bc-clear-race',
        reason: 'sent',
        baseRevision: textOnlyEdit.revision,
        updatedAt: 6000,
      },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(remotePreservingClear.applied).toBe(true);

    const inFlightLocalComment = await store.mutate(
      {
        op: 'setBrowserComments',
        sessionKey: 'sess-bc-clear-race',
        browserComments: [freshComment, makeComment('bc-third', 'in-flight during remote clear')],
        baseRevision: commentAfterTextEdit.revision,
        updatedAt: 6100,
      },
      { caller: 'local' },
    );
    expect(inFlightLocalComment.applied).toBe(true);
    expect(inFlightLocalComment.draft?.browserComments?.map((item) => item.id)).toEqual([
      'bc-fresh',
      'bc-third',
    ]);
  });
});

describe('draftStagedPathKey', () => {
  it('folds case on Windows so reference tracking matches the ownership check', () => {
    const live = path.join(os.tmpdir(), 'owner', 'chat-attachments', 'drafts', 'a.pdf');
    const removed = path.join(os.tmpdir(), 'owner', 'CHAT-ATTACHMENTS', 'drafts', 'a.pdf');
    expect(draftStagedPathKey(removed, 'win32')).toBe(draftStagedPathKey(live, 'win32'));
    expect(draftStagedPathKey(removed, 'linux')).not.toBe(draftStagedPathKey(live, 'linux'));
  });
});
