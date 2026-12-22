import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readBetaReleaseSchema } from '../betaReleaseMetadata';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "Cindy's release $literal "));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function buildRelease(metadata?: string) {
  if (process.platform === 'linux') {
    const file = path.join(root, 'installer.deb');
    const pkg = path.join(root, 'payload');
    const resources = path.join(pkg, 'usr/lib/cindy/resources');
    await mkdir(resources, { recursive: true });
    await mkdir(path.join(pkg, 'DEBIAN'));
    await writeFile(path.join(pkg, 'DEBIAN/control'), [
      'Package: cindy', 'Version: 1.2.3', 'Architecture: all',
      'Maintainer: CI <ci@example.com>', 'Description: test', '',
    ].join('\n'));
    if (metadata) await writeFile(path.join(resources, 'beta-recovery.json'), metadata);
    await promisify(execFile)('dpkg-deb', ['--build', pkg, file]);
    return file;
  }
  const file = path.join(root, 'hotfix.zip');
  const resources = process.platform === 'darwin' ? 'Cindy.app/Contents/Resources' : 'resources';
  const zip = new JSZip();
  zip.file(resources + '/drizzle/meta/_journal.json', '{"entries":[{"idx":999}]}');
  if (metadata) zip.file(resources + '/beta-recovery.json', metadata);
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return file;
}

it('reads the packaged recovery protocol without unpacking the application', async () => {
  const file = await buildRelease('{"protocol":1,"schema":174}\n');
  const before = await readdir(root);
  await expect(readBetaReleaseSchema(file, process.platform)).resolves.toBe(174);
  expect(await readdir(root)).toEqual(before);
});

it.each([
  undefined, 'bad json', '{"protocol":2,"schema":174}', '{"protocol":1,"schema":"174"}',
  '{"protocol":1,"schema":-1}', '{"protocol":1,"schema":0.1}', ' '.repeat(4096) + '{"protocol":1,"schema":1}',
])('rejects a legacy release or invalid metadata (%#)', async metadata => {
  const file = await buildRelease(metadata);
  await expect(readBetaReleaseSchema(file, process.platform)).rejects.toThrow('release_recovery_metadata');
});
