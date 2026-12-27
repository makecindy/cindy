import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { PluginPageDocument } from "@cindy/device-link";
import { preparePageAssets } from "../plugins/pluginPageAssets";

function fixture(body = "hello".repeat(1600)) {
  const raw = [Buffer.from(body), Buffer.from([0, 255, 100, 42, 7]), Buffer.alloc(0)];
  const data = raw.map(bytes => bytes.toString("base64"));
  const doc: PluginPageDocument = {
    pluginId: "practice", title: "Practice", pageId: "a", surface: "panel", channels: [], entry: "index.html",
    files: raw.map((file, index) => ({
      path: ["index.html", "assets/icon.png", "empty.txt"][index],
      mime: ["text/html", "image/png", "text/plain"][index],
      size: file.length,
    })),
  };
  const digest = (value: string[]) =>
    createHash("sha256").update(JSON.stringify([doc.entry, doc.files, value])).digest("hex");
  const header = { version: 1 as const, revision: digest(data) };
  const gzipBase64 = gzipSync(Buffer.concat(raw)).toString("base64");
  const read = vi.fn(async (path: string) => {
    const index = doc.files.findIndex(file => file.path === path);
    return { mime: doc.files[index].mime, base64: data[index] };
  });
  const owner = { accountId: "test", accountKey: "one", generation: 1 };
  const setup = () => preparePageAssets(owner, "device", doc.pluginId, "panel");
  return { raw, data, doc, digest, header, gzipBase64, read, owner, setup };
}

