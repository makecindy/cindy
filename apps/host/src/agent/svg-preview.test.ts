import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { createHostSvgPreviewRenderer } from './svg-preview.js';

test('Host renders an SVG preview in its own process and survives a broken document', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-svg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string) => {
    fs.writeFileSync(path.join(dir, name), content);
    return path.join(dir, name);
  };
  const render = createHostSvgPreviewRenderer();
  const icon = await render(file('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>'));
  assert.ok(icon);
  const { format, width, height } = await getSharp()(icon).metadata();
  assert.deepEqual({ format, width, height }, { format: 'png', width: 1024, height: 1024 });
  assert.equal(await render(file('broken.svg', '<svg xmlns="http://www.w3.org/2000/svg"><path')), null);
  assert.equal(await createHostSvgPreviewRenderer(path.join(dir, 'missing.cjs'))(file('any.svg', '<svg/>')), null);
});
