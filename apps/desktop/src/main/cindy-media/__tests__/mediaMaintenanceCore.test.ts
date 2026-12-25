import { renameSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import type { WebContents, WebFrameMain } from 'electron';
import { reportDraftUrls, getAllRegisteredDraftUrls } from '../draftUrlRegistry.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as pinnedDirectory from '../../utils/pinnedDirectory.js';
import { createCompanionWallpaperCommands } from '../../companionWallpaperCommandsCore.js';
import { stagePinnedAttachment } from '../stagedAttachmentCore.js';
import { createDraftProtection, createStorageMaintenance, removeMediaCandidates } from '../storageMaintenanceCore.js';
import { createImageCacheStore } from '../../imageCacheStore.js';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-admission-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('A1 rechecks the request after another wallpaper writer releases the lock', async () => {
  let current = true;
  const referenced = new Set<string>();
  const file = path.join(root, 'shared.webp');
  await fs.writeFile(file, 'shared');
  let clears = 0;
  const commands = createCompanionWallpaperCommands({
    lock: async work => { referenced.add(file); current = false; return work(); },
    clear: async () => { clears++; return {}; }, patch: async () => ({}), drop: async () => ({}),
    recycle: async () => { if (!referenced.has(file)) await fs.unlink(file); },
  });
  await expect(commands('remove-wallpaper', 'bot-a', undefined, () => { if (!current) throw Error('revoked'); })).rejects.toThrow();
  expect(clears).toBe(0);
  await commands('remove-wallpaper', 'bot-a', undefined, () => {});
  expect(clears).toBe(1);
  expect(await fs.readFile(file, 'utf8')).toBe('shared');
});

it('A2 withholds the staged rename when ownership changes during copying', async () => {
  const directory = path.join(root, 'A');
  let owner = 'A';
  const write = (next: string) => stagePinnedAttachment(root, directory, 'app', {
    expectedSize: 1n, assertWritable: () => { if (owner !== 'A') throw Error('owner'); },
    copyTo: async file => { await file.writeFile('a'); owner = next; },
  });
  await expect(write('B')).rejects.toThrow('owner');
  expect(await fs.readdir(directory)).toEqual([]);
  expect(await fs.readdir(root)).toEqual(['A']);
  owner = 'A';
  expect(await fs.readFile(await write('A'), 'utf8')).toBe('a');
});

it('A2 discards a published attachment when ownership changes at publication', async () => {
  const directory = path.join(root, 'A');
  let owner = 'A';
  const publish = pinnedDirectory.replacePinnedSibling;
  const spy = vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementationOnce((...args) => {
    const published = publish(...args);
    owner = 'B';
    return published;
  });
  try {
    await expect(stagePinnedAttachment(root, directory, 'app', {
      expectedSize: 1n, assertWritable: () => { if (owner !== 'A') throw Error('owner'); },
      copyTo: file => file.writeFile('a'),
    })).rejects.toThrow('owner');
    expect(spy).toHaveBeenCalledOnce();
    expect(await fs.readdir(directory)).toEqual([]);
  } finally { spy.mockRestore(); }
});

function replaceWithSuccessor(file: string): boolean {
  try { renameSync(file, file + '.moved'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
    return false;
  }
  writeFileSync(file, 'successor');
  return true;
}

it('A2 keeps a successor that replaced the published attachment before the owner check', async () => {
  const directory = path.join(root, 'A');
  let owner = 'A';
  let swapped = false;
  const publish = pinnedDirectory.replacePinnedSibling;
  const spy = vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementationOnce((source, destination, ...rest) => {
    const result = publish(source, destination, ...rest);
    swapped = replaceWithSuccessor(destination);
    owner = 'B';
    return result;
  });
  try {
    await expect(stagePinnedAttachment(root, directory, 'app', {
      expectedSize: 1n, assertWritable: () => { if (owner !== 'A') throw Error('owner'); },
      copyTo: file => file.writeFile('a'),
    })).rejects.toThrow();
    const left = (await fs.readdir(directory)).filter(entry => entry.endsWith('.bin'));
    expect(left).toHaveLength(swapped ? 1 : 0);
    if (swapped) expect(await fs.readFile(path.join(directory, left[0]), 'utf8')).toBe('successor');
  } finally { spy.mockRestore(); }
});

it.each(['completes', 'fails'] as const)('A2 keeps a successor that replaced the temporary file while the copy %s', async outcome => {
  const directory = path.join(root, 'A');
  let temporary = '';
  let swapped = false;
  const staged = stagePinnedAttachment(root, directory, 'app', {
    expectedSize: 2n,
    copyTo: async file => {
      await file.write('a');
      const [name] = (await fs.readdir(directory)).filter(entry => entry.endsWith('.part'));
      temporary = path.join(directory, name);
      swapped = replaceWithSuccessor(temporary);
      if (outcome === 'fails') throw Error('interrupted');
      await file.write('b');
    },
  });
  const result = await staged.then(file => ({ file }), (error: Error) => ({ error }));
  if (outcome === 'fails') expect(result).toMatchObject({ error: { message: 'interrupted' } });
  else if (swapped) expect(result).toMatchObject({ error: { message: 'Invalid staged file' } });
  else expect(await fs.readFile((result as { file: string }).file, 'utf8')).toBe('ab');
  const entries = await fs.readdir(directory);
  if (swapped) {
    expect(await fs.readFile(temporary, 'utf8')).toBe('successor');
    expect(entries.filter(entry => entry.endsWith('.bin'))).toEqual([]);
  } else {
    expect(entries.filter(entry => entry.endsWith('.part'))).toEqual([]);
    expect(entries.filter(entry => entry.endsWith('.bin'))).toHaveLength(outcome === 'fails' ? 0 : 1);
  }
});

it('A2 leaves a successor at the temporary path after publication', async () => {
  const directory = path.join(root, 'A');
  let temporary = '';
  const publish = pinnedDirectory.replacePinnedSibling;
  const spy = vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementationOnce((source, ...rest) => {
    const result = publish(source, ...rest);
    temporary = source;
    writeFileSync(source, 'successor');
    return result;
  });
  try {
    const staged = await stagePinnedAttachment(root, directory, 'app', {
      expectedSize: 1n, copyTo: file => file.writeFile('a'),
    });
    expect(await fs.readFile(staged, 'utf8')).toBe('a');
    expect(await fs.readFile(path.join(directory, path.basename(temporary)), 'utf8')).toBe('successor');
  } finally { spy.mockRestore(); }
});

it('A3 refuses a redirected legacy session parent before removing any image', async () => {
  const cache = createImageCacheStore(() => root);
  const foreign = path.join(root, 'B');
  const parent = path.dirname(cache.getSessionDir('A'));
  await fs.mkdir(path.join(foreign, 'A'), { recursive: true });
  await fs.mkdir(path.dirname(parent), { recursive: true });
  await fs.symlink(foreign, parent, 'junction');
  const marker = path.join(foreign, 'A', 'private.png');
  await fs.writeFile(marker, 'retained');
  await expect(cache.removeSession('A')).rejects.toThrow();
  expect(await fs.readFile(marker, 'utf8')).toBe('retained');
});

it('A4 drops late reports and treats unpublished or truncated document views as incomplete', () => {
  const docs = createDraftProtection();
  const old = docs.enroll(1, 'A', {});
  const next = docs.enroll(1, 'A', {});
  expect(docs.snapshot().complete).toBe(false);
  next.report(1, ['new']);
  old.report(2, []);
  old.close();
  expect(docs.snapshot()).toMatchObject({ complete: true, urls: ['new'] });
  const stamp = docs.snapshot();
  next.report(2, Array(1001).fill('x'));
  expect(stamp.isCurrent()).toBe(false);
  expect(docs.snapshot().complete).toBe(false);
});

it.each(['zero-ref', 'remote-media'])('A5 keeps %s bytes after the record reappears', async kind => {
  const file = path.join(root, 'blob');
  await fs.writeFile(file, 'keep');
  let lookups = 0;
  const result = await removeMediaCandidates({
    records: { getBlobInfo: async () => { lookups++; return { ext: '.png', mimeType: 'image/png', bytes: 4 }; },
      deleteZeroRefBlobRecord: async () => true, deleteCacheBlobRecord: async () => true,
      removeIntegrationCacheRefs: async () => {} },
    withUnprotected: async (items, consume) => { for (const id of items) await consume(id); return 0; },
    deleteFile: async () => fs.unlink(file),
  }, ['item'], new Set(), kind === 'zero-ref' ? { cutoff: 1 } : { integration: kind }, () => {});
  expect(result).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
  expect(lookups).toBe(2);
  expect(await fs.readFile(file, 'utf8')).toBe('keep');
});

it('A3 stops an image between blob publication and ledger registration', async () => {
  const { createChatAttachments } = await import('../chatAttachmentsCore.js');
  const { createBlobStore } = await import('../blobStore.js');
  const { default: Database } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const schema = await import('../../localDb/schema.js');
  const store = createBlobStore({ getUserDataDir: () => root });
  const original = store.writeBlob;
  const databases = [new Database(':memory:'), new Database(':memory:')];
  try {
    const migration = await fs.readFile(new URL('../../../../drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8');
    for (const db of databases) db.exec(migration);
    let current = true;
    const chat = createChatAttachments({ blobStore: { ...store, writeBlob: async input => {
      const value = await original(input);
      current = false;
      return value;
    } } });
    await expect(chat.ingestChatImageBuffer({ buffer: Buffer.from('blob'), mimeType: 'image/png',
      assertStillValid: () => { if (!current) throw Error('database changed'); } },
      drizzle(databases[0], { schema }))).rejects.toThrow('database changed');
    for (const db of databases) expect(db.prepare('SELECT count(*) FROM media_blobs').pluck().get()).toBe(0);
  } finally { for (const db of databases) db.close(); }
});

it('P1-2 preserves a successor when the named session directory changes at deletion', async () => {
  const cache = createImageCacheStore(() => root);
  const directory = cache.getSessionDir('room');
  const successor = directory + '-next';
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(successor);
  await fs.writeFile(path.join(successor, 'next.png'), 'next');
  let attempted = false;
  let swapped = false;
  await expect(cache.removeSession('room', () => {
    if (attempted) return;
    attempted = true;
    renameSync(directory, directory + '-old');
    renameSync(successor, directory);
    swapped = true;
  })).rejects.toThrow();
  expect(await fs.readFile(path.join(swapped ? directory : successor, 'next.png'), 'utf8')).toBe('next');
});

it('P1-3 accepts the replacement main frame and ignores a late empty report', () => {
  const original = { frameToken: 'first' };
  const sender = Object.assign(new EventEmitter(), { id: 81, mainFrame: original });
  const report = (frame: typeof original, urls: string[]) =>
    reportDraftUrls(sender as unknown as WebContents, urls, frame as WebFrameMain);
  try {
    report(original, ['first']);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    report(original, []);
    expect(getAllRegisteredDraftUrls).toThrow();
    sender.mainFrame = { frameToken: 'second' };
    sender.emit('did-navigate');
    report(sender.mainFrame, ['keep']);
    report(original, []);
    expect(getAllRegisteredDraftUrls()).toEqual(['keep']);
    report(sender.mainFrame, []);
    expect(getAllRegisteredDraftUrls()).toEqual([]);
  } finally { sender.emit('destroyed'); }
});

function navigationFixture() {
  const original = { frameToken: 'first' };
  const sender = Object.assign(new EventEmitter(), { id: 82, mainFrame: original });
  const report = (frame: typeof original, urls: string[]) =>
    reportDraftUrls(sender as unknown as WebContents, urls, frame as WebFrameMain);
  return { original, sender, report };
}

it('P1-4 keeps the visible document protected when its navigation is abandoned', () => {
  const { original, sender, report } = navigationFixture();
  try {
    report(original, ['first']);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(getAllRegisteredDraftUrls).toThrow();
    sender.emit('did-stop-loading');
    expect(getAllRegisteredDraftUrls()).toEqual(['first']);
  } finally { sender.emit('destroyed'); }
});

it('P1-5 withholds a committed document until it reports, even after loading stops', () => {
  const { original, sender, report } = navigationFixture();
  try {
    report(original, ['first']);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    sender.emit('did-stop-loading');
    report(original, ['first']);
    sender.mainFrame = { frameToken: 'second' };
    sender.emit('did-navigate');
    sender.emit('did-stop-loading');
    report(original, []);
    expect(getAllRegisteredDraftUrls).toThrow();
    report(sender.mainFrame, []);
    expect(getAllRegisteredDraftUrls()).toEqual([]);
  } finally { sender.emit('destroyed'); }
});

it('P1-6 keeps the main navigation suspended when only a subframe fails to load', () => {
  const { original, sender, report } = navigationFixture();
  try {
    report(original, ['first']);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    sender.emit('did-fail-load', {}, -3, 'aborted', 'https://frame.example', false);
    expect(getAllRegisteredDraftUrls).toThrow();
    sender.emit('did-fail-load', {}, -3, 'aborted', 'https://main.example', true);
    expect(getAllRegisteredDraftUrls()).toEqual(['first']);
  } finally { sender.emit('destroyed'); }
});

it('reports interrupted remote-media cleanup when drain becomes invalid after eviction starts', async () => {
  let drained = true;
  let released = false;
  const finish = Object.assign(() => { released = true; }, {
    drain: async () => {},
    assertDrained: () => { if (!drained) throw new Error('drain lost'); },
  });
  const maintenance = createStorageMaintenance({
    database: () => undefined,
    protection: async () => ({ live: new Set(), complete: true, assertCurrent: () => {} }),
    legacyRoot: () => root,
    recycler: {
      TMP_FILE_MAX_AGE_MS: 1,
      scanCache: async () => ({ totalBytes: 0, count: 0, limitBytes: 0, excessBytes: 0, evictable: [] }),
      scanZeroRef: async () => ({ count: 0, bytes: 0, hashes: [], protectedCount: 0 }),
      deleteZeroRefBlobs: async () => ({ deleted: 0, freedBytes: 0, skipped: 0 }),
      evictCacheBlobs: async ({ hashes, assertStillValid }) => {
        drained = false;
        try { assertStillValid?.(); } catch { return { deleted: 1, freedBytes: 4, skipped: hashes.length - 1 }; }
        return { deleted: hashes.length, freedBytes: 8, skipped: 0 };
      },
    },
    blobStore: { listStaleTmpFiles: async () => [], cleanupTmpFiles: async () => ({ removed: 0, skipped: 0, freedBytes: 0 }) },
    legacyDeadDirs: { scanDeadDirs: async () => [], cleanDeadDirs: async () => ({ removed: [], skipped: [], freedBytes: 0 }) },
    log: { warn: () => {}, info: () => {}, error: () => {} },
    captureRemoteMediaOwner: () => () => {},
    beginRemoteMediaCacheCleanup: () => finish,
  });
  const result = await maintenance.cleanup({
    scope: 'remote-media', draftUrls: [], zeroRefHashes: [],
    evictCacheHashes: ['a', 'b'], deadDirNames: [], cleanTmpFiles: false,
  });
  expect(released).toBe(true);
  expect(result.protectionComplete).toBe(false);
  expect(result.cacheEvicted).toEqual({ deleted: 1, freedBytes: 4, skipped: 1 });
});
