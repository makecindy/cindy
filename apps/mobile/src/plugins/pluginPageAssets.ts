import {
  PLUGIN_PAGE_CHUNK_BYTES,
  canInlinePluginPage,
  matchesPluginPageAssetSize,
  type PluginPageAssetHints,
  type PluginPageAsset,
  type PluginPageDocument,
  type PluginPageSurface,
} from "@cindy/device-link";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { Inflate } from "pako";
import type { MobileAuthOwnerGeneration } from "@/auth/authOwnerGeneration";
import { base64ToUint8Array } from "@/utils/gzipBase64";
import { loadPluginPageAssets } from "./pluginClient";

type Snapshot = {
  revision: string;
  layout: string;
  assets: Record<string, PluginPageAsset>;
};
const caches = new WeakMap<MobileAuthOwnerGeneration, Map<string, Snapshot>>();

function encode(bytes: Uint8Array) {
  let value = "";
  for (let i = 0; i < bytes.length; i += 4096)
    value += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(value);
}

function unpack(value: string, doc: PluginPageDocument, size: number) {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(size / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
  const bytes = new Uint8Array(size);
  let offset = 0;
  let complete = false;
  const decoder = new Inflate({ windowBits: 31, chunkSize: 16384 });
  decoder.onData = chunk => {
    if (!(chunk instanceof Uint8Array) || chunk.length > bytes.length - offset)
      throw new Error("PLUGIN_ASSET_INVALID");
    bytes.set(chunk, offset);
    offset += chunk.length;
  };
  decoder.onEnd = status => { complete = status === 0; };
  if (!decoder.push(base64ToUint8Array(value), true) || decoder.err || !complete || offset !== size)
    return;
  offset = 0;
  return doc.files.map(file => {
    const start = offset;
    offset += file.size;
    return encode(bytes.subarray(start, offset));
  });
}

export function preparePageAssets(
  owner: MobileAuthOwnerGeneration,
  deviceId: string,
  pluginId: string,
  surface: PluginPageSurface,
) {
  const enabled = !!owner.accountKey && !owner.switching && surface !== "settings";
  const key = JSON.stringify([deviceId, pluginId, surface]);
  const cache = caches.get(owner) ?? new Map<string, Snapshot>();
  if (enabled) caches.set(owner, cache);
  const previous = enabled ? cache.get(key) : undefined;
  const hints: PluginPageAssetHints = enabled ? {
    assetBundleVersion: 1,
    multiChunkAssets: 1,
    ...(typeof btoa === "function" ? { gzipAssets: 1 } : {}),
    ...(previous ? { cachedAssetRevision: previous.revision } : {}),
  } : {};
  function remember(value: Snapshot) {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
    return value.assets;
  }
  return {
    hints,
    async load(
      doc: PluginPageDocument,
      bundle: PluginPageDocument["assetBundle"],
      read: (path: string, offset: number) => Promise<PluginPageAsset>,
      current: () => boolean,
    ) {
      function regular() {
        if (!current()) throw new Error("PLUGIN_PAGE_CLOSED");
        return loadPluginPageAssets(doc, read, current);
      }
      if (!current()) throw new Error("PLUGIN_PAGE_CLOSED");
      if (!enabled || !bundle || bundle.version !== 1 || doc.surface !== surface || doc.pluginId !== pluginId ||
          typeof bundle.revision !== "string" || !/^[0-9a-f]{64}$/.test(bundle.revision) ||
          typeof doc.pageId !== "string" || !canInlinePluginPage(doc.files, hints.multiChunkAssets === 1))
        return regular();
      const size = doc.files.reduce((total, file) => total + file.size, 0);
      const layout = JSON.stringify([doc.pluginId, doc.entry, doc.files.map(file => [file.path, file.mime, file.size])]);
      const { revision, gzipBase64 } = bundle;
      if (previous && bundle.data === undefined && gzipBase64 === undefined &&
          revision === previous.revision && layout === previous.layout)
        return remember(previous);
      let data = bundle.data;
      if (gzipBase64 !== undefined) {
        if (data !== undefined || !hints.gzipAssets) return regular();
        try {
          data = unpack(gzipBase64, doc, size);
        } catch {
          return regular();
        }
      }
      if (!Array.isArray(data) || data.length !== doc.files.length ||
          data.some((part, index) => !matchesPluginPageAssetSize(part, doc.files[index].size)) ||
          bytesToHex(sha256(utf8ToBytes(JSON.stringify([doc.entry, doc.files, data])))) !== revision)
        return regular();
      const entries = new Map(doc.files.map((file, i) => [file.path, { mime: file.mime, base64: data[i] }]));
      if (entries.size !== doc.files.length) throw new Error("PLUGIN_ASSET_INVALID");
      const assets = await loadPluginPageAssets(doc, async (path, offset) => {
        const { mime, base64 } = entries.get(path)!;
        const start = offset / 3 * 4;
        return { mime, base64: base64.slice(start, start + PLUGIN_PAGE_CHUNK_BYTES / 3 * 4) };
      }, current);
      if (!current()) throw new Error("PLUGIN_PAGE_CLOSED");
      return remember({ revision, layout, assets });
    },
  };
}
