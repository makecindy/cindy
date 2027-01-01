import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLIENT_BUILD_REGIONS, resolveClientBuildRegion } from './client-endpoint-build-env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const LOG_UPLOAD_TARGET_ENV = 'XDT_LOG_UPLOAD_TARGET';

const OPTIONAL_REGIONS = new Set(['dev']);

export function logUploadConfigPath(repoRoot = REPO_ROOT) {
  return path.join(repoRoot, 'config', 'log-upload.json');
}

export function slsEndpointHost(slsRegion) {
  return `${slsRegion}.log.aliyuncs.com`;
}

const SLS_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SLS_REGION_RE = /^[a-z0-9][a-z0-9-]*$/;

function requireString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`日志上报配置缺少非空字符串字段 ${label}`);
  }
  return value.trim();
}

function normalizeRegionTarget(raw, region) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`日志上报配置的 ${region} 必须是 JSON object 或 null`);
  }
  const project = requireString(raw.project, `${region}.project`);
  const logstore = requireString(raw.logstore, `${region}.logstore`);
  const slsRegion = requireString(raw.slsRegion, `${region}.slsRegion`);

  if (!SLS_NAME_RE.test(project)) {
    throw new Error(`日志上报配置 ${region}.project 不是合法 SLS project 名: ${project}`);
  }
  if (!SLS_NAME_RE.test(logstore)) {
    throw new Error(`日志上报配置 ${region}.logstore 不是合法 SLS logstore 名: ${logstore}`);
  }
  if (slsRegion.includes('.')) {
    throw new Error(
      `日志上报配置 ${region}.slsRegion 只写区域代号(如 cn-shanghai),不要写完整域名: ${slsRegion}`,
    );
  }
  if (!SLS_REGION_RE.test(slsRegion)) {
    throw new Error(`日志上报配置 ${region}.slsRegion 不是合法区域代号: ${slsRegion}`);
  }
  return { region, project, logstore, endpointHost: slsEndpointHost(slsRegion) };
}

export function loadLogUploadTargets({ repoRoot = REPO_ROOT, configPath, allowMissing = false } = {}) {
  const file = configPath ?? logUploadConfigPath(repoRoot);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      if (allowMissing) return null;
      throw new Error(
        `缺少日志上报配置: ${file}\n` +
          '真值不进仓,唯一事实源在 cindy-build-scripts 仓根;打包机由 sync-desktop-release-kit.sh ' +
          '拷回。本地验证可从 config/log-upload.json.example 复制一份并填入测试 logstore。',
      );
    }
    if (error instanceof SyntaxError) {
      throw new Error(`日志上报配置不是合法 JSON: ${file}`);
    }
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`日志上报配置必须是 JSON object: ${file}`);
  }
  if (!Number.isInteger(parsed.schemaVersion) || parsed.schemaVersion < 1) {
    throw new Error(`日志上报配置 schemaVersion 非法: ${file}`);
  }

  const targets = {};
  for (const region of CLIENT_BUILD_REGIONS) {
    const target = normalizeRegionTarget(parsed[region], region);
    if (target === null && !OPTIONAL_REGIONS.has(region)) {
      throw new Error(
        `日志上报配置缺少必填区域 ${region}: ${file}\n` +
          '发行区域的上报目标缺失属发版事故(功能会静默关闭、发版后才发现观测真空),' +
          '因此这里硬失败。注意**缺 key 和显式写 null 都不接受**,两者都会走到这里——' +
          '想临时关掉某个发行区域的上报,只能把它加进本模块的 OPTIONAL_REGIONS 并在 PR 里' +
          '说明理由,不存在「在配置里写个 null 就静默关掉」这条路。',
      );
    }
    targets[region] = target;
  }

  assertRegionsIsolated(targets, file);
  return targets;
}

function assertRegionsIsolated(targets, file) {
  const seen = new Map();
  for (const [region, target] of Object.entries(targets)) {
    if (!target) continue;
    for (const [field, value] of [
      ['project', target.project],
      ['logstore', target.logstore],
    ]) {
      const key = `${field}:${value}`;
      const owner = seen.get(key);
      if (owner && owner !== region) {
        throw new Error(
          `日志上报配置的 ${owner} 与 ${region} 共用同一个 ${field}(${value}): ${file}\n` +
            '跨区域必须完全隔离 —— 共用会让后台分不清记录来源,并把境外用户日志写进境内。',
        );
      }
      seen.set(key, region);
    }
  }
}

export function desktopLogUploadBuildEnv({ authRegion, repoRoot, configPath, allowMissing = false } = {}) {
  const region = resolveClientBuildRegion(
    authRegion || process.env.CINDY_AUTH_REGION?.trim(),
  );
  const targets = loadLogUploadTargets({ repoRoot, configPath, allowMissing });
  const target = targets?.[region] ?? null;
  return {
    [LOG_UPLOAD_TARGET_ENV]: target ? JSON.stringify(target) : '',
  };
}

export const __testing = { OPTIONAL_REGIONS, normalizeRegionTarget, assertRegionsIsolated };

export function mobileLogUploadConfigRequired(env = process.env) {
  return env.CINDY_REQUIRE_LOG_UPLOAD_CONFIG === '1'
    || /^(?:production|testflight)(?:-global)?(?:-(?:watch|carplay|voice-keyboard))?$|^store-(?:cn|global)-base$/.test(env.EAS_BUILD_PROFILE ?? '');
}

export function mobileLogUploadBuildEnv(options = {}) {
  const env = desktopLogUploadBuildEnv(options);
  return { EXPO_PUBLIC_CINDY_LOG_UPLOAD_TARGET: env[LOG_UPLOAD_TARGET_ENV] };
}
