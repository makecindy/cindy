import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { assertMobileViewPackage, mobileViewPackages, unpackMobileViewPackage } from '../session/mobileViewPackage';

function tarEntry(name: string, bytes: Uint8Array, kind = '0'): Buffer[] {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(bytes.length.toString(8).padStart(11, '0'), 124);
  header.write('        ', 148);
  header.write(kind, 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return [header, Buffer.from(bytes), Buffer.alloc((512 - bytes.length % 512) % 512)];
}

const entry = 'pages/index.html';
const asset = 'data/测'.padEnd(58, '字') + '/说明.json';
const paxField = ' path=' + asset + '\n';
let paxSize = Buffer.byteLength(paxField);
while (Buffer.byteLength(String(paxSize) + paxField) !== paxSize) {
  paxSize = Buffer.byteLength(String(paxSize) + paxField);
}

function viewPackage() {
  const bytes = gzipSync(Buffer.concat([
    ...tarEntry(entry, Buffer.from('<h1>Fixture</h1>')),
    ...tarEntry('PaxHeader/path', Buffer.from(String(paxSize) + paxField), 'x'),
    ...tarEntry('placeholder.json', Buffer.from('{"ok":true}')),
    ...tarEntry('wasm/math.wasm', new Uint8Array([0, 97, 115, 109])),
    Buffer.alloc(1024),
  ]));
  return {
    bytes,
    descriptor: {
      format: 'tar+gzip' as const, entry, size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), installSha256: 'a'.repeat(64),
      ticket: 'fb9e9344-d40b-4540-844d-81c09c1d68c7',
    },
  };
}

it('retains nested paths, PAX Unicode names and the exact WebAssembly asset bytes', async () => {
  const { bytes, descriptor } = viewPackage();
  expect(() => assertMobileViewPackage(descriptor)).not.toThrow();
  const result = await unpackMobileViewPackage(descriptor, [bytes]);
  expect(result.entry).toBe(entry);
  expect(result.html).toBe('<h1>Fixture</h1>');
  expect([...result.files.keys()]).toEqual([asset, 'wasm/math.wasm']);
  expect(result.files.get('wasm/math.wasm')).toEqual(new Uint8Array([0, 97, 115, 109]));
  await expect(unpackMobileViewPackage({ ...descriptor, sha256: '0'.repeat(64) }, [bytes]))
    .rejects.toThrow('MCP_APP_INVALID_VIEW_PACKAGE');
});

it('coalesces concurrent reads, caches content by owner and separates updated versions', async () => {
  const { bytes, descriptor } = viewPackage();
  const owner = {};
  const signal = () => new AbortController().signal;
  const read = vi.fn(async (offset: number) => ({ offset, data: bytes.toString('base64') }));
  const secondViewDescriptor: typeof descriptor = { ...descriptor, ticket: 'another-view' };
  const [a, b] = await Promise.all([
    mobileViewPackages.get(owner, 'host', descriptor, signal(), read),
    mobileViewPackages.get(owner, 'host', secondViewDescriptor, signal(), read),
  ]);
  expect(a).toBe(b);
  expect(await mobileViewPackages.get(owner, 'host', descriptor, signal(), read)).toBe(a);
  expect(read).toHaveBeenCalledOnce();
  await mobileViewPackages.get({}, 'host', descriptor, signal(), read);
  await mobileViewPackages.get(owner, 'host', { ...descriptor, installSha256: 'b'.repeat(64) }, signal(), read);
  expect(read).toHaveBeenCalledTimes(3);
});
