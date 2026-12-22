import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { URL } from 'node:url';

import { ImageResizer } from '../../../../packages/maker-core/src/agents/shared/image-resizer.ts';
import { toClaudeSdkContent } from '@cindy/maker-core/agents/claude-code';

const sharp = createRequire(new URL('../../../../packages/maker-core/package.json', import.meta.url))('sharp');

test('Node ESM validates a PNG and sends a native Claude image block instead of a path', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-host-image-esm-'));
  const resizer = new ImageResizer({ cacheDir: path.join(root, 'cache') });
  t.after(async () => {
    await resizer.process('');
    await rm(root, { recursive: true, force: true });
  });
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#456789' } })
    .png({ compressionLevel: 0 }).toBuffer();
  const imagePath = path.join(root, 'image.png');
  await writeFile(imagePath, png);

  assert.equal(await resizer.validateBuffer(png), true);
  const content = await toClaudeSdkContent([{ type: 'image', path: imagePath }], resizer);
  assert.ok(Array.isArray(content), 'valid PNG must not fall back to an @path string');
  assert.deepEqual(content, [{
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
  }]);
});
