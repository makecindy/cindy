import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, open, writeFile, rm, symlink, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
vi.mock('../../cindy-media/ledger.js', () => ({ ghostCanRead: vi.fn(async () => false) }));
import { ghostCanRead } from '../../cindy-media/ledger.js';
import { createPluginFileAccess } from '../pluginFileAccess.js';
import { createPluginFileAccessCore } from '../pluginFileAccessCore.js';
import { MCP_APP_CONTENT_HASH_MAX_HEADER, MCP_APP_FILE_VERSION_HEADER } from '../pluginFiles.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-app-file-'));
  roots.push(root);
  const file = path.join(root, 'data.txt');
  await writeFile(file, '0123456789');
  let resolve = file;
  const access = createPluginFileAccess({
    libraryPath: async (instance, relativePath) =>
      instance === 'plugin' && relativePath === 'data.txt' ? resolve : null,
    libraryMime: () => 'text/plain',
  });
  return {
    access,
    root,
    file,
    replace: (value: string) => {
      resolve = value;
    },
  };
}
it('reads metadata and suffix Range from the verified file handle', async () => {
  const { access } = await fixture();
  expect(await access.describe('plugin', 'library:data.txt')).toEqual({
    size: 10,
    mimeType: 'text/plain',
  });
  const response = await access.read(
    'plugin',
    'library:data.txt',
    new Request('https://card/file', { headers: { Range: 'bytes=-3' } }),
  );
  expect(response.status).toBe(206);
  expect(await response.text()).toBe('789');
  expect(response.headers.get('Content-Range')).toBe('bytes 7-9/10');
});
it('does not read another plugin, an arbitrary URL or an unowned media hash', async () => {
  const { access } = await fixture();
  for (const [instance, uri] of [
    ['other', 'library:data.txt'],
    ['plugin', 'file:///data.txt'],
    ['plugin', `cindy-media://blobs/${'a'.repeat(64)}.png`],
  ]) {
    expect(await access.describe(instance, uri)).toBeNull();
    expect((await access.read(instance, uri, new Request('https://card/file'))).status).toBe(404);
  }
});
it('hands a stored SVG original to a card without scripts or network access', async () => {
  const { file } = await fixture();
  vi.mocked(ghostCanRead).mockResolvedValueOnce(true);
  const access = createPluginFileAccessCore({
    resolveSafe: () => ({ hash: 'b'.repeat(64) }),
    openBlobFile: async () => ({ file: await open(file, 'r'), totalSize: 10, mimeType: 'image/svg+xml' }),
  }, { libraryPath: async () => file, libraryMime: () => 'image/svg+xml' });
  const read = (uri: string) => access.read('plugin', uri, new Request('https://card/file'));
  const stored = await read(`cindy-media://blobs/${'b'.repeat(64)}.svg`);
  expect(await stored.text()).toBe('0123456789');
  expect(stored.headers.get('Content-Security-Policy')).toMatch(/^sandbox; default-src 'none';/);
  const own = await read('library:drawing.svg');
  expect(await own.text()).toBe('0123456789');
  expect(own.headers.has('Content-Security-Policy')).toBe(false);
});
it('rejects deleted files and symlink replacements instead of following them', async () => {
  const { access, root, file } = await fixture();
  await rm(file);
  expect(await access.describe('plugin', 'library:data.txt')).toBeNull();
  const other = path.join(root, 'other.txt');
  await writeFile(other, 'private');
  await symlink(other, file);
  expect(await access.describe('plugin', 'library:data.txt')).toBeNull();
});

