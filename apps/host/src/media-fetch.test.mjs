import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { hostBlobStore } from './media-store.ts';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.ts';
import { createMediaTransfer } from '../../desktop/src/main/device-link/mediaTransfer.ts';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import os from 'node:os';
import path from 'node:path';
import { createHostMediaFetch } from './media-fetch.ts';
import { configureUserDataDir, getUserDataDir } from '../../desktop/src/main/userDataPath.ts';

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

// Unit, #14043: shared profile image-cache files (e.g. non-image PDF attachments
// stored under cc-agent/images/<sessionId>/) must only be served to the account
// owning that session, and unowned shared cc-agent/ caches must fail closed.
test('Host serves cc-agent image-cache files only to the owning account session', async t => {
  const { root, media } = fixture(t);
  const images = createImageCacheStore(getUserDataDir);
  const srcPdf = path.join(root, 'report.pdf');
  writeFileSync(srcPdf, '%PDF-1.4\n');
  const { url } = await images.copyFromPath({
    sessionId: 'sess-owner-a',
    sourcePath: srcPdf,
    originalName: 'report.pdf',
  });
  const { absPath } = images.resolveSafe(url);
  const localUrls = ['xdt-file', 'xdt-audio'].map(scheme =>
    `${scheme}://local/?path=${encodeURIComponent(absPath)}`,
  );

  // Also place a file in a reserved shared cache namespace under cc-agent/.
  const reservedDir = path.join(root, 'cc-agent', 'feishu-media', 'images');
  mkdirSync(reservedDir, { recursive: true });
  const reservedFile = path.join(reservedDir, 'tok.png');
  writeFileSync(reservedFile, Buffer.from('xyz'));

  function signIn(id) {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
    t.after(() => db.close());
    commitVolatileAppSession('cloud', id);
    setCurrentDbClient({ drizzle: drizzle(db) }, id);
    return db;
  }
  t.after(() => { clearCurrentDbClient(); commitVolatileAppSession('signed-out'); });

  signIn('a').prepare('INSERT INTO sessions VALUES (?)').run('sess-owner-a');
  assert.ok((await media.fetchLocalMediaToOss({ url })).ossKey);
  for (const localUrl of localUrls) {
    const prepared = await media.fetchLocalMediaToOss({ url: localUrl, prepareOnly: true });
    assert.equal(prepared.inlineBase64, Buffer.from('%PDF-1.4\n').toString('base64'));
  }
  await assert.rejects(
    media.fetchLocalMediaToOss({ url: 'xdt-image://feishu-media-images/tok.png' }),
    /not available in this account/,
  );
  await assert.rejects(
    media.fetchLocalMediaToOss({ url: `xdt-file://local/?path=${encodeURIComponent(reservedFile)}`, prepareOnly: true }),
    /not available in this account/,
  );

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
});

// Unit, #14043: when fetch and uploadFetch are the same function (as on Host),
// network errors must attempt each presigned route once (default + accelerate = 2),
// not retry the identical transport twice per route (4 attempts).
test('single-transport media transfer tries each presigned upload route at most once', async t => {
  const { root } = fixture(t);
  const file = path.join(root, 'payload.bin');
  writeFileSync(file, Buffer.from('hello'));
  const putUrls = [];
  const sharedFetch = async url => {
    putUrls.push(String(url));
    throw new TypeError('fetch failed');
  };
  const transfer = createMediaTransfer({
    fetch: sharedFetch,
    uploadFetch: sharedFetch,
    deviceLinkApiFetch: async () => ({
      putUrl: 'https://default.example/obj',
      accelerateUrl: 'https://accel.example/obj',
      key: 'cindy/device-link/k.bin',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    officialDeviceLinkApiFetch: async () => ({}),
    requireAppCapability: () => {},
  });
  await assert.rejects(transfer.uploadLocalFile(file), /OSS 上传失败/);
  assert.deepEqual(putUrls, ['https://default.example/obj', 'https://accel.example/obj']);
});
