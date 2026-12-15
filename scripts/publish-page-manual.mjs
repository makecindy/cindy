#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  OSS_ENV_NAMES_BY_REGION,
  RELEASE_REGIONS,
  createOSSClient,
  resolveOssConfig,
} from './shared/oss.mjs';
import {
  PLUGIN_PAGE_MANUAL_SKILL_PATH,
  assertPluginPageManualVersion,
  pluginPageManualCdnPath,
} from '../apps/desktop/src/shared/pluginPageManual.mjs';

const USAGE = 'Usage: node scripts/publish-page-manual.mjs --build-info=<build-info.json> [--dry-run | --check-cdn]';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MANUAL_REPO_PATH = `apps/desktop/resources/system-skills/${PLUGIN_PAGE_MANUAL_SKILL_PATH}`;
const CONTENT_TYPE = 'text/markdown; charset=utf-8';
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const ENDPOINT_FILE_BY_REGION = {
  global: 'endpoint.global.json',
  cn: 'endpoint.json',
  dev: 'endpoint.dev.json',
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const joinUrl = (base, relative) => `${base.replace(/\/+$/, '')}/${relative}`;

export function parsePublishPageManualArgs(argv) {
  let buildInfoPath;
  let dryRun = false;
  let checkCdn = false;
  for (const arg of argv) {
    if (arg.startsWith('--build-info=')) buildInfoPath = arg.slice('--build-info='.length);
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--check-cdn') checkCdn = true;
    else throw new Error(`未知参数: ${arg}\n${USAGE}`);
  }
  if (!buildInfoPath) throw new Error(`必须指定 --build-info=<本次打包产出的 build-info.json>\n${USAGE}`);
  if (dryRun && checkCdn) throw new Error(`--dry-run 与 --check-cdn 不能同时使用\n${USAGE}`);
  return { buildInfoPath, mode: dryRun ? 'dry-run' : checkCdn ? 'check-cdn' : 'publish' };
}

export function readBuildInfo(buildInfoPath) {
  const buildInfo = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  if (buildInfo.versionless === true || buildInfo.version === null) {
    throw new Error(`${buildInfoPath} 是版本无关包（version 为 null），不发布页面手册`);
  }
  assertPluginPageManualVersion(buildInfo.version);
  if (!RELEASE_REGIONS.includes(buildInfo.region)) {
    throw new Error(`${buildInfoPath} 的 region 必须是 cn、global 或 dev，收到: ${String(buildInfo.region)}`);
  }
  if (typeof buildInfo.commitSha !== 'string' || !buildInfo.commitSha) {
    throw new Error(`${buildInfoPath} 缺少 commitSha`);
  }
  const packaged = buildInfo.mcpAppsManual;
  if (packaged === undefined) {
    throw new Error(`${buildInfoPath} 缺少 mcpAppsManual 字段（旧版打包脚本产出），请用当前 package-desktop.mjs 重新打包`);
  }
  if (packaged !== null && (
    typeof packaged !== 'object' || !/^[0-9a-f]{64}$/.test(packaged.sha256 ?? '') ||
    !Number.isSafeInteger(packaged.size) || packaged.size < 0
  )) {
    throw new Error(`${buildInfoPath} 的 mcpAppsManual 不合法`);
  }
  return { version: buildInfo.version, region: buildInfo.region, commitSha: buildInfo.commitSha, packagedManual: packaged };
}

function defaultDeps() {
  return {
    repoRoot: REPO_ROOT,
    env: process.env,
    log: (line) => console.log(line),
    git: {
      head: (root) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      isPathClean: (root, relative) =>
        execFileSync('git', ['status', '--porcelain', '--', relative], { cwd: root, encoding: 'utf8' }).trim() === '',
    },
    resolveOssConfig,
    createClient: createOSSClient,
    fetch: (...args) => globalThis.fetch(...args),
  };
}

function readCdnBase(deps, region, { required }) {
  const envName = OSS_ENV_NAMES_BY_REGION[region].cdnBase;
  const fromEnv = deps.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const file = path.join(deps.repoRoot, 'config', ENDPOINT_FILE_BY_REGION[region]);
    const cdnBaseUrl = JSON.parse(fs.readFileSync(file, 'utf8')).cdnBaseUrl;
    if (typeof cdnBaseUrl === 'string' && cdnBaseUrl.trim()) return cdnBaseUrl.trim();
  } catch {
  }
  if (!required) return `<${envName}>`;
  throw new Error(`找不到 ${region} 区 CDN 地址：请设置 ${envName}`);
}

