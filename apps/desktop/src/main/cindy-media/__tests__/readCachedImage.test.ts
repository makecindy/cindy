import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { createBlobStore } from '../blobStore.js';
import { readCachedImage, readPreviewSize } from '../readCachedImage.js';

const owner = vi.hoisted(() => ({ dataOwnerId: 'local', ownerGeneration: 1 }));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ ...owner }), isAppSessionBoundaryPending: () => false,
}));

describe('embedded image cache reader', () => {
  it('reads only owned blob dimensions and discards an in-flight owner change', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'preview-size-'));
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE media_blobs (hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER)');
      setCurrentDbClient(createDbClientForHandle({ db, drizzle: drizzle(db) }), owner.dataOwnerId);
      const store = createBlobStore({ getUserDataDir: () => root });
      const buffer = Buffer.from('89504e470d0a1a0a0000000d494844520000200000002000', 'hex');
      const { url, hash } = await store.writeBlob({ buffer, mimeType: 'image/png' });
      await expect(readPreviewSize({ url }, root)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', ?, 1, 1, 1)").run(hash, buffer.length);
      await expect(readPreviewSize({ url }, root)).resolves.toEqual({ width: 8192, height: 8192 });
      await expect(readPreviewSize({ url: url + '?extra=1' }, root)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const pending = readPreviewSize({ url }, root);
      owner.ownerGeneration++;
      await expect(pending).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    } finally {
      clearCurrentDbClient();
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('requires the active ledger and withholds linked files or a reply crossing an account change', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-image-'));
    const db = new Database(path.join(root, 'owner.sqlite'));
    const image = Buffer.from('owned image');
    const hash = createHash('sha256').update(image).digest('hex');
    const directory = path.join(root, 'cc-agent', 'feishu-media', 'images');
    const url = 'xdt-image://feishu-media-images/picture.png';
    const file = path.join(directory, 'picture.png');
    try {
      db.exec('CREATE TABLE media_blobs (hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER)');
      setCurrentDbClient(createDbClientForHandle({ db, drizzle: drizzle(db) }), owner.dataOwnerId);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(file, image);
      await expect(readCachedImage({ url }, root)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', ?, 1, 1, 1)").run(hash, image.length);
      const expected = { base64: image.toString('base64'), mimeType: 'image/png' };
      await expect(readCachedImage({ url }, root)).resolves.toEqual(expected);
      await expect(Promise.all([readCachedImage({ url }, root), readCachedImage({ url }, root)])).resolves.toEqual([expected, expected]);
      const inFlight = readCachedImage({ url }, root);
      owner.ownerGeneration++;
      await expect(inFlight).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
      const outside = path.join(root, 'outside');
      await fs.rename(directory, outside);
      await fs.symlink(outside, directory, 'junction');
      await expect(readCachedImage({ url }, root)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await fs.unlink(directory);
      await fs.mkdir(directory);
      await fs.symlink(path.join(outside, 'picture.png'), file);
      await expect(readCachedImage({ url }, root)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(readCachedImage({ url: '' }, root)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    } finally {
      clearCurrentDbClient();
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
