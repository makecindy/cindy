import { describe, it, expect, vi } from "vitest";
import type { PluginPageDocument } from "@cindy/device-link";
import { preparePageAssets } from "../plugins/pluginAssetCache";

const owner = { accountId: "demo", accountKey: "realm:demo", generation: 1 };
const doc: PluginPageDocument = {
  pluginId: "demo", pageId: "first", entry: "panel.html", title: "Demo",
  surface: "panel", channels: [], files: [{ path: "panel.html", size: 3, mime: "text/html" }],
};
const revision = "1".repeat(64);
const first = { version: 1 as const, revision, data: ["YWJj"] };
const hit = { version: 1 as const, revision };
const current = () => true;
describe("mobile static page resources", () => {
  it("mounts one response, reuses bytes on a new lease and refreshes changed content", async () => {
    const who = { ...owner };
    const begin = () => preparePageAssets(who, "mac", "demo", "panel");
    const read = vi.fn(async () => ({ mime: "text/html", base64: "eHl6" }));
    const cold = begin();
    expect(cold.hints).toEqual({ assetBundleVersion: 1 });
    const assets = await cold.load(doc, first, read, current);
    const warm = begin();
    expect(warm.hints.cachedAssetRevision).toBe(revision);
    const again = await warm.load({ ...doc, pageId: "another" }, hit, read, current);
    expect(again).toBe(assets);
    expect(JSON.stringify(again)).not.toContain("first");
    const changed = await begin().load(doc, { ...first, revision: "2".repeat(64), data: ["ZGVm"] }, read, current);
    expect(changed[doc.entry].base64).toBe("ZGVm");
    expect(read).not.toHaveBeenCalled();
    const legacy = await begin().load(doc, undefined, read, current);
    expect(legacy[doc.entry].base64).toBe("eHl6");
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("isolates account generations, computers, plugins and surfaces and bounds retained pages", async () => {
    const who = { ...owner };
    const warm = preparePageAssets(who, "mac", "demo", "panel");
    await warm.load(doc, first, vi.fn(), current);
    for (const other of [
      preparePageAssets({ ...who, generation: 2 }, "mac", "demo", "panel"),
      preparePageAssets(who, "mac2", "demo", "panel"),
      preparePageAssets(who, "mac", "different", "panel"),
      preparePageAssets(who, "mac", "demo", "mainView"),
    ]) expect(other.hints.cachedAssetRevision).toBeUndefined();
    expect(preparePageAssets(who, "mac", "demo", "settings").hints).toEqual({});
    for (let i = 0; i < 8; i++) {
      const id = "new-" + i;
      await preparePageAssets(who, "mac", id, "panel").load({ ...doc, pluginId: id }, first, vi.fn(), current);
    }
    expect(preparePageAssets(who, "mac", "demo", "panel").hints.cachedAssetRevision).toBeUndefined();
  });
  it("rejects invalid data, stale layouts and changes of owner during loading", async () => {
    const who = { ...owner };
    const begin = () => preparePageAssets(who, "mac", "demo", "panel");
    const read = vi.fn(async () => ({ mime: "text/html", base64: "eHl6" }));
    await expect(begin().load(doc, { ...first, data: ["bad!"] }, read, current)).rejects.toThrow("PLUGIN_ASSET_INVALID");
    let live = true;
    const inflight = begin().load(doc, first, read, () => live);
    live = false;
    await expect(inflight).rejects.toThrow("PLUGIN_PAGE_CLOSED");
    expect(begin().hints.cachedAssetRevision).toBeUndefined();
    await begin().load(doc, first, read, current);
    await expect(begin().load(doc, hit, read, () => false)).rejects.toThrow("PLUGIN_PAGE_CLOSED");
    await begin().load({ ...doc, pluginId: "changed" }, hit, read, current);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
