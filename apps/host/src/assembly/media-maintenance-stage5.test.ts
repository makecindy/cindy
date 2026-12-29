import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import * as deadDirs from '../../../desktop/src/main/cindy-media/legacyDeadDirs.js';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.js';
import { chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { createDraftProtection, createMediaMaintenanceBindings } from './media-maintenance-stage5.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';

test('the sealed media bindings stage, ingest, scan and clean only the enrolled profile', async () => {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sealed-media-')));
  const raw = new Database(':memory:');
  try {
    const db = drizzle(raw, { schema });
    raw.exec(await fs.readFile(new URL('../../../desktop/drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8'));
    const store = createBlobStore({ getUserDataDir: () => profile });
    const doc = createDraftProtection();
    const report = doc.enroll(1, 'A', {});
    let sequence = 0;
    const source = path.join(profile, 'source.png');
    const check = () => {};
    const map = createMediaMaintenanceBindings(() => ({
      profile, database: db, owner: 'A', check, progress: undefined,
      wallpaper: { cached: () => ({ url: '', file: source }), temp: () => profile, cdn: () => null,
        request: () => { throw Error('unexpected request'); }, log: console,
        publish: async () => { throw Error('unexpected publication'); }, download: async () => { throw Error('unexpected download'); } },
      companion: { clear: async () => ({}), drop: async () => ({}), patch: async () => ({}), recycle: async () => {} },
      clearGlobalWallpaper: async guard => guard(), clearCustomSelectionUnlessPlaylistActive: async guard => guard(), appearance: () => ({}),
      canDiscard: () => true, ownsSession: id => id === 'A',
      reportDraft: urls => report.report(++sequence, urls), openGrantedImage: file => {
        assert.equal(file, source); return fs.open(file);
      },
      source: { isPathAllowed: file => file === source, realpath: fs.realpath, stat: file => fs.stat(file, { bigint: true }),
        openSource: async file => {
          const fd = await fs.open(file);
          return { stat: () => fd.stat({ bigint: true }), close: () => fd.close(),
            copyTo: async target => target.writeFile(await fd.readFile()) };
        } },
      captureProtection: async () => {
        const snap = doc.snapshot();
        return { complete: snap.complete, hashes: new Set(snap.urls.map(url => store.parseBlobUrl(url)!.hash)),
          assertCurrent: () => assert.ok(snap.isCurrent()) };
      },
      maintenance: () => ({ protection: async () => ({ complete: true, live: new Set() }), legacyRoot: () => profile,
        legacyDeadDirs: deadDirs, blobStore: store, log: console, captureRemoteMediaOwner: () => check, beginRemoteMediaCacheCleanup: () => check }),
    }));
    const ctx = { signal: new AbortController().signal } as HostIpcHandlerContext;
    const call = (key: string, ...args: unknown[]) => map[key](args, ctx);
    assert.equal(Object.keys(map).length, 17);
    const scan = await call('cindy-media:storage-scan', {}) as { success: boolean; protectionComplete: boolean };
    assert.equal(scan.success, true); assert.equal(scan.protectionComplete, false);
    assert.deepEqual(await fs.readdir(profile), []);
    for (const kind of ['image', 'video']) assert.equal(await call('appearance-settings:ensure-wallpaper-' + kind, 'cindy-window'), null);
    await call('appearance-settings:remove-wallpaper');
    for (const command of ['set-patch', 'reset', 'remove-wallpaper', 'delete-entry']) await call('companion-wallpapers:' + command, 'bot-a', {});
    await fs.writeFile(source, 'abc');
    const staged = await call('chat-attachment:stage', { sourcePath: source, suggestedName: 'sample.exe' }) as { path: string };
    assert.equal(await fs.readFile(staged.path, 'utf8'), 'abc');
    await call('chat-attachment:cleanup', [staged.path]);
    await assert.rejects(fs.access(staged.path));
    const stagedAgain = await call('chat-attachment:stage', { sourcePath: source, suggestedName: 'clear-me.exe' }) as { path: string };
    const otherOwnerRoot = chatAttachmentOwnerCacheRoot(profile, 'B');
    const legacyDir = path.join(profile, 'cc-agent', 'images', 's1');
    await fs.mkdir(otherOwnerRoot, { recursive: true });
    await fs.mkdir(legacyDir, { recursive: true });
    const otherFile = path.join(otherOwnerRoot, 'keep.bin');
    const legacyFile = path.join(legacyDir, 'keep.png');
    await fs.writeFile(otherFile, 'other');
    await fs.writeFile(legacyFile, 'legacy');
    assert.deepEqual(await call('cindy-media:chat-attachments-clear'), { cleared: true });
    await assert.rejects(fs.access(stagedAgain.path));
    await assert.rejects(fs.access(chatAttachmentOwnerCacheRoot(profile, 'A')));
    assert.equal(await fs.readFile(otherFile, 'utf8'), 'other');
    assert.equal(await fs.readFile(legacyFile, 'utf8'), 'legacy');
    assert.deepEqual(await call('cindy-media:chat-attachments-clear'), { cleared: true });
    await assert.rejects(fs.access(chatAttachmentOwnerCacheRoot(profile, 'A')));
    const reopened = await call('chat-attachment:stage', { sourcePath: source, suggestedName: 'reopen.exe' }) as { path: string };
    assert.equal(await fs.readFile(reopened.path, 'utf8'), 'abc');
    await call('chat-attachment:cleanup', [reopened.path]);
    const admissions: boolean[] = [];
    raw.function('record_admission', () => { admissions.push(existsSync(path.join(profile, '.outbox-media.lock'))); return 1; });
    raw.exec('CREATE TEMP TRIGGER check_ingest BEFORE INSERT ON media_blobs BEGIN SELECT record_admission(); END');
    const image = await call('image-cache:from-path', { sourcePath: source }) as { url: string };
    assert.deepEqual(await call('image-cache:from-buffer', { buffer: Buffer.from('abc'), mimeType: 'image/png' }), image);
    await call('image-cache:cleanup-files', [image.url]);
    await call('image-cache:cleanup-session', 'A');
    await call('cindy-media:report-draft-urls', [image.url]);
    const hash = store.parseBlobUrl(image.url)!.hash;
    raw.prepare('UPDATE media_blobs SET created_at=0,last_access_at=0').run();
    const cleanup = async () => await call('cindy-media:storage-cleanup', { zeroRefHashes: [hash] }) as { zeroRef: { deleted: number } };
    assert.equal((await cleanup()).zeroRef.deleted, 0);
    await call('cindy-media:report-draft-urls', []);
    let republished: Promise<unknown> | undefined;
    raw.function('queue_ingest', () => {
      republished = Promise.resolve().then(() => call('image-cache:from-buffer', { buffer: Buffer.from('abc'), mimeType: 'image/png' }));
      return 1;
    });
    raw.exec('CREATE TEMP TRIGGER race_ingest AFTER DELETE ON media_blobs BEGIN SELECT queue_ingest(); END');
    assert.equal((await cleanup()).zeroRef.deleted, 1);
    assert.deepEqual(await republished, image);
    assert.deepEqual(admissions, [true, true, true], 'P1-1 each SQLite image publication holds the cleanup lock');
    assert.equal(raw.prepare('SELECT count(*) FROM media_blobs').pluck().get(), 1);
    assert.equal((await fs.readFile(store.resolveHashRef(hash, '.png').absPath)).toString(), 'abc');
  } finally { raw.close(); await fs.rm(profile, { recursive: true, force: true }); }
});
