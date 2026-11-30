import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.equal(uploads[0].absPath, file);
});

test('Host refuses media schemes and paths it does not serve', async t => {
  const { root, uploads, media } = fixture(t);
  await assert.rejects(media.fetchLocalMediaToOss({ url: 'xdt-video://sess/v.mp4' }), /xdt-video/);
  await assert.rejects(
    media.fetchLocalMediaToOss({ url: `xdt-file://local/?path=${encodeURIComponent('/etc/passwd')}` }),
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