async function remoteSha256(client, key) {
  let res;
  try {
    res = await client.head(key);
  } catch (err) {
    const status = err?.status ?? err?.res?.status;
    if (status === 404 || err?.code === 'NoSuchKey') return null;
    throw err;
  }
  const recorded = res?.meta?.sha256 ?? res?.res?.headers?.['x-oss-meta-sha256'];
  if (recorded) return recorded;
  const { content } = await client.get(key);
  return sha256(content);
}

async function putImmutable(client, manual, log) {
  let existing = await remoteSha256(client, manual.key);
  if (existing === null) {
    try {
      await client.put(manual.key, manual.body, {
        headers: {
          'Content-Type': CONTENT_TYPE,
          'Cache-Control': IMMUTABLE_CACHE_CONTROL,
          'x-oss-forbid-overwrite': 'true',
        },
        meta: { sha256: manual.sha256 },
      });
      log(`已上传 ${manual.key}`);
      return;
    } catch (err) {
      const status = err?.status ?? err?.res?.status;
      if (status !== 409 && err?.code !== 'FileAlreadyExists') throw err;
      existing = await remoteSha256(client, manual.key);
    }
  }
  if (existing === null) throw new Error(`${manual.key} 写入冲突后远端对象又消失了，请重试`);
  if (existing !== manual.sha256) {
    throw new Error(`${manual.key} 远端内容的 sha256 为 ${existing}，与 key 不符；请人工检查该对象，脚本不覆盖`);
  }
  log(`远端已有相同内容，跳过上传 ${manual.key}`);
}

async function verifyCdn(fetchImpl, manual, log) {
  const response = await fetchImpl(`${manual.url}?t=${Date.now()}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`CDN 读取失败 ${manual.url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.equals(manual.body)) throw new Error(`CDN 内容与仓库手册不一致: ${manual.url}`);
  log(`已核对 ${manual.url}`);
}

export async function runPublishPageManual(argv, deps = defaultDeps()) {
  const { buildInfoPath, mode } = parsePublishPageManualArgs(argv);
  const { version: appVersion, region, commitSha, packagedManual } = readBuildInfo(buildInfoPath);
  const head = deps.git.head(deps.repoRoot);
  if (head !== commitSha) {
    throw new Error(`当前检出（${head}）不是这个包的发版提交（${commitSha}），请在这个包的发版提交上执行`);
  }
  if (!deps.git.isPathClean(deps.repoRoot, MANUAL_REPO_PATH)) {
    throw new Error(`${MANUAL_REPO_PATH} 有未提交改动，不是发版提交里的内容`);
  }
  const manualFile = path.join(deps.repoRoot, MANUAL_REPO_PATH);
  if (!fs.existsSync(manualFile)) {
    if (packagedManual) throw new Error(`这个包内置了手册，但当前检出里没有 ${MANUAL_REPO_PATH}`);
    deps.log(`跳过：这个包的发版提交里没有 PAGE-GENERATION.md（${MANUAL_REPO_PATH}）`);
    return { status: 'skipped' };
  }
  const body = fs.readFileSync(manualFile);
  const digest = sha256(body);
  if (!packagedManual || packagedManual.sha256 !== digest || packagedManual.size !== body.length) {
    throw new Error(
      `仓库里的手册（sha256 ${digest}）与这个包内置的手册（${packagedManual ? `sha256 ${packagedManual.sha256}` : '无'}）不一致，不发布`,
    );
  }
  const relative = pluginPageManualCdnPath(appVersion, digest);

  let prefix;
  let cdnBase;
  if (mode === 'publish') {
    ({ prefix, cdnBase } = deps.resolveOssConfig(region));
  } else {
    prefix = deps.env[OSS_ENV_NAMES_BY_REGION[region].prefix]?.trim() || `<${OSS_ENV_NAMES_BY_REGION[region].prefix}>`;
    cdnBase = readCdnBase(deps, region, { required: mode === 'check-cdn' });
  }
  const manual = { body, sha256: digest, key: joinUrl(prefix, relative), url: joinUrl(cdnBase, relative) };

  deps.log(`页面手册 ${region} ${appVersion} sha256=${digest} size=${body.length}`);
  if (mode === 'dry-run') {
    deps.log(`[dry-run] ${manual.key} -> ${manual.url}`);
    return { status: 'dry-run', manual };
  }
  if (mode === 'publish') await putImmutable(deps.createClient(region), manual, deps.log);
  await verifyCdn(deps.fetch, manual, deps.log);
  return { status: mode === 'publish' ? 'published' : 'verified', manual };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublishPageManual(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
