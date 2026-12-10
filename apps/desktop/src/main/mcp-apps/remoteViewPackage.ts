import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { Parser } from 'tar';
import { DeviceLinkError, readViewPackageBlocks } from '@cindy/device-link';
import { MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, MCP_APP_VIEW_PACKAGE_MAX_BYTES, type McpAppViewPackage } from '@cindy/maker-shared/mcp-apps';
import { decodeAssetPath, pluginAssetType } from './pluginAssets.js';

const unzip = promisify(gunzip);
const maxFileBytes = 4 * 1024 * 1024;
const maxFiles = 512;
const maxContentsBytes = 8 * 1024 * 1024;
const maxArchiveBytes = 10 * 1024 * 1024;
const maxCacheBytes = 32 * 1024 * 1024;
const invalid = () => new Error('MCP_APP_INVALID_VIEW_PACKAGE');

interface PackageContents {
  html: string;
  files: ReadonlyMap<string, Buffer>;
  size: number;
}

export async function unpackRemoteViewPackage(description: McpAppViewPackage, compressed: Buffer): Promise<PackageContents> {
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

type BlockReader = (offset: number, timeoutMs: number, signal: AbortSignal) => Promise<unknown>;
interface Transfer {
  abort: AbortController;
  readers: Map<AbortSignal, BlockReader>;
  result: Promise<PackageContents>;
}
interface OwnerCache {
  contents: Map<string, PackageContents>;
  transfers: Map<string, Transfer>;
}

export class RemoteViewPackageCache {
  private readonly owners = new WeakMap<object, OwnerCache>();

  async get(owner: object, device: string, description: McpAppViewPackage, signal: AbortSignal, read: BlockReader): Promise<PackageContents> {
    signal.throwIfAborted();
    const key = JSON.stringify([device, description.installSha256, description.entry, description.sha256, description.size]);
    const cache = this.owners.get(owner) ?? { contents: new Map(), transfers: new Map() };
    this.owners.set(owner, cache);
    const cached = cache.contents.get(key);
    if (cached) {
      cache.contents.delete(key);
      cache.contents.set(key, cached);
      return cached;
    }
    let transfer = cache.transfers.get(key);
    if (!transfer) {
      if (cache.transfers.size >= 16) throw new DeviceLinkError('BACKPRESSURE', 'too many view package downloads');
      const abort = new AbortController();
      const readers = new Map<AbortSignal, BlockReader>();
      const result = Promise.resolve().then(async () => {
        const blocks = await readViewPackageBlocks({
          size: description.size, blockSize: MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, signal: abort.signal,
          read: async (offset, timeoutMs, flightSignal) => {
            const selected = readers.entries().next().value;
            if (!selected) throw invalid();
            const [viewer, request] = selected;
            let raw: unknown;
            try { raw = await request(offset, timeoutMs, AbortSignal.any([flightSignal, viewer])); }
            catch (error) {
              if (viewer.aborted && readers.size) throw new DeviceLinkError('BACKPRESSURE', 'view package reader changed');
              throw error;
            }
            const expected = Math.min(MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, description.size - offset);
            const value = raw as { offset?: unknown; data?: unknown } | null;
            if (value?.offset !== offset || typeof value.data !== 'string' ||
                value.data.length !== Math.ceil(expected / 3) * 4) throw invalid();
            const bytes = Buffer.from(value.data, 'base64');
            if (bytes.length !== expected || bytes.toString('base64') !== value.data) throw invalid();
            return bytes;
          },
        });
        const content = await unpackRemoteViewPackage(description, Buffer.concat(blocks));
        abort.signal.throwIfAborted();
        cache.contents.set(key, content);
        let bytes = [...cache.contents.values()].reduce((sum, value) => sum + value.size, 0);
        for (const [oldKey, old] of cache.contents) {
          if (cache.contents.size <= 16 && bytes <= maxCacheBytes) break;
          cache.contents.delete(oldKey);
          bytes -= old.size;
        }
        return content;
      }).finally(() => {
        if (cache.transfers.get(key)?.abort === abort) cache.transfers.delete(key);
      });
      transfer = { abort, readers, result };
      cache.transfers.set(key, transfer);
    }
    const active = transfer;
    active.readers.set(signal, read);
    return new Promise((resolve, reject) => {
      const detach = () => {
        signal.removeEventListener('abort', cancelled);
        active.readers.delete(signal);
      };
      const cancelled = () => {
        detach();
        if (!active.readers.size) {
          active.abort.abort(signal.reason);
          if (cache.transfers.get(key) === active) cache.transfers.delete(key);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancelled, { once: true });
      void active.result.then(resolve, reject).finally(detach);
    });
  }
}
