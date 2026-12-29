import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { Parser } from 'tar';
import { ViewPackageCache, type ViewPackageIdentity } from '@cindy/device-link';
import { MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, MCP_APP_VIEW_PACKAGE_MAX_BYTES } from '@cindy/maker-shared/mcp-apps';
import { decodeAssetPath, pluginAssetType } from './pluginAssets.js';

const unzip = promisify(gunzip);
const maxFileBytes = 4 * 1024 * 1024;
const maxFiles = 512;
const maxContentsBytes = 8 * 1024 * 1024;
const maxArchiveBytes = 10 * 1024 * 1024;
const invalid = () => new Error('MCP_APP_INVALID_VIEW_PACKAGE');

interface PackageContents {
  html: string;
  files: ReadonlyMap<string, Buffer>;
  size: number;
}

export async function unpackRemoteViewPackage(description: ViewPackageIdentity, compressed: Buffer): Promise<PackageContents> {
  if (compressed.length !== description.size || compressed.length > MCP_APP_VIEW_PACKAGE_MAX_BYTES ||
      createHash('sha256').update(compressed).digest('hex') !== description.sha256 ||
      compressed[0] !== 0x1f || compressed[1] !== 0x8b) throw invalid();
  const archive = await unzip(compressed, { maxOutputLength: maxArchiveBytes }).catch(() => { throw invalid(); });
  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({ strict: true, maxMetaEntrySize: 2048, onReadEntry(entry) {
      const name = entry.path;
      const canonical = name.normalize('NFKC').toUpperCase();
      const safeName = decodeAssetPath(name.split('/').map(encodeURIComponent).join('/'));
      if (entry.type !== 'File' || name !== safeName || names.has(canonical) || names.size >= maxFiles ||
          !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxFileBytes ||
          total + entry.size > maxContentsBytes ||
          (name === description.entry ? !/\.html?$/i.test(name) : !pluginAssetType(name))) {
        reject(invalid());
        entry.resume();
        return;
      }
      names.add(canonical);
      total += entry.size;
      const chunks: Buffer[] = [];
      entry.on('data', (chunk: Buffer) => chunks.push(chunk));
      entry.on('end', () => {
        const bytes = Buffer.concat(chunks);
        if (bytes.length !== entry.size) reject(invalid());
        else files.set(name, bytes);
      });
    } });
    parser.on('error', () => reject(invalid()));
    parser.on('ignoredEntry', () => reject(invalid()));
    parser.on('end', resolve);
    parser.end(archive);
  });
  const entry = files.get(description.entry);
  if (!entry) throw invalid();
  files.delete(description.entry);
  let html: string;
  try { html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(entry); }
  catch { throw invalid(); }
  return { html, files, size: total + Buffer.byteLength(html) };
}

export class RemoteViewPackageCache extends ViewPackageCache<PackageContents> {
  constructor() {
    super(MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, data => Buffer.from(data, 'base64'),
      (description, blocks) => unpackRemoteViewPackage(description, Buffer.concat(blocks)));
  }
}
