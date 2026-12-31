import fs from 'node:fs';
import crypto from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';

export const RELEASE_REGIONS = Object.freeze(['cn', 'global', 'dev']);

export function resolveReleaseRegion(region) {
  const normalized = region?.trim() || 'cn';
  if (!RELEASE_REGIONS.includes(normalized)) {
    throw new Error(`Invalid release region: ${normalized}; expected cn, global or dev`);
  }
  return normalized;
}

export const OSS_ENV_NAMES_BY_REGION = Object.freeze({
  cn: {
    cdnBase: 'XDT_CDN_BASE_URL',
    bucket: 'XDT_OSS_BUCKET',
    prefix: 'XDT_OSS_PREFIX',
    region: 'XDT_OSS_REGION',
  },
  global: {
    cdnBase: 'XDT_GLOBAL_CDN_BASE_URL',
    bucket: 'XDT_GLOBAL_OSS_BUCKET',
    prefix: 'XDT_GLOBAL_OSS_PREFIX',
    region: 'XDT_GLOBAL_OSS_REGION',
  },
  dev: {
    cdnBase: 'XDT_DEVCH_CDN_BASE_URL',
    bucket: 'XDT_DEVCH_OSS_BUCKET',
    prefix: 'XDT_DEVCH_OSS_PREFIX',
    region: 'XDT_DEVCH_OSS_REGION',
  },
});

export function resolveOssConfig(releaseRegion = 'cn') {
  const names = OSS_ENV_NAMES_BY_REGION[resolveReleaseRegion(releaseRegion)];
  const required = (envName) => {
    const value = process.env[envName]?.trim();
    if (!value) throw new Error(`缺少 OSS 发布配置: 请设置 ${envName}`);
    return value;
  };
  return {
    cdnBase: required(names.cdnBase).replace(/\/+$/, ''),
    bucket: required(names.bucket),
    prefix: required(names.prefix),
    region: required(names.region),
  };
}

export let CDN_BASE;
export let OSS_BUCKET;
export let OSS_PREFIX;
export let OSS_REGION;

let ACTIVE_RELEASE_REGION = 'cn';

export function refreshOssConfig(releaseRegion = 'cn') {
  const region = resolveReleaseRegion(releaseRegion);
  const config = resolveOssConfig(region);
  ACTIVE_RELEASE_REGION = region;
  CDN_BASE = config.cdnBase;
  OSS_BUCKET = config.bucket;
  OSS_PREFIX = config.prefix;
  OSS_REGION = config.region;
  return config;
}

const OSS_ENV_KEYS = [
  'XDT_CDN_BASE_URL',
  'XDT_OSS_BUCKET',
  'XDT_OSS_PREFIX',
  'XDT_OSS_REGION',
];
if (OSS_ENV_KEYS.every((key) => process.env[key]?.trim())) {
  refreshOssConfig();
}

export function sha256(filePath) {
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    for (let read; (read = fs.readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export async function gzipFile(srcPath, destPath) {
  const src = fs.createReadStream(srcPath);
  const dest = fs.createWriteStream(destPath);
  const gzip = createGzip();
  await pipeline(src, gzip, dest);
}

export function resolveOssCredentials(releaseRegion = 'cn') {
  const region = resolveReleaseRegion(releaseRegion);
  const regionKeyId = { global: 'XDT_GLOBAL_OSS_ACCESS_KEY_ID', dev: 'XDT_DEVCH_OSS_ACCESS_KEY_ID' }[region];
  const regionKeySecret = { global: 'XDT_GLOBAL_OSS_ACCESS_KEY_SECRET', dev: 'XDT_DEVCH_OSS_ACCESS_KEY_SECRET' }[region];
  const accessKeyId =
    (regionKeyId && process.env[regionKeyId]?.trim()) ||
    process.env.FP_DEV_OSS_ACCESS_KEY_ID;
  const accessKeySecret =
    (regionKeySecret && process.env[regionKeySecret]?.trim()) ||
    process.env.FP_DEV_OSS_ACCESS_KEY_SECRET;
  if (!accessKeyId || !accessKeySecret) {
    console.error('ERROR: FP_DEV_OSS_ACCESS_KEY_ID and FP_DEV_OSS_ACCESS_KEY_SECRET must be set');
    if (region === 'global') {
      console.error('       (global 渠道也可改设 XDT_GLOBAL_OSS_ACCESS_KEY_ID / XDT_GLOBAL_OSS_ACCESS_KEY_SECRET)');
    }
    process.exit(1);
  }
  return { accessKeyId, accessKeySecret };
}

export function createOSSClient(releaseRegion = ACTIVE_RELEASE_REGION) {
  const { accessKeyId, accessKeySecret } = resolveOssCredentials(releaseRegion);
  const { region, bucket } = resolveOssConfig(releaseRegion);
  const require = createRequire(import.meta.url);
  const OSS = require('ali-oss');
  return new OSS({
    region,
    accessKeyId,
    accessKeySecret,
    bucket,
    timeout: 600_000,
  });
}

const MULTIPART_THRESHOLD = 10 * 1024 * 1024;

export async function uploadToOSS(client, ossKey, localPath, options = {}) {
  const MAX_RETRIES = 3;
  const size = fs.statSync(localPath).size;
  if (size > MULTIPART_THRESHOLD) {
    let lastPercent = 0;
    let checkpoint;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        await client.multipartUpload(ossKey, localPath, {
          parallel: 4,
          partSize: 5 * 1024 * 1024,
          headers: options.headers,
          meta: options.meta,
          checkpoint,
          progress(p, _checkpoint) {
            checkpoint = _checkpoint;
            const pct = Math.floor(p * 100);
            if (pct >= lastPercent + 10) {
              lastPercent = pct;
              console.log(`      ${pct}%`);
            }
          },
        });
        break;
      } catch (err) {
        if (attempt === MAX_RETRIES) throw err;
        const delay = attempt * 3;
        console.warn(`      Upload failed (attempt ${attempt}/${MAX_RETRIES}): ${err.message}`);
        console.warn(`      Retrying in ${delay}s (resuming from checkpoint)...`);
        await new Promise((r) => setTimeout(r, delay * 1000));
      }
    }
  } else {
    await client.put(ossKey, localPath, options);
  }
}

export async function deleteFromOSS(client, ossKey) {
  await client.delete(ossKey);
}