it('validates content versions and conditional 304 for library, media, and handoff files without affecting plain reads', async () => {
  const { access, file } = await fixture();
  const initialHash = createHash('sha256').update('0123456789').digest('hex');

  const plain = await access.read('plugin', 'library:data.txt', new Request('https://card/file', {
    headers: { 'if-none-match': initialHash },
  }));
  expect(plain.status).toBe(200);
  expect(plain.headers.has(MCP_APP_FILE_VERSION_HEADER)).toBe(false);
  expect(await plain.text()).toBe('0123456789');

  const versioned = await access.read('plugin', 'library:data.txt', new Request('https://card/file', {
    headers: { Range: 'bytes=0-3', [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024' },
  }));
  expect(versioned.status).toBe(206);
  expect(versioned.headers.get(MCP_APP_FILE_VERSION_HEADER)).toBe(initialHash);
  expect(await versioned.text()).toBe('0123');

  const hit = await access.read('plugin', 'library:data.txt', new Request('https://card/file', {
    headers: { Range: 'bytes=0-3', [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': initialHash },
  }));
  expect(hit.status).toBe(304);
  expect(hit.headers.get('Content-Length')).toBe('10');
  expect(hit.headers.get(MCP_APP_FILE_VERSION_HEADER)).toBe(initialHash);
  expect(await hit.text()).toBe('');

  const overBudget = await access.read('plugin', 'library:data.txt', new Request('https://card/file', {
    headers: { Range: 'bytes=0-3', [MCP_APP_CONTENT_HASH_MAX_HEADER]: '5', 'if-none-match': initialHash },
  }));
  expect(overBudget.status).toBe(206);
  expect(overBudget.headers.has(MCP_APP_FILE_VERSION_HEADER)).toBe(false);
  expect(await overBudget.text()).toBe('0123');

  const originalStat = await stat(file);
  await writeFile(file, '9876543210');
  await utimes(file, originalStat.atime, originalStat.mtime);
  const updatedHash = createHash('sha256').update('9876543210').digest('hex');
  expect(updatedHash).not.toBe(initialHash);
  const invalidated = await access.read('plugin', 'library:data.txt', new Request('https://card/file', {
    headers: { Range: 'bytes=0-3', [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': initialHash },
  }));
  expect(invalidated.status).toBe(206);
  expect(invalidated.headers.get(MCP_APP_FILE_VERSION_HEADER)).toBe(updatedHash);
  expect(await invalidated.text()).toBe('9876');

  await rm(file);
  const deleted = await access.read('plugin', 'library:data.txt', new Request('https://card/file', {
    headers: { Range: 'bytes=0-3', [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': updatedHash },
  }));
  expect(deleted.status).toBe(404);
});

it('supports conditional 304 for authorized media and handoff files and fails closed on revocation', async () => {
  const { file } = await fixture();
  const mediaHash = 'c'.repeat(64);
  const handoffHash = 'd'.repeat(64);
  let handoffAvailable = true;
  const access = createPluginFileAccessCore(
    {
      resolveSafe: () => ({ hash: mediaHash }),
      openBlobFile: async () => ({ file: await open(file, 'r'), totalSize: 10, mimeType: 'image/png' }),
    },
    {
      libraryPath: async () => null,
      libraryMime: () => 'application/octet-stream',
      openHandoff: async () => (handoffAvailable
        ? { file: await open(file, 'r'), size: 10, mimeType: 'application/octet-stream', etag: handoffHash }
        : null),
    },
  );

  vi.mocked(ghostCanRead).mockResolvedValueOnce(true);
  const mediaHit = await access.read('plugin', `cindy-media://blobs/${mediaHash}.png`, new Request('https://card/file', {
    headers: { [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': mediaHash },
  }));
  expect(mediaHit.status).toBe(304);
  expect(mediaHit.headers.get(MCP_APP_FILE_VERSION_HEADER)).toBe(mediaHash);

  vi.mocked(ghostCanRead).mockResolvedValueOnce(false);
  const mediaDenied = await access.read('plugin', `cindy-media://blobs/${mediaHash}.png`, new Request('https://card/file', {
    headers: { [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': mediaHash },
  }));
  expect(mediaDenied.status).toBe(404);

  const handoffHit = await access.read('plugin', 'handoff:00000000-0000-4000-8000-000000000001', new Request('https://card/file', {
    headers: { [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': handoffHash },
  }));
  expect(handoffHit.status).toBe(304);
  expect(handoffHit.headers.get(MCP_APP_FILE_VERSION_HEADER)).toBe(handoffHash);

  handoffAvailable = false;
  const handoffGone = await access.read('plugin', 'handoff:00000000-0000-4000-8000-000000000001', new Request('https://card/file', {
    headers: { [MCP_APP_CONTENT_HASH_MAX_HEADER]: '1024', 'if-none-match': handoffHash },
  }));
  expect(handoffGone.status).toBe(404);
});