describe("small mobile plugin page bundles", () => {
  it.each(["raw", "gzip"])("reassembles a multi-chunk %s page and an empty file on cold and warm opens", async encoding => {
    const { data, doc, header, gzipBase64, read, setup } = fixture("一二三".repeat(9200));
    const first = setup();
    const assets = await first.load(doc, {
      ...header, ...(encoding === "gzip" ? { gzipBase64 } : { data }),
    }, read, () => true);
    expect(assets["index.html"].base64).toBe(data[0]);
    expect(assets["assets/icon.png"].base64).toBe(data[1]);
    expect(assets["empty.txt"].base64).toBe("");
    expect(await setup().load({ ...doc, pageId: "next" }, header, read, () => true)).toBe(assets);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not use data with the wrong decoded size or alphabet even if the revision matches", async () => {
    const { doc, data, digest, read, setup } = fixture("abc");
    for (const text of ["YQ==", "YWI=", "____", "===="]) {
      read.mockClear();
      const invalid = [text, ...data.slice(1)];
      const assets = await setup().load(doc, { version: 1, data: invalid, revision: digest(invalid) }, read, () => true);
      expect(assets["index.html"].base64).toBe(data[0]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(setup().hints.cachedAssetRevision).toBeUndefined();
    }
  });

  it("uses regular reads when gzip negotiation is unavailable on the phone", async () => {
    const { doc, data, header, gzipBase64, read, setup } = fixture();
    vi.stubGlobal("btoa", undefined);
    try {
      const session = setup();
      expect(session.hints.gzipAssets).toBeUndefined();
      expect((await session.load(doc, { ...header, gzipBase64 }, read, () => true))["index.html"].base64).toBe(data[0]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(setup().hints.cachedAssetRevision).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["raw", "gzip"])("opens and resumes verified %s assets without fetching any chunks", async encoding => {
    const { data, doc, header, gzipBase64, read, setup } = fixture("测试内容".repeat(1800));
    const first = setup();
    expect(first.hints).toEqual({ assetBundleVersion: 1, multiChunkAssets: 1, gzipAssets: 1 });
    const assets = await first.load(doc, { ...header, ...(encoding === "gzip" ? { gzipBase64 } : { data }) }, read, () => true);
    expect(Object.keys(assets).sort()).toEqual(doc.files.map(file => file.path).sort());
    doc.files.forEach((file, index) => expect(assets[file.path]).toEqual({ mime: file.mime, base64: data[index] }));
    const reopen = setup();
    expect(reopen.hints.cachedAssetRevision).toBe(header.revision);
    expect(await reopen.load({ ...doc, pageId: "b" }, header, read, () => true)).toBe(assets);
    expect(read).not.toHaveBeenCalled();
    expect(JSON.stringify(assets)).not.toMatch(/pageId|accountKey|revision|channels/);
  });

  it("keeps account generations, device, plugin, surface and settings separate", async () => {
    const { doc, header, data, setup, owner, read } = fixture();
    await setup().load(doc, { ...header, data }, read, () => true);
    for (const candidate of [
      preparePageAssets({ ...owner, generation: 2 }, "device", "practice", "panel"),
      preparePageAssets(owner, "second", "practice", "panel"),
      preparePageAssets(owner, "device", "other", "panel"),
      preparePageAssets(owner, "device", "practice", "mainView"),
    ]) {
      expect(candidate.hints.cachedAssetRevision).toBeUndefined();
      await candidate.load(doc, header, read, () => true);
    }
    expect(read).toHaveBeenCalledTimes(8);
    expect(preparePageAssets(owner, "device", "practice", "settings").hints).toEqual({});
    expect(preparePageAssets({ ...owner, switching: true }, "device", "practice", "panel").hints).toEqual({});
    expect(preparePageAssets({ ...owner, accountKey: "" }, "device", "practice", "panel").hints).toEqual({});
  });

  it("falls back to the original reads for a missing or stale hint, corrupt bytes and excess expansion", async () => {
    const { doc, header, data, gzipBase64, raw, setup, read } = fixture();
    const packed = (bytes: Buffer) => gzipSync(bytes).toString("base64");
    for (const bundle of [
      undefined, header,
      { ...header, gzipBase64: "wrong!" },
      { ...header, gzipBase64: gzipBase64.slice(0, -8) },
      { ...header, gzipBase64: packed(Buffer.alloc(1024 * 1024)) },
      { ...header, gzipBase64: packed(raw[0]) },
      { ...header, gzipBase64: packed(Buffer.alloc(Buffer.concat(raw).length, 19)) },
      { ...header, gzipBase64, data },
      { ...header, data: data.slice(1) },
      { ...header, data: [data[0], "ABCDEF==", ""] },
    ]) {
      read.mockClear();
      const assets = await setup().load(doc, bundle, read, () => true);
      expect(assets["index.html"].base64).toBe(data[0]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(setup().hints.cachedAssetRevision).toBeUndefined();
    }
  });

  it("requires a fresh lease, identical layout and revision even on a cache hit", async () => {
    const { doc, header, data, setup, read } = fixture();
    const first = setup();
    await first.load(doc, { ...header, data }, read, () => true);
    await expect(setup().load(doc, header, read, () => false)).rejects.toThrow("PLUGIN_PAGE_CLOSED");
    expect(read).not.toHaveBeenCalled();
    await setup().load({ ...doc, entry: "assets/icon.png" }, header, read, () => true);
    await setup().load(doc, { ...header, revision: "0".repeat(64) }, read, () => true);
    expect(read).toHaveBeenCalledTimes(4);
    const changed = fixture("world".repeat(1600));
    const updated = await setup().load(doc, { ...changed.header, data: changed.data }, read, () => true);
    expect(updated["index.html"].base64).toBe(changed.data[0]);
    expect(setup().hints.cachedAssetRevision).toBe(changed.header.revision);
  });

  it("keeps the original path checks and discards a page closed while assets are being checked", async () => {
    const { doc, digest, header, data, setup, read } = fixture();
    let active = true;
    const pending = setup().load(doc, { ...header, data }, read, () => active);
    active = false;
    await expect(pending).rejects.toThrow("PLUGIN_PAGE_CLOSED");
    expect(setup().hints.cachedAssetRevision).toBeUndefined();
    for (const path of ["index.html", "../image.png", "pictures\\test.png"]) {
      doc.files[1].path = path;
      await expect(setup().load(doc, { ...header, revision: digest(data), data }, read, () => true))
        .rejects.toThrow("PLUGIN_ASSET_INVALID");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("retains at most eight small bundles per account and refreshes recency on reuse", async () => {
    const { owner, doc, header, data, read } = fixture();
    const device = (n: number) => preparePageAssets(owner, "dev-" + n, doc.pluginId, "panel");
    for (let n = 0; n < 8; n++) await device(n).load(doc, { ...header, data }, read, () => true);
    await device(0).load(doc, header, read, () => true);
    await device(8).load(doc, { ...header, data }, read, () => true);
    expect(device(0).hints.cachedAssetRevision).toBe(header.revision);
    expect(device(1).hints.cachedAssetRevision).toBeUndefined();
    expect(device(8).hints.cachedAssetRevision).toBe(header.revision);
    expect(read).not.toHaveBeenCalled();
  });
});
