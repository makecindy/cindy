#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  createOSSClient,
  resolveOssConfig,
  uploadToOSS,
} from "./shared/oss.mjs";

const args = process.argv.slice(2);
const region =
  args.find((arg) => arg.startsWith("--region="))?.slice(9) ?? "global";
const directory = args.find((arg) => arg.startsWith("--directory="))?.slice(12);
const verifyOnly = args.includes("--verify-only");
const checkCdn = args.includes("--check-cdn");
if (!["global", "cn", "dev"].includes(region)) {
  throw new Error(
    "Usage: node scripts/publish-wallpaper-videos.mjs [--directory=<originals>] --region=global|cn|dev [--verify-only | --check-cdn]",
  );
}
const source =
  directory ??
  fileURLToPath(
    new URL("../apps/desktop/src/renderer/assets/wallpapers/", import.meta.url),
  );
const manifest = JSON.parse(
  await fs.readFile(
    new URL(
      "../apps/desktop/src/shared/wallpaper-video-manifest.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const assets = [];
const seenHashes = new Set();
for (const [id, entry] of Object.entries(manifest)) {
  if (!["bundled", "cdn"].includes(entry.delivery))
    throw new Error("Unknown wallpaper delivery: " + id);
  const items = [
    [entry.sha256 ? entry : null, ".mp4", "video/mp4", id, null],
    [entry.image, ".webp", "image/webp", id, null],
    ...(entry.parallax?.layers ?? []).map((layer, index) => [
      layer,
      ".webp",
      "image/webp",
      `${id}-parallax-L${index + 1}`,
      path.join("parallax", id, `L${index + 1}.webp`),
    ]),
  ];
  for (const [asset, ext, mime, label, parallaxRel] of items) {
    if (!asset) continue;
    const hashKey = asset.sha256 + ext;
    if (seenHashes.has(hashKey)) continue;
    seenHashes.add(hashKey);
    if (checkCdn) {
      if (entry.delivery === "cdn") assets.push({ id: label, ...asset, ext, mime });
      continue;
    }
    let file;
    const candidates = parallaxRel
      ? [
          path.resolve(source, parallaxRel),
          path.resolve(source, "wallpapers", asset.sha256 + ext),
          path.resolve(source, asset.sha256 + ext),
        ]
      : [
          path.resolve(source, id + ext),
          ...(directory ? [path.resolve(source, asset.sha256 + ext)] : []),
          ...(directory && ext === ".mp4" ? [path.resolve(source, id + "-hd.mp4")] : []),
        ];
    for (const candidate of candidates) {
      if (
        await fs.stat(candidate).then(
          (s) => s.isFile(),
          () => false,
        )
      ) {
        file = candidate;
        break;
      }
    }
    if (!file) {
      if (parallaxRel && !directory) continue;
      throw new Error("Missing wallpaper source: " + label + ext);
    }
    const bytes = await fs.readFile(file);
    if (
      bytes.length !== asset.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== asset.sha256
    )
      throw new Error("Asset differs from reviewed manifest: " + label + ext);
    if (entry.delivery === "cdn")
      assets.push({ id: label, file, ...asset, ext, mime });
    console.log(label + ext + ": " + asset.bytes + " bytes");
  }
}
console.log(
  "CDN upload total: " +
    assets.reduce((sum, asset) => sum + asset.bytes, 0) +
    " bytes",
);
if (checkCdn || !verifyOnly) {
  let config;
  if (checkCdn) {
    const cdnEnvName = {
      global: "XDT_GLOBAL_CDN_BASE_URL",
      cn: "XDT_CDN_BASE_URL",
      dev: "XDT_DEVCH_CDN_BASE_URL",
    }[region];
    let cdnBase = process.env[cdnEnvName]?.trim();
    if (!cdnBase) {
      const endpointFile = {
        global: "endpoint.global.json",
        cn: "endpoint.json",
        dev: "endpoint.dev.json",
      }[region];
      const endpoint = JSON.parse(
        await fs.readFile(
          new URL("../config/" + endpointFile, import.meta.url),
          "utf8",
        ),
      );
      cdnBase = endpoint.cdnBaseUrl;
    }
    config = { cdnBase };
  } else {
    config = resolveOssConfig(region);
  }
  const client = checkCdn ? null : createOSSClient(region);
  for (const asset of assets) {
    const relative = "wallpapers/" + asset.sha256 + asset.ext;
    if (client)
      await uploadToOSS(
        client,
        config.prefix.replace(/\/+$/, "") + "/" + relative,
        asset.file,
        {
          headers: {
            "Content-Type": asset.mime,
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        },
      );
    const response = await fetch(
      config.cdnBase.replace(/\/+$/, "") + "/" + relative,
      {
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!response.ok)
      throw new Error(
        `CDN resource is not readable (${region}, ${asset.id}${asset.ext}): ${response.status}`,
      );
    const bytes = Buffer.from(await response.arrayBuffer());
    if (
      bytes.length !== asset.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== asset.sha256
    )
      throw new Error("CDN resource integrity mismatch");
    if (response.headers.get("content-type")?.split(";")[0] !== asset.mime)
      throw new Error("CDN content type mismatch");
    console.log("Verified " + region + ": " + relative);
  }
}
