import { createHash } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Header, Pax } from 'tar';
import { MCP_APP_VIEW_PACKAGE_MAX_BYTES } from '@cindy/maker-shared/mcp-apps';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { decodeAssetPath, pluginAssetSource, pluginAssetType } from './pluginAssets.js';

const gzipAsync = promisify(gzip);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 512;
const MAX_VISITED_ENTRIES = 4096;
const TAR_BLOCK_BYTES = 512;

export const viewPackagesEnabled = (): boolean => process.env.CINDY_ENABLE_VIEW_PACKAGES === '1';

const replyGuards = new WeakMap<object, () => boolean>();
export function guardViewPackageReply<T extends object>(reply: T, isCurrent: () => boolean): T {
  replyGuards.set(reply, isCurrent);
  return reply;
}
export function viewPackageReplyGuard(reply: unknown): (() => boolean) | undefined {
  return reply && typeof reply === 'object' ? replyGuards.get(reply) : undefined;
}

function tarFile(path: string, bytes: Buffer): Buffer[] {
  const header = Buffer.alloc(TAR_BLOCK_BYTES);
  const entry = new Header({ path, size: bytes.length, type: 'File', mode: 0o644, uid: 0, gid: 0, mtime: new Date(0) });
  const pax = entry.encode(header) ? [new Pax({ path }).encode()] : [];
  const padding = (TAR_BLOCK_BYTES - bytes.length % TAR_BLOCK_BYTES) % TAR_BLOCK_BYTES;
  return [...pax, header, bytes, Buffer.alloc(padding)];
}

export async function buildViewPackage(
  directory: string,
  page: { assetRoot: string; file: string },
  html: string,
  assertCurrent: () => void,
) {
  if (!page.file.startsWith(page.assetRoot + '/')) throw new Error('MCP_APP_ASSET_UNAVAILABLE');
  const source = pluginAssetSource(directory, page.assetRoot);
  const entry = page.file.slice(page.assetRoot.length + 1);
  const paths = new Set<string>();
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  let visited = 0;
  const tooLarge = () => new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
  async function collect(parent: string): Promise<void> {
    assertCurrent();
    const { file } = await source.resolve(parent, 'directory');
    for await (const item of await opendir(file)) {
      assertCurrent();
      if (++visited > MAX_VISITED_ENTRIES) throw tooLarge();
      const name = parent ? parent + '/' + item.name : item.name;
      if (!decodeAssetPath(name.split('/').map(encodeURIComponent).join('/'))) continue;
      const isDirectory = item.isDirectory();
      if (!isDirectory && (!item.isFile() || (name !== entry && !pluginAssetType(name)))) continue;
      const key = name.normalize('NFKC').toUpperCase();
      if (paths.has(key)) throw new Error('MCP_APP_ASSET_UNAVAILABLE');
      paths.add(key);
      if (isDirectory) {
        await collect(name);
        continue;
      }
      if (files.size >= MAX_FILES) throw tooLarge();
      const { file: asset, anchor } = await source.resolve(name, 'file');
      const bytes = await readBoundedFileNoFollow(asset, Math.min(MAX_FILE_BYTES, MAX_UNPACKED_BYTES - totalBytes),
        { containWithin: anchor, rejectHardLinks: true, nonBlocking: true });
      assertCurrent();
      if (!bytes) throw tooLarge();
      totalBytes += bytes.length;
      files.set(name, bytes);
    }
  }
  await collect('');
  const entryBytes = files.get(entry);
  if (!entryBytes || !entryBytes.equals(Buffer.from(html, 'utf8')))
    throw new Error('MCP_APP_ASSET_UNAVAILABLE');
  const segments = [...files.keys()].sort().flatMap(name => tarFile(name, files.get(name)!));
  const bytes = await gzipAsync(Buffer.concat([...segments, Buffer.alloc(2 * TAR_BLOCK_BYTES)]));
  assertCurrent();
  if (bytes.length > MCP_APP_VIEW_PACKAGE_MAX_BYTES) throw tooLarge();
  return { entry, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
