import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { readCachedImage } from '../readCachedImage.js';

const owner = vi.hoisted(() => ({ dataOwnerId: 'local', ownerGeneration: 1 }));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ ...owner }), isAppSessionBoundaryPending: () => false,
}));

describe('embedded image cache reader', () => {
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
