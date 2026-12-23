import { DeviceLinkError } from './protocol.js';
import { assertViewPackageActive, readViewPackageBlocks, viewPackageAbortReason } from './viewPackageTransfer.js';

const maxCacheBytes = 32 * 1024 * 1024;
const invalid = () => new Error('MCP_APP_INVALID_VIEW_PACKAGE');
const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export interface ViewPackageIdentity {
  entry: string;
  size: number;
  sha256: string;
  installSha256: string;
}

function isCanonicalBlock(data: string, size: number): boolean {
  if (data.length !== Math.ceil(size / 3) * 4) return false;
  const padding = (3 - size % 3) % 3;
  const end = data.length - padding;
  if (/[^A-Za-z0-9+/]/.test(data.slice(0, end)) || data.slice(end) !== '='.repeat(padding)) return false;
  return !padding || (base64Alphabet.indexOf(data[end - 1]!) & ((1 << (padding * 2)) - 1)) === 0;
}

type BlockReader = (offset: number, timeoutMs: number, signal: AbortSignal) => Promise<unknown>;
interface Transfer<Contents> {
  abort: AbortController;
  readers: Map<AbortSignal, BlockReader>;
  result: Promise<Contents>;
}
interface OwnerCache<Contents> {
  contents: Map<string, Contents>;
  transfers: Map<string, Transfer<Contents>>;
}

export class ViewPackageCache<Contents extends { size: number }> {
  private readonly owners = new WeakMap<object, OwnerCache<Contents>>();

  constructor(
    private readonly blockSize: number,
    private readonly decode: (data: string) => Uint8Array,
    private readonly unpack: (description: ViewPackageIdentity, blocks: Uint8Array[]) => Promise<Contents>,
  ) {}

  async get(owner: object, device: string, description: ViewPackageIdentity, signal: AbortSignal, read: BlockReader): Promise<Contents> {
    assertViewPackageActive(signal);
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
          size: description.size, blockSize: this.blockSize, signal: abort.signal,
          read: async (offset, timeoutMs, flightSignal) => {
            const selected = readers.entries().next().value;
            if (!selected) throw invalid();
            const [viewer, request] = selected;
            let raw: unknown;
            const block = new AbortController();
            const cancel = () => block.abort();
            flightSignal.addEventListener('abort', cancel, { once: true });
            viewer.addEventListener('abort', cancel, { once: true });
            try {
              assertViewPackageActive(flightSignal);
              assertViewPackageActive(viewer);
              raw = await request(offset, timeoutMs, block.signal);
            } catch (error) {
              if (viewer.aborted && readers.size) throw new DeviceLinkError('BACKPRESSURE', 'view package reader changed');
              throw error;
            } finally {
              flightSignal.removeEventListener('abort', cancel);
              viewer.removeEventListener('abort', cancel);
            }
            const expected = Math.min(this.blockSize, description.size - offset);
            const value = raw as { offset?: unknown; data?: unknown } | null;
            if (value?.offset !== offset || typeof value.data !== 'string' ||
                !isCanonicalBlock(value.data, expected)) throw invalid();
            const bytes = this.decode(value.data);
            if (bytes.length !== expected) throw invalid();
            return bytes;
          },
        });
        const content = await this.unpack(description, blocks);
        assertViewPackageActive(abort.signal);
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
        reject(viewPackageAbortReason(signal));
      };
      signal.addEventListener('abort', cancelled, { once: true });
      void active.result.then(resolve, reject).finally(detach);
    });
  }
}
