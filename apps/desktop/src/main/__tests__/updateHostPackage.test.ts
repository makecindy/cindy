import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { brandExecutableName } from '@cindy/maker-shared/brand-identity';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { packageHasManagedHost } from '../updateHostPackage';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "Cindy's release $literal "));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const HOST_RELEASE = '{"version":"1.2.3","platform":"darwin","arch":"arm64"}\n';

async function buildPackage(files: Record<string, string>, executableName = 'Cindy'): Promise<string> {
  if (process.platform === 'linux') {
    const file = path.join(root, 'installer.deb');
    const pkg = path.join(root, 'payload');
    await mkdir(path.join(pkg, 'DEBIAN'), { recursive: true });
    await writeFile(path.join(pkg, 'DEBIAN/control'), [
      'Package: cindy', 'Version: 1.2.3', 'Architecture: all',
      'Maintainer: CI <ci@example.com>', 'Description: test', '',
    ].join('\n'));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(pkg, `usr/lib/${executableName.toLowerCase()}/resources`, name)), { recursive: true });
      await writeFile(path.join(pkg, `usr/lib/${executableName.toLowerCase()}/resources`, name), content);
    }
    await promisify(execFile)('dpkg-deb', ['--build', pkg, file]);
    return file;
  }
  const resources = process.platform === 'darwin' ? `${executableName}.app/Contents/Resources` : 'resources';
  const zip = new JSZip();
  zip.file(`${resources}/drizzle/meta/_journal.json`, '{"entries":[]}');
  for (const [name, content] of Object.entries(files)) zip.file(`${resources}/${name}`, content);
  const file = path.join(root, 'hotfix.zip');
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return file;
}

it('finds the Host release record in a development package named after its own build', async () => {
  const files = { 'cindy-host/release.json': HOST_RELEASE };
  const dev = await buildPackage(files, 'CindyDev');
  await expect(packageHasManagedHost(dev, process.platform, 'CindyDev')).resolves.toBe(true);
  if (process.platform !== 'win32') {
    await expect(packageHasManagedHost(dev, process.platform, 'Cindy')).resolves.toBe(false);
  }
});

it('finds the Host release record in a real package without unpacking it', async () => {
  const file = await buildPackage({ 'cindy-host/release.json': HOST_RELEASE, 'cindy-host/bin/host.mjs': '//' });
  await expect(packageHasManagedHost(file, process.platform, 'Cindy')).resolves.toBe(true);
});

it.each([
  ['a package without the Host folder', {}],
  ['an empty release record', { 'cindy-host/release.json': '' }],
  ['a release record that is not JSON', { 'cindy-host/release.json': 'not json' }],
  ['a release record that is not an object', { 'cindy-host/release.json': '[1]' }],
  ['a Host folder without the release record', { 'cindy-host/bin/host.mjs': '//' }],
  ['a release record in the wrong place', { 'other/cindy-host/release.json': HOST_RELEASE }],
])('reports no Host for %s', async (_name, files) => {
  const file = await buildPackage(files);
  await expect(packageHasManagedHost(file, process.platform, 'Cindy')).resolves.toBe(false);
});

it('reports no Host for a missing, cut-short or unsupported package instead of throwing', async () => {
  const file = await buildPackage({ 'cindy-host/release.json': HOST_RELEASE });
  const cut = path.join(root, 'cut-short' + path.extname(file));
  await writeFile(cut, (await readFile(file)).subarray(0, 40));
  await expect(packageHasManagedHost(cut, process.platform, 'Cindy')).resolves.toBe(false);
  await expect(packageHasManagedHost(path.join(root, 'missing.zip'), process.platform, 'Cindy')).resolves.toBe(false);
  await expect(packageHasManagedHost(file, 'freebsd', 'Cindy')).resolves.toBe(false);
});

it.each(['cn', 'global'] as const)('reads the Mac app folder that the %s release is packaged under', region => {
  expect(`${brandExecutableName(region)}.app`).toBe('Cindy.app');
});
