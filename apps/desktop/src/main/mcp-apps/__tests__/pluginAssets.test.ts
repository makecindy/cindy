import { mkdtemp, mkdir, writeFile, realpath, rm, link, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createPluginAssets } from '../pluginAssets.js';
import { buildViewPackage } from '../viewPackage.js';
import { unpackRemoteViewPackage } from '../remoteViewPackage.js';

const fixtures: string[] = [];
const html = '<!doctype html><body>Fixture';
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function installedAssets(packageName = 'Plugin', root = 'Web') {
  const parent = await mkdtemp(path.join(await realpath(tmpdir()), 'cindy-plugin-assets-'));
  fixtures.push(parent);
  const directory = path.join(parent, 'Plugin');
  await mkdir(path.join(directory, 'Web'), { recursive: true });
  await writeFile(path.join(directory, 'Web', 'data.json'), '{"value":42}');
  await writeFile(path.join(directory, 'Web', 'page.html'), html);
  const referencedDirectory = path.join(parent, packageName);
  const assets = createPluginAssets(referencedDirectory, root, root + '/page.html', 0, async () => {});
  const read = (relative = 'data.json') => assets.read(relative,
    new Request('cindy-mcp-app://test-view/__cindy/assets/' + relative));
  return { parent, directory, referencedDirectory, read };
}

it('reads installed assets through the real bounded file reader', async () => {
  const { read } = await installedAssets();
  const response = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ value: 42 });
});

it.runIf(process.platform === 'win32').each([
  ['plugin', 'Web'], ['Plugin', 'web'], ['plugin', 'web'],
])('reads real Windows assets with package %s and declared root %s', async (packageName, root) => {
  const { referencedDirectory, read } = await installedAssets(packageName, root);
  const response = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ value: 42 });
  const bundle = await buildViewPackage(referencedDirectory, { assetRoot: root, file: root + '/page.html' }, html, () => {});
  const unpacked = await unpackRemoteViewPackage({ ...bundle, size: bundle.bytes.length, installSha256: 'a'.repeat(64) }, bundle.bytes);
  expect(unpacked.html).toBe(html);
  expect(unpacked.files.get('data.json')?.toString()).toBe('{"value":42}');
});

it('rejects hard-linked assets with the real bounded file reader', async () => {
  const { parent, directory, read } = await installedAssets();
  await writeFile(path.join(parent, 'outside.json'), '{"outside":true}');
  await link(path.join(parent, 'outside.json'), path.join(directory, 'Web', 'linked.json'));
  expect((await read('linked.json')).status).toBe(404);
  expect((await read()).status).toBe(200);
});

it('rejects a root redirected outside the captured boundary', async () => {
  const { parent, directory, read } = await installedAssets();
  expect((await read()).status).toBe(200);
  const outside = path.join(parent, 'Outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'data.json'), '{"outside":true}');
  await rename(path.join(directory, 'Web'), path.join(directory, 'Original'));
  await symlink(outside, path.join(directory, 'Web'), 'junction');
  expect((await read()).status).toBe(404);
});
