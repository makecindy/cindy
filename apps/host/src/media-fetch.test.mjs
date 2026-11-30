import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { hostBlobStore } from './media-store.ts';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import os from 'node:os';
import path from 'node:path';
import { createHostMediaFetch } from './media-fetch.ts';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';

// The controller reads Host media by asking the Host to upload it to the relay's
// object store. Only paths the desktop's own boundary admits may be uploaded, and
// schemes the Host never produces must fail closed rather than be guessed.
function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-media-fetch-'));
  configureUserDataDir(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const uploads = [];
  const media = createHostMediaFetch({
    uploadLocalFile: async (absPath, opts) => {
      uploads.push({ absPath, opts });
      return { key: 'cindy/device-link/owner-a/blob.png', size: 3, contentType: 'image/png', sha256: 'a'.repeat(64) };
    },
  });
  return { root, uploads, media };
}

test('Host uploads a referenced local file for a controller', async t => {
  const { root, uploads, media } = fixture(t);
  const file = path.join(root, 'chart.png');
  writeFileSync(file, Buffer.from([1, 2, 3]));
  const result = await media.fetchLocalMediaToOss({ url: `xdt-file://local/?path=${encodeURIComponent(file)}` });
  assert.equal(result.ossKey, 'cindy/device-link/owner-a/blob.png');
  assert.equal(result.size, 3);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].absPath, await realpath(file));
});

test('Host refuses media schemes and paths it does not serve', async t => {
  const { root, uploads, media } = fixture(t);
  await assert.rejects(media.fetchLocalMediaToOss({ url: 'xdt-video://sess/v.mp4' }), /xdt-video/);
  await assert.rejects(
    media.fetchLocalMediaToOss({ url: `xdt-file://local/?path=${encodeURIComponent(path.join(os.homedir(), '.ssh', 'config'))}` }),
    /敏感目录/,
  );
  await assert.rejects(media.fetchLocalMediaToOss({ url: 'xdt-file://local/?path=relative.txt' }), /绝对路径/);
  const small = path.join(root, 'small.txt');
  writeFileSync(small, 'abc');
  await assert.rejects(
    media.fetchLocalMediaToOss({ url: `xdt-file://local/?path=${encodeURIComponent(small)}&maxBytes=1` }),
    /大小上限/,
  );
  assert.equal(uploads.length, 0);
});

// Unit, #14043: fetchLocalMediaToOss must reject the same shared-store blob
// after an account switch, even for cached/inline reads or local file/audio paths.
test('Host serves a shared-store blob only to its ledger owner', async t => {
  const { uploads, media } = fixture(t);
  const blob = await hostBlobStore.writeBlob({ buffer: Buffer.from('abc'), mimeType: 'image/png' });
  const url = blob.url;
  const { absPath } = hostBlobStore.resolveSafe(url);
  const localUrls = ['xdt-file', 'xdt-audio'].map(scheme =>
    `${scheme}://local/?path=${encodeURIComponent(absPath)}`,
  );
  function signIn(id) {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE media_blobs (hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER)');
    t.after(() => db.close());
    commitVolatileAppSession('cloud', id);
    setCurrentDbClient({ drizzle: drizzle(db) }, id);
    return db;
  }
  t.after(() => { clearCurrentDbClient(); commitVolatileAppSession('signed-out'); });
  signIn('a').prepare('INSERT INTO media_blobs VALUES (?, ?, ?, ?)').run(blob.hash, '.png', 'image/png', 3);
  assert.ok((await media.fetchLocalMediaToOss({ url })).ossKey);
  for (const localUrl of localUrls) {
    const prepared = await media.fetchLocalMediaToOss({ url: localUrl, prepareOnly: true });
    assert.equal(prepared.inlineBase64, Buffer.from('abc').toString('base64'));
  }
  signIn('b');
  for (const opts of [{}, { thumbnail: true }, { prepareOnly: true }]) {
    await assert.rejects(media.fetchLocalMediaToOss({ url, ...opts }), /not available in this account/);
  }
  for (const localUrl of localUrls) {
    await assert.rejects(
      media.fetchLocalMediaToOss({ url: localUrl, prepareOnly: true }),
      /not available in this account/,
    );
  }
  assert.equal(uploads.length, 1);
});
