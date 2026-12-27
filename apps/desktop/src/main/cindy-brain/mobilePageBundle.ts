import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  PLUGIN_PAGE_CHUNK_BYTES,
  canInlinePluginPage,
  matchesPluginPageAssetSize,
  type PluginPageAsset,
  type PluginPageAssetBundle,
  type PluginPageFile,
} from '@cindy/device-link';

const compress = promisify(gzip);

export function readMobilePageBundle(
  entry: string,
  files: PluginPageFile[],
  input: Record<string, unknown>,
  read: (file: PluginPageFile, offset: number) => Promise<PluginPageAsset>,
  revalidate: () => void,
): Promise<PluginPageAssetBundle> | undefined {
  if (input.assetBundleVersion !== 1 || !canInlinePluginPage(files, input.multiChunkAssets === 1)) return;
  return collect();

  async function collect() {
    const data = files.map(() => '');
    const chunks = files.flatMap((file, index) =>
      Array.from({ length: Math.max(1, Math.ceil(file.size / PLUGIN_PAGE_CHUNK_BYTES)) },
        (_, chunk) => ({ file, index, offset: chunk * PLUGIN_PAGE_CHUNK_BYTES })));
    for (let start = 0; start < chunks.length; start += 4) {
      if (start) revalidate();
      const batch = chunks.slice(start, start + 4);
      const results = await Promise.all(batch.map(({ file, offset }) => read(file, offset)));
      for (const [i, { file, offset, index }] of batch.entries()) {
        const chunk = results[i];
        const size = Math.min(file.size - offset, PLUGIN_PAGE_CHUNK_BYTES);
        if (file.mime !== chunk.mime || !matchesPluginPageAssetSize(chunk.base64, size))
          throw new Error('PLUGIN_ASSET_INVALID');
        data[index] += chunk.base64;
      }
    }
    return encode(entry, files, input, data);
  }
}

async function encode(
  entry: string,
  files: PluginPageFile[],
  input: Record<string, unknown>,
  data: string[],
): Promise<PluginPageAssetBundle> {
  const revision = createHash('sha256').update(JSON.stringify([entry, files, data])).digest('hex');
  const header = { version: 1 as const, revision };
  if (input.cachedAssetRevision === revision) return header;
  if (input.gzipAssets === 1) {
    const bytes = Buffer.concat(data.map(value => Buffer.from(value, 'base64')));
    if (bytes.length >= 4096) {
      const packed = await compress(bytes, { level: 4 }).catch(() => undefined);
      if (packed && packed.length < bytes.length * 0.85)
        return { ...header, gzipBase64: packed.toString('base64') };
    }
  }
  return { ...header, data };
}
