#!/usr/bin/env node
// =============================================================================
// publish-voice-models.mjs — 把语音模型文件按内容哈希上传到区域 CDN
//
// 客户端按 sha256 从 {cdnBaseUrl}/voice-models/<sha256>.<扩展名> 下载语音模型（声纹过滤见
// packages/voice-input-core/src/speakerModels.ts，离线识别见
// apps/desktop/src/shared/voiceLocalAsr.ts），并在使用前校验 sha256。这里把本地模型文件
// 上传到同一路径：key 由内容决定，同一 key 只会有一种内容，传错文件也不会影响客户端
// （客户端只取自己钉住的哈希）。每个区域各执行一次：
//
//   node --env-file=<发布配置> scripts/publish-voice-models.mjs --region=cn <文件>...
//   node scripts/publish-voice-models.mjs --region=cn --dry-run <文件>...     只打印，不连 OSS
//   node scripts/publish-voice-models.mjs --region=cn --check-cdn <文件>...   只读核对线上文件
//
// 远端已有相同内容时跳过；写入时由 OSS 拒绝覆盖。凭证只在真正上传时由
// scripts/shared/oss.mjs 从环境变量读取，本脚本不加载 .env。
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  OSS_ENV_NAMES_BY_REGION,
  RELEASE_REGIONS,
  createOSSClient,
  resolveOssConfig,
  uploadToOSS,
} from './shared/oss.mjs';

const USAGE = 'Usage: node scripts/publish-voice-models.mjs --region=<cn|global|dev> [--dry-run | --check-cdn] <file>...';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const CONTENT_TYPES = { onnx: 'application/octet-stream', txt: 'text/plain; charset=utf-8' };
const ENDPOINT_FILE_BY_REGION = { global: 'endpoint.global.json', cn: 'endpoint.json', dev: 'endpoint.dev.json' };

export function parseArgs(argv) {
  let region;
  let mode = 'publish';
  const files = [];
  for (const arg of argv) {
    if (arg.startsWith('--region=')) region = arg.slice('--region='.length);
    else if (arg === '--dry-run' || arg === '--check-cdn') {
      if (mode !== 'publish') throw new Error(`--dry-run 与 --check-cdn 不能同时使用\n${USAGE}`);
      mode = arg.slice(2);
    } else if (arg.startsWith('--')) throw new Error(`未知参数: ${arg}\n${USAGE}`);
    else files.push(arg);
  }
  if (!RELEASE_REGIONS.includes(region)) throw new Error(`必须指定 --region=cn、global 或 dev\n${USAGE}`);
  if (files.length === 0) throw new Error(`至少指定一个模型文件\n${USAGE}`);
  return { region, mode, files };
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function describeFile(file) {
  const extension = path.extname(file).slice(1).toLowerCase();
  if (!(extension in CONTENT_TYPES)) throw new Error(`${file}: 只接受 .onnx 或 .txt 文件`);
  const size = fs.statSync(file).size;
  const digest = await sha256File(file);
  return { file, extension, size, sha256: digest, relative: `voice-models/${digest}.${extension}` };
}

function readCdnBase(region, { required }) {
  const envName = OSS_ENV_NAMES_BY_REGION[region].cdnBase;
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  try {
    const file = path.join(REPO_ROOT, 'config', ENDPOINT_FILE_BY_REGION[region]);
    const value = JSON.parse(fs.readFileSync(file, 'utf8')).cdnBaseUrl;
    if (typeof value === 'string' && value.trim()) return value.trim().replace(/\/+$/, '');
  } catch {
    // Missing endpoint manifest: handled below.
  }
  if (!required) return `<${envName}>`;
  throw new Error(`找不到 ${region} 区 CDN 地址：请设置 ${envName}`);
}

async function remoteSha256(client, key) {
  try {
    const res = await client.head(key);
    return res?.meta?.sha256 ?? res?.res?.headers?.['x-oss-meta-sha256'] ?? 'unknown';
  } catch (err) {
    const status = err?.status ?? err?.res?.status;
    if (status === 404 || err?.code === 'NoSuchKey') return null;
    throw err;
  }
}

async function publishOne(client, item, key) {
  const existing = await remoteSha256(client, key);
  if (existing === item.sha256) {
    console.log(`远端已有相同内容，跳过 ${key}`);
    return;
  }
  if (existing !== null) {
    // 没有 sha256 meta 的旧对象交给 --check-cdn 下载核对，脚本不覆盖。
    throw new Error(`${key} 已存在但无法确认内容（meta sha256=${existing}）；请用 --check-cdn 核对，脚本不覆盖`);
  }
  await uploadToOSS(client, key, item.file, {
    headers: {
      'Content-Type': CONTENT_TYPES[item.extension],
      'Cache-Control': IMMUTABLE_CACHE_CONTROL,
      'x-oss-forbid-overwrite': 'true',
    },
    meta: { sha256: item.sha256 },
  });
  console.log(`已上传 ${key}（${item.size} 字节）`);
}

async function verifyCdn(item, url) {
  const response = await fetch(`${url}?t=${Date.now()}`, { redirect: 'follow', signal: AbortSignal.timeout(600_000) });
  if (!response.ok || !response.body) throw new Error(`CDN 读取失败 ${url}: HTTP ${response.status}`);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    hash.update(chunk);
  }
  const digest = hash.digest('hex');
  if (digest !== item.sha256 || size !== item.size) {
    throw new Error(`CDN 内容不符 ${url}: sha256=${digest} size=${size}`);
  }
  console.log(`已核对 ${url}`);
}

export async function runPublishVoiceModels(argv) {
  const { region, mode, files } = parseArgs(argv);
  const items = [];
  for (const file of files) items.push(await describeFile(file));
  const prefix = mode === 'publish'
    ? resolveOssConfig(region).prefix
    : process.env[OSS_ENV_NAMES_BY_REGION[region].prefix]?.trim() || `<${OSS_ENV_NAMES_BY_REGION[region].prefix}>`;
  const cdnBase = mode === 'publish' ? resolveOssConfig(region).cdnBase : readCdnBase(region, { required: mode === 'check-cdn' });
  const client = mode === 'publish' ? createOSSClient(region) : null;
  for (const item of items) {
    const key = `${prefix.replace(/\/+$/, '')}/${item.relative}`;
    const url = `${cdnBase}/${item.relative}`;
    console.log(`${path.basename(item.file)} sha256=${item.sha256} size=${item.size}`);
    if (mode === 'dry-run') {
      console.log(`[dry-run] ${key} -> ${url}`);
      continue;
    }
    if (client) await publishOne(client, item, key);
    await verifyCdn(item, url);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublishVoiceModels(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
