import {
  PLUGIN_PAGE_INLINE_BYTES,
  PLUGIN_PAGE_INLINE_FILES,
  type PluginPageAsset,
  type PluginPageDocument,
  type PluginPageSurface,
} from "@cindy/device-link";
import type { MobileAuthOwnerGeneration } from "@/auth/authOwnerGeneration";
import { loadPluginPageAssets } from "./pluginClient";

type Entry = {
  revision: string;
  layout: string;
  assets: Record<string, PluginPageAsset>;
};
const byOwner = new WeakMap<MobileAuthOwnerGeneration, Map<string, Entry>>();
const MAX_PAGES = 8;

export function preparePageAssets(
  owner: MobileAuthOwnerGeneration,
  deviceId: string,
  pluginId: string,
  surface: PluginPageSurface,
) {
  const key = JSON.stringify([deviceId, pluginId, surface]);
  const enabled = !!owner.accountKey && !owner.switching && surface !== "settings";
  const cache = byOwner.get(owner) ?? new Map<string, Entry>();
  if (enabled) byOwner.set(owner, cache);
  const previous = enabled ? cache.get(key) : undefined;
  function remember(entry: Entry) {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_PAGES) cache.delete(cache.keys().next().value!);
  }
  const hints: { assetBundleVersion?: 1; cachedAssetRevision?: string } = enabled ? {
    assetBundleVersion: 1,
    ...(previous ? { cachedAssetRevision: previous.revision } : {}),
  } : {};
  return {
    hints,
    async load(
      doc: PluginPageDocument,
      bundle: PluginPageDocument["assetBundle"],
      read: (path: string, offset: number) => Promise<PluginPageAsset>,
      current: () => boolean,
    ) {
      if (!current()) throw new Error("PLUGIN_PAGE_CLOSED");
      if (!enabled || !bundle || bundle.version !== 1 || typeof bundle.revision !== "string" ||
          !/^[0-9a-f]{64}$/.test(bundle.revision) || doc.surface !== surface ||
          typeof doc.pageId !== "string" || !Array.isArray(doc.files) ||
          doc.files.length > PLUGIN_PAGE_INLINE_FILES ||
          doc.files.some(f => !Number.isSafeInteger(f.size) || f.size < 0 || f.size > 48 * 1024) ||
          doc.files.reduce((sum, f) => sum + f.size, 0) > PLUGIN_PAGE_INLINE_BYTES)
        return loadPluginPageAssets(doc, read, current);
      const layout = JSON.stringify([doc.pluginId, doc.entry, doc.files.map(f => [f.path, f.mime, f.size])]);
      if (previous && bundle.data === undefined && previous.revision === bundle.revision && previous.layout === layout) {
        remember(previous);
        return previous.assets;
      }
      const data = bundle.data;
      if (!Array.isArray(data) || data.length !== doc.files.length)
        return loadPluginPageAssets(doc, read, current);
      const entries = new Map(doc.files.map((f, i) => [f.path, { mime: f.mime, base64: data[i] }]));
      if (entries.size !== doc.files.length) throw new Error("PLUGIN_ASSET_INVALID");
      const assets = await loadPluginPageAssets(doc, async path => entries.get(path)!, current);
      if (!current()) throw new Error("PLUGIN_PAGE_CLOSED");
      remember({ revision: bundle.revision, layout, assets });
      return assets;
    },
  };
}
