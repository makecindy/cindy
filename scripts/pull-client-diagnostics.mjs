#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadLogUploadTargets } from './shared/log-upload-build-env.mjs';

export const DIAG_EVENT_TOPIC = 'cindy-diag-event';
export const CLIENT_LOG_TOPIC = 'cindy-client-log';
export const KNOWN_TOPICS = [DIAG_EVENT_TOPIC, CLIENT_LOG_TOPIC];
export const REPORT_SCHEMA_VERSION = 1;
export const MAX_WINDOW_DAYS = 31;
export const MAX_REPEAT_COUNT = 10_000;
export const SLS_PAGE_SIZE = 100;
export const DEFAULT_MAX_PAGES = 200;
export const MAX_MAX_PAGES = 2_000;
export const COMPLETE_DAY_GRACE_MS = 15 * 60 * 1000;
export const MAX_SAMPLE_STACK = 600;
export const MAX_SAMPLE_MESSAGE = 600;
export const MAX_NORMALIZED_MESSAGE = 180;
export const MAX_SET_VALUES = 20;
export const MAX_LOCAL_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_LOCAL_FILES = 10_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const PLATFORMS = ['all', 'desktop', 'mobile'];
const REGIONS = ['all', 'cn', 'global', 'dev'];
const TOPICS = ['all', ...KNOWN_TOPICS];
const ERROR_LEVELS = new Set(['error', 'fatal', 'critical', 'crash']);
const LOCAL_FILE_EXT = /\.(?:ndjson|jsonl|json)$/i;
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const CACHE_ENTRY_RE = /^[a-z0-9-]+\.[0-9a-f]{24}\.(?:ndjson|meta\.json)(?:\.\d+\.[0-9a-f]+\.tmp)?$/;
const SLS_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const CREDENTIAL_RE = /^[\x21-\x7e]+$/;
export const DEFAULT_SLS_TIMEOUT_SEC = 60;
export const MIN_SLS_TIMEOUT_SEC = 5;
export const MAX_SLS_TIMEOUT_SEC = 300;
export const SLS_REQUEST_TIMEOUT_MS = DEFAULT_SLS_TIMEOUT_SEC * 1000;
const SLS_HOST_RE = /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/;
const MOBILE_PLATFORM_VALUES = new Set(['mobile', 'ios', 'android', 'ipados']);
const DESKTOP_PLATFORM_VALUES = new Set(['desktop', 'darwin', 'macos', 'mac', 'win32', 'windows', 'linux']);
const DESKTOP_SRC_VALUES = new Set(['main', 'proxy', 'renderer', 'agent', 'desktop']);

export class UsageError extends Error {}

export function helpText() {
  return [
    '用法: node scripts/pull-client-diagnostics.mjs [选项]',
    '',
    '增量拉取 Cindy 桌面端与手机端诊断日志，按签名聚类并给出双端联合 Top 异常。',
    '',
    '时间窗口（UTC 日历日）:',
    `  --days <N>                最近 N 天（含今天），默认 2，上限 ${MAX_WINDOW_DAYS}`,
    '  --since <YYYY-MM-DD>      从该日 00:00 UTC 起，与 --days 互斥；不得为未来日期或超过 31 天',
    '',
    '筛选:',
    '  --platform <all|desktop|mobile>                     默认 all',
    '  --region <all|cn|global|dev>                        默认 all',
    `  --topic <all|${DIAG_EVENT_TOPIC}|${CLIENT_LOG_TOPIC}>  默认 ${DIAG_EVENT_TOPIC}`,
    '  --user <accountId>        只看该账号',
    '  --version <appVersion>    只看该版本（匹配 appVersion 或 buildVersion）',
    '  --upload-code <code>      只看该上传码',
    '  --errors-only             只看 error/fatal 级别',
    '  --top <N>                 输出前 N 个聚类，默认 30，上限 500',
    '',
    'SLS 直连（未传 --input-dir/--file 时）:',
    '  --project <name> --logstore <name> --endpoint <host|slsRegion>',
    '                            覆盖 config/log-upload.json 中的目标',
    `  --max-pages <N>           每天每个 topic 最多翻页数（每页 ${SLS_PAGE_SIZE} 条），默认 ${DEFAULT_MAX_PAGES}`,
    `  --timeout <秒>            单次 SLS 请求超时秒数（${MIN_SLS_TIMEOUT_SEC}–${MAX_SLS_TIMEOUT_SEC}），默认 ${DEFAULT_SLS_TIMEOUT_SEC}`,
    '  --out <dir>               本地按天缓存目录，默认 ~/.cindy/client-diagnostics',
    '  --prune-days <N>          清理超过 N 天的本地日期目录，默认 14，0 表示不清理',
    '  SLS 模式按日志到达 SLS 的时间取窗口（含客户端补传的较早记录）；--region all 不含 dev',
    '  凭据只从环境变量读取: CINDY_SLS_ACCESS_KEY_ID / CINDY_SLS_ACCESS_KEY_SECRET',
    '  STS 临时凭据另加 CINDY_SLS_SECURITY_TOKEN；兼容 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET / ALIBABA_CLOUD_SECURITY_TOKEN',
    '',
    '离线分析（不发任何网络请求）:',
    '  --input-dir <dir>         递归读取目录下的 .ndjson/.jsonl/.json',
    '  --file <path>             读取单个 NDJSON 或 JSON 数组文件，可重复',
    '  离线模式默认不按时间过滤，显式传 --days/--since 时才过滤',
    '',
    '其他:',
    '  --desktop-log-dir <dir>   指定本机 Desktop 日志目录（默认自动探测）',
    '  --json                    向 stdout 输出机器可读 JSON 报告',
    '  -h, --help                显示本帮助',
    '',
    '示例:',
    '  node scripts/pull-client-diagnostics.mjs --days 1 --errors-only',
    '  node scripts/pull-client-diagnostics.mjs --input-dir ./exports --platform mobile --json',
  ].join('\n');
}

const VALUE_OPTIONS = new Map([
  ['--days', 'days'],
  ['--since', 'since'],
  ['--platform', 'platform'],
  ['--region', 'region'],
  ['--topic', 'topic'],
  ['--user', 'user'],
  ['--version', 'version'],
  ['--upload-code', 'uploadCode'],
  ['--out', 'out'],
  ['--prune-days', 'pruneDays'],
  ['--input-dir', 'inputDir'],
  ['--file', 'files'],
  ['--project', 'project'],
  ['--logstore', 'logstore'],
  ['--endpoint', 'endpoint'],
  ['--top', 'top'],
  ['--max-pages', 'maxPages'],
  ['--timeout', 'timeout'],
  ['--desktop-log-dir', 'desktopLogDir'],
]);

const FLAG_OPTIONS = new Map([
  ['--errors-only', 'errorsOnly'],
  ['--json', 'json'],
  ['-h', 'help'],
  ['--help', 'help'],
]);

function parseIntOption(raw, flag, min, max) {
  if (!/^\d+$/.test(raw)) throw new UsageError(`${flag} 需要整数，收到: ${raw}`);
  const value = Number(raw);
  if (value < min || value > max) throw new UsageError(`${flag} 需在 ${min}–${max} 之间，收到: ${raw}`);
  return value;
}

function parseEnum(raw, flag, allowed) {
  if (!allowed.includes(raw)) throw new UsageError(`${flag} 只能是 ${allowed.join('|')}，收到: ${raw}`);
  return raw;
}

function utcDayStart(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function formatUtcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseUtcDate(raw, flag) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new UsageError(`${flag} 需为 YYYY-MM-DD，收到: ${raw}`);
  const ms = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(ms) || formatUtcDate(ms) !== raw) throw new UsageError(`${flag} 不是有效日期: ${raw}`);
  return ms;
}

export function parseArgs(argv, { now = Date.now() } = {}) {
  const raw = { files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (FLAG_OPTIONS.has(flag)) {
      if (eq > 0) throw new UsageError(`${flag} 不接受取值`);
      raw[FLAG_OPTIONS.get(flag)] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(flag)) throw new UsageError(`未知参数: ${arg}`);
    let value;
    if (eq > 0) {
      value = arg.slice(eq + 1);
    } else {
      value = argv[i + 1];
      i += 1;
    }
    if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) {
      throw new UsageError(`${flag} 缺少取值`);
    }
    const key = VALUE_OPTIONS.get(flag);
    if (key === 'files') {
      raw.files.push(value);
    } else {
      if (raw[key] !== undefined) throw new UsageError(`${flag} 重复指定`);
      raw[key] = value;
    }
  }

  const options = {
    help: Boolean(raw.help),
    json: Boolean(raw.json),
    errorsOnly: Boolean(raw.errorsOnly),
    platform: parseEnum(raw.platform ?? 'all', '--platform', PLATFORMS),
    region: parseEnum(raw.region ?? 'all', '--region', REGIONS),
    topic: parseEnum(raw.topic ?? DIAG_EVENT_TOPIC, '--topic', TOPICS),
    user: raw.user?.trim() || null,
    version: raw.version?.trim() || null,
    uploadCode: raw.uploadCode?.trim() || null,
    out: raw.out ? path.resolve(raw.out) : path.join(os.homedir(), '.cindy', 'client-diagnostics'),
    pruneDays: raw.pruneDays === undefined ? 14 : parseIntOption(raw.pruneDays, '--prune-days', 0, 3650),
    top: raw.top === undefined ? 30 : parseIntOption(raw.top, '--top', 1, 500),
    maxPages: raw.maxPages === undefined ? DEFAULT_MAX_PAGES : parseIntOption(raw.maxPages, '--max-pages', 1, MAX_MAX_PAGES),
    timeoutSec: raw.timeout === undefined ? DEFAULT_SLS_TIMEOUT_SEC : parseIntOption(raw.timeout, '--timeout', MIN_SLS_TIMEOUT_SEC, MAX_SLS_TIMEOUT_SEC),
    inputDir: raw.inputDir ? path.resolve(raw.inputDir) : null,
    files: raw.files.map((file) => path.resolve(file)),
    project: raw.project?.trim() || null,
    logstore: raw.logstore?.trim() || null,
    endpoint: raw.endpoint ? normalizeEndpointHost(raw.endpoint) : null,
    desktopLogDir: raw.desktopLogDir ? path.resolve(raw.desktopLogDir) : null,
    explicitWindow: raw.days !== undefined || raw.since !== undefined,
  };
  if (options.help) return options;

  if (raw.days !== undefined && raw.since !== undefined) {
    throw new UsageError('--days 与 --since 互斥，只能指定其一');
  }
  if (options.project && !SLS_NAME_RE.test(options.project)) {
    throw new UsageError(`--project 不是合法 SLS project 名: ${options.project}`);
  }
  if (options.logstore && !SLS_NAME_RE.test(options.logstore)) {
    throw new UsageError(`--logstore 不是合法 SLS logstore 名: ${options.logstore}`);
  }

  const todayStart = utcDayStart(now);
  if (raw.since !== undefined) {
    const sinceMs = parseUtcDate(raw.since, '--since');
    if (sinceMs > todayStart) throw new UsageError(`--since 不能是未来日期: ${raw.since}`);
    const days = Math.round((todayStart - sinceMs) / DAY_MS) + 1;
    if (days > MAX_WINDOW_DAYS) throw new UsageError(`--since 距今不能超过 ${MAX_WINDOW_DAYS} 天: ${raw.since}`);
    options.days = days;
    options.since = raw.since;
  } else {
    options.days = raw.days === undefined ? 2 : parseIntOption(raw.days, '--days', 1, MAX_WINDOW_DAYS);
    options.since = null;
  }
  options.fromMs = todayStart - (options.days - 1) * DAY_MS;
  options.toMs = now;
  options.offline = Boolean(options.inputDir) || options.files.length > 0;
  return options;
}

export function normalizeEndpointHost(raw) {
  let host = String(raw).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!host.includes('.')) host = `${host}.log.aliyuncs.com`;
  if (!SLS_HOST_RE.test(host) || host.includes('..')) {
    throw new UsageError(`--endpoint 不是合法 SLS 接入域名或区域代号: ${raw}`);
  }
  return host;
}

export function readCredentials(env = process.env) {
  const accessKeyId = (env.CINDY_SLS_ACCESS_KEY_ID || env.ALIBABA_CLOUD_ACCESS_KEY_ID || '').trim();
  const accessKeySecret = (env.CINDY_SLS_ACCESS_KEY_SECRET || env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '').trim();
  const securityToken = (env.CINDY_SLS_SECURITY_TOKEN || env.ALIBABA_CLOUD_SECURITY_TOKEN || '').trim();
  if (!accessKeyId || !accessKeySecret) return null;
  for (const value of [accessKeyId, accessKeySecret, securityToken].filter(Boolean)) {
    if (!CREDENTIAL_RE.test(value)) throw new UsageError('SLS 凭据环境变量含有空白或不可见字符，请检查后重试');
  }
  return { accessKeyId, accessKeySecret, securityToken: securityToken || null };
}

export function missingCredentialsMessage() {
  return [
    '缺少 SLS 只读凭据。请在环境变量中提供:',
    '  CINDY_SLS_ACCESS_KEY_ID 与 CINDY_SLS_ACCESS_KEY_SECRET',
    '  （或 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET，STS 另加 ALIBABA_CLOUD_SECURITY_TOKEN）',
    '也可离线分析已导出的日志，不发任何网络请求:',
    '  node scripts/pull-client-diagnostics.mjs --input-dir ./exports --days 2',
  ].join('\n');
}

export function resolveSlsTargets(options, loadTargets = () => loadLogUploadTargets({ allowMissing: true })) {
  const hasOverride = Boolean(options.project || options.logstore || options.endpoint);
  const configured = loadTargets();
  const fromConfig = configured
    ? Object.values(configured).filter(Boolean)
    : [];
  if (!hasOverride) {
    const picked = options.region === 'all'
      ? fromConfig.filter((target) => target.region !== 'dev')
      : fromConfig.filter((target) => target.region === options.region);
    if (picked.length === 0) {
      throw new Error(
        configured
          ? `config/log-upload.json 中没有区域 ${options.region} 的上报目标；可用 --project/--logstore/--endpoint 指定`
          : '未找到 config/log-upload.json；可用 --project/--logstore/--endpoint 指定目标，或用 --input-dir 离线分析',
      );
    }
    return picked.map(({ region, project, logstore, endpointHost }) => ({ region, project, logstore, endpointHost }));
  }
  const base = options.region === 'all' ? null : fromConfig.find((target) => target.region === options.region) ?? null;
  const target = {
    region: options.region === 'all' ? 'custom' : options.region,
    project: options.project ?? base?.project ?? null,
    logstore: options.logstore ?? base?.logstore ?? null,
    endpointHost: options.endpoint ?? base?.endpointHost ?? null,
  };
  const missing = [
    !target.project && '--project',
    !target.logstore && '--logstore',
    !target.endpointHost && '--endpoint',
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new UsageError(`显式指定 SLS 目标时缺少 ${missing.join('、')}（或用 --region 从配置补全）`);
  }
  return [target];
}

export function canonicalizeSlsHeaders(headers) {
  return Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), String(value).trim()])
    .filter(([name]) => name.startsWith('x-log-') || name.startsWith('x-acs-'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}:${value}`)
    .join('\n');
}

export function canonicalizeSlsResource(resource, params = {}) {
  const keys = Object.keys(params).sort();
  if (keys.length === 0) return resource;
  return `${resource}?${keys.map((key) => `${key}=${params[key]}`).join('&')}`;
}

export function signSlsRequest({ method, resource, params, headers, accessKeyId, accessKeySecret }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const stringToSign = [
    method.toUpperCase(),
    lower['content-md5'] ?? '',
    lower['content-type'] ?? '',
    lower.date ?? '',
    canonicalizeSlsHeaders(headers),
    canonicalizeSlsResource(resource, params),
  ].join('\n');
  const signature = crypto.createHmac('sha1', accessKeySecret).update(stringToSign, 'utf8').digest('base64');
  return `LOG ${accessKeyId}:${signature}`;
}

export function buildGetLogsRequest({ target, credentials, topic, fromSec, toSec, offset, line = SLS_PAGE_SIZE, now = Date.now() }) {
  const resource = `/logstores/${target.logstore}`;
  const params = {
    type: 'log',
    from: String(fromSec),
    to: String(toSec),
    topic,
    query: '*',
    line: String(line),
    offset: String(offset),
    reverse: 'false',
  };
  const headers = {
    Date: new Date(now).toUTCString(),
    'x-log-apiversion': '0.6.0',
    'x-log-signaturemethod': 'hmac-sha1',
    'x-log-bodyrawsize': '0',
    Accept: 'application/json',
  };
  if (credentials.securityToken) headers['x-acs-security-token'] = credentials.securityToken;
  headers.Authorization = signSlsRequest({
    method: 'GET',
    resource,
    params,
    headers,
    accessKeyId: credentials.accessKeyId,
    accessKeySecret: credentials.accessKeySecret,
  });
  const query = Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return { url: `https://${target.project}.${target.endpointHost}${resource}?${query}`, headers };
}

async function describeSlsError(response) {
  let detail = '';
  try {
    const text = await response.text();
    try {
      const body = JSON.parse(text);
      detail = [body.errorCode, body.errorMessage].filter(Boolean).join(': ');
    } catch {
      detail = text;
    }
  } catch {
    detail = '';
  }
  return escapeTerminalText(detail).slice(0, 300);
}

class SlsRequestError extends Error {
  constructor(message, { status, retryable }) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

function isTimeoutAbortError(error, signal) {
  if (signal?.aborted && signal.reason?.name === 'TimeoutError') return true;
  return error?.name === 'TimeoutError'
    || error?.cause?.name === 'TimeoutError'
    || (error?.name === 'AbortError' && signal?.aborted === true);
}

function describeTransportError(error, timeoutMs, signal) {
  if (isTimeoutAbortError(error, signal)) {
    const seconds = timeoutMs / 1000;
    return `超时 ${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
  }
  return error?.cause?.code ?? error?.name ?? '网络错误';
}

async function getLogsPage(ctx, request) {
  const timeoutMs = request.timeoutMs ?? SLS_REQUEST_TIMEOUT_MS;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await ctx.sleep(500 * 2 ** (attempt - 1));
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      const { url, headers } = buildGetLogsRequest({ ...request, now: ctx.now() });
      response = await ctx.fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal });
    } catch (error) {
      const reason = describeTransportError(error, timeoutMs, signal);
      lastError = new SlsRequestError(`SLS 请求失败: ${escapeTerminalText(reason)}`, { status: 0, retryable: true });
      continue;
    }
    if (response.status === 200) {
      let rawText;
      try {
        rawText = await response.text();
      } catch (error) {
        const reason = describeTransportError(error, timeoutMs, signal);
        lastError = new SlsRequestError(`SLS 响应读取失败: ${escapeTerminalText(reason)}`, { status: 0, retryable: true });
        continue;
      }
      let body;
      try {
        body = JSON.parse(rawText);
      } catch {
        lastError = new SlsRequestError('SLS GetLogs 返回的不是合法 JSON', { status: 200, retryable: true });
        continue;
      }
      if (!Array.isArray(body)) throw new SlsRequestError('SLS GetLogs 返回的不是数组', { status: 200, retryable: false });
      const progress = response.headers.get('x-log-progress');
      if (progress && progress.toLowerCase() !== 'complete' && attempt < 2) {
        lastError = null;
        continue;
      }
      return { logs: body, incomplete: Boolean(progress && progress.toLowerCase() !== 'complete') };
    }
    const detail = await describeSlsError(response);
    const retryable = response.status === 429 || response.status >= 500;
    lastError = new SlsRequestError(`SLS GetLogs 失败 HTTP ${response.status}${detail ? ` ${detail}` : ''}`, { status: response.status, retryable });
    if (!retryable) break;
  }
  if (lastError) throw lastError;
  throw new SlsRequestError('SLS GetLogs 多次返回不完整结果', { status: 200, retryable: true });
}

export async function fetchSlsWindow(ctx, { target, credentials, topic, fromMs, toMs, maxPages, timeoutMs = SLS_REQUEST_TIMEOUT_MS }) {
  const logs = [];
  let incomplete = false;
  let truncated = false;
  const fromSec = Math.floor(fromMs / 1000);
  const toSec = Math.max(fromSec + 1, Math.ceil(toMs / 1000));
  for (let page = 0; ; page += 1) {
    if (page >= maxPages) {
      truncated = true;
      break;
    }
    const result = await getLogsPage(ctx, {
      target,
      credentials,
      topic,
      fromSec,
      toSec,
      offset: page * SLS_PAGE_SIZE,
      line: SLS_PAGE_SIZE,
      timeoutMs,
    });
    logs.push(...result.logs);
    incomplete ||= result.incomplete;
    if (result.logs.length < SLS_PAGE_SIZE) break;
  }
  return { logs, incomplete, truncated };
}

function cacheIdentity(target, topic) {
  return { region: target.region, project: target.project, logstore: target.logstore, endpointHost: target.endpointHost, topic };
}

export function cacheFileBase(target, topic) {
  const identity = cacheIdentity(target, topic);
  const digest = crypto.createHash('sha256').update(JSON.stringify(Object.values(identity))).digest('hex').slice(0, 24);
  return `${topic}.${digest}`;
}

function metaMatchesTarget(meta, target, topic) {
  if (!meta || typeof meta !== 'object') return false;
  return Object.entries(cacheIdentity(target, topic)).every(([key, value]) => meta[key] === value);
}

export async function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

async function readJsonIfExists(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function fileExists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

export async function syncSlsCache(ctx, { targets, credentials, topics, fromMs, toMs, outDir, maxPages, timeoutMs = SLS_REQUEST_TIMEOUT_MS }) {
  const days = [];
  const failedTargets = new Map();
  const startedAt = ctx.now();
  for (let dayStart = utcDayStart(fromMs); dayStart < toMs; dayStart += DAY_MS) {
    const date = formatUtcDate(dayStart);
    const dayDir = safeResolveUnder(outDir, date);
    for (const target of targets) {
      for (const topic of topics) {
        const base = cacheFileBase(target, topic);
        const dataFile = safeResolveUnder(dayDir, `${base}.ndjson`);
        const metaFile = safeResolveUnder(dayDir, `${base}.meta.json`);
        if (failedTargets.has(target)) continue;
        const meta = await readJsonIfExists(metaFile);
        if (meta?.complete === true && metaMatchesTarget(meta, target, topic) && await fileExists(dataFile)) {
          days.push({ target, date, region: target.region, topic, status: 'cached', records: meta.records ?? null, file: dataFile, truncated: false, incomplete: false });
          continue;
        }
        const dayEnd = dayStart + DAY_MS;
        const windowEnd = Math.min(dayEnd, startedAt);
        let result;
        try {
          result = await fetchSlsWindow(ctx, { target, credentials, topic, fromMs: dayStart, toMs: windowEnd, maxPages, timeoutMs });
        } catch (error) {
          if (!(error instanceof SlsRequestError)) throw error;
          failedTargets.set(target, error.message);
          continue;
        }
        const complete = dayEnd + COMPLETE_DAY_GRACE_MS <= startedAt && !result.truncated && !result.incomplete;
        await fs.mkdir(dayDir, { recursive: true, mode: 0o700 });
        const body = result.logs.map((log) => JSON.stringify(log)).join('\n');
        await writeFileAtomic(dataFile, body ? `${body}\n` : '');
        await writeFileAtomic(metaFile, `${JSON.stringify({
          schemaVersion: 1,
          date,
          ...cacheIdentity(target, topic),
          records: result.logs.length,
          complete,
          truncated: result.truncated,
          incomplete: result.incomplete,
          fetchedAt: new Date(startedAt).toISOString(),
        }, null, 2)}\n`);
        days.push({ target, date, region: target.region, topic, status: 'fetched', records: result.logs.length, file: dataFile, truncated: result.truncated, incomplete: result.incomplete });
      }
    }
  }
  const failures = [...failedTargets].map(([target, message]) => ({ region: target.region, project: target.project, logstore: target.logstore, message }));
  if (failures.length > 0 && failures.length === targets.length) {
    throw new Error(failures.map((failure) => `${failure.region}: ${failure.message}`).join('\n'));
  }
  const covered = days
    .filter((day) => !failedTargets.has(day.target))
    .map(({ target, ...day }) => day);
  return { days: covered, failures };
}

function expandEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  if (!Array.isArray(value.__logs__)) return [value];
  const shared = {};
  if (typeof value.__topic__ === 'string') shared.__topic__ = value.__topic__;
  if (typeof value.__source__ === 'string') shared.__source__ = value.__source__;
  if (value.__tags__ && typeof value.__tags__ === 'object') {
    for (const [key, tag] of Object.entries(value.__tags__)) shared[`__tag__:${key}`] = tag;
  }
  return value.__logs__
    .filter((log) => log && typeof log === 'object' && !Array.isArray(log))
    .map((log) => ({ ...shared, ...log }));
}

export function parseRecordsText(text) {
  const trimmed = text.trim();
  if (!trimmed) return { records: [], invalidLines: 0 };
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return { records: parsed.flatMap(expandEnvelope), invalidLines: 0 };
    } catch {
      return { records: [], invalidLines: 1 };
    }
  }
  const records = [];
  let invalidLines = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate) continue;
    try {
      records.push(...expandEnvelope(JSON.parse(candidate)));
    } catch {
      invalidLines += 1;
    }
  }
  if (records.length === 0 && invalidLines > 0 && trimmed.startsWith('{')) {
    try {
      return { records: expandEnvelope(JSON.parse(trimmed)), invalidLines: 0 };
    } catch {
      return { records, invalidLines };
    }
  }
  return { records, invalidLines };
}

async function collectLocalFiles(rootDir, warnings) {
  const found = [];
  const queue = [rootDir];
  while (queue.length > 0) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`无法读取目录 ${dir}: ${error.code ?? error.message}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = safeResolveUnder(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile() && LOCAL_FILE_EXT.test(entry.name) && !entry.name.endsWith('.meta.json')) {
        found.push(full);
        if (found.length >= MAX_LOCAL_FILES) {
          warnings.push(`本地文件超过 ${MAX_LOCAL_FILES} 个，其余已忽略`);
          return found;
        }
      }
    }
  }
  return found;
}

export async function loadLocalRecords({ inputDir, files }) {
  const warnings = [];
  const candidates = [...(inputDir ? await collectLocalFiles(inputDir, warnings) : []), ...files];
  const records = [];
  const sources = [];
  const seen = new Set();
  for (const file of candidates) {
    const stat = await fs.stat(file).catch((error) => {
      throw new Error(`无法读取文件 ${file}: ${error.code ?? error.message}`);
    });
    const identity = await fs.realpath(file).catch(() => path.resolve(file));
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (stat.size > MAX_LOCAL_FILE_BYTES) {
      warnings.push(`跳过超过 ${MAX_LOCAL_FILE_BYTES} 字节的文件: ${file}`);
      continue;
    }
    const parsed = parseRecordsText(await fs.readFile(file, 'utf8'));
    for (const record of parsed.records) records.push({ raw: record, context: {} });
    sources.push({ file, records: parsed.records.length, invalidLines: parsed.invalidLines });
    if (parsed.invalidLines > 0) warnings.push(`${file} 有 ${parsed.invalidLines} 行不是合法 JSON，已跳过`);
  }
  return { records, sources, warnings };
}

function field(raw, name) {
  if (raw[name] !== undefined && raw[name] !== null && raw[name] !== '') return raw[name];
  const tagged = raw[`__tag__:${name}`];
  if (tagged !== undefined && tagged !== null && tagged !== '') return tagged;
  const tags = raw.__tags__;
  if (tags && typeof tags === 'object' && tags[name] !== undefined && tags[name] !== '') return tags[name];
  return undefined;
}

function stringField(raw, ...names) {
  for (const name of names) {
    const value = field(raw, name);
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function parseMaybeJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function classifyPlatform(value) {
  const lowered = String(value ?? '').trim().toLowerCase();
  if (!lowered) return null;
  if (MOBILE_PLATFORM_VALUES.has(lowered) || lowered.startsWith('ios') || lowered.startsWith('android')) return 'mobile';
  if (DESKTOP_PLATFORM_VALUES.has(lowered)) return 'desktop';
  const head = lowered.split(/[-_/]/)[0];
  if (DESKTOP_PLATFORM_VALUES.has(head)) return 'desktop';
  if (MOBILE_PLATFORM_VALUES.has(head)) return 'mobile';
  return null;
}

function resolvePlatform(raw) {
  const src = stringField(raw, 'src').toLowerCase();
  if (src === 'mobile') return 'mobile';
  return classifyPlatform(stringField(raw, 'platform'))
    ?? classifyPlatform(stringField(raw, '__source__'))
    ?? classifyPlatform(src)
    ?? (DESKTOP_SRC_VALUES.has(src) ? 'desktop' : null)
    ?? 'unknown';
}

function resolveTopic(raw, contextTopic) {
  const topic = stringField(raw, '__topic__');
  if (topic) return topic;
  if (contextTopic) return contextTopic;
  if (field(raw, 'category') !== undefined || field(raw, 'code') !== undefined || field(raw, 'message') !== undefined) {
    return DIAG_EVENT_TOPIC;
  }
  if (field(raw, 'msg') !== undefined || field(raw, 'scope') !== undefined) return CLIENT_LOG_TOPIC;
  return '';
}

const MAX_DATE_MS = 8.64e15;

function validTimestamp(ms) {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

function epochToMs(n) {
  return validTimestamp(n < 1e12 ? n * 1000 : n);
}

function resolveTimestamp(raw) {
  const ts = field(raw, 'ts');
  let resolved = null;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    resolved = epochToMs(ts);
  } else if (typeof ts === 'string' && ts.trim()) {
    resolved = /^\d+(?:\.\d+)?$/.test(ts.trim()) ? epochToMs(Number(ts)) : validTimestamp(Date.parse(ts));
  }
  if (resolved !== null) return resolved;
  const time = Number(field(raw, '__time__'));
  return time > 0 ? epochToMs(time) : null;
}

function normalizeLevel(value) {
  const level = String(value ?? '').trim().toLowerCase();
  if (!level) return 'info';
  if (level === 'warning') return 'warn';
  if (level === 'err') return 'error';
  return level.slice(0, 16);
}

export function isErrorLevel(level) {
  return ERROR_LEVELS.has(level);
}

function extractPositiveInt(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return null;
  return Math.min(n, MAX_REPEAT_COUNT);
}

export function repeatCountOf(meta) {
  const parsed = parseMaybeJsonObject(meta);
  return extractPositiveInt(parsed ? parsed.repeatCount : undefined) ?? 1;
}

export function normalizeRecord(raw, context = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const topic = resolveTopic(raw, context.topic);
  const isClientLog = topic === CLIENT_LOG_TOPIC;
  const rawMsg = stringField(raw, 'msg');
  const explicitMessage = stringField(raw, 'message');
  const parsedMsg = isClientLog ? null : parseMaybeJsonObject(field(raw, 'msg'));
  const hasStructuredMsg = parsedMsg !== null && (
    typeof parsedMsg.message === 'string'
    || typeof parsedMsg.stack === 'string'
    || typeof parsedMsg.category === 'string'
  );
  let message;
  if (isClientLog) {
    message = rawMsg || explicitMessage;
  } else if (explicitMessage) {
    message = explicitMessage;
  } else if (hasStructuredMsg) {
    message = typeof parsedMsg.message === 'string' ? parsedMsg.message.trim() : '';
  } else {
    message = rawMsg;
  }
  let code = stringField(raw, 'code')
    || (hasStructuredMsg && typeof parsedMsg.code === 'string' ? parsedMsg.code.trim() : '');
  const structuredMeta = parseMaybeJsonObject(field(raw, 'meta'))
    ?? (hasStructuredMsg ? parseMaybeJsonObject(parsedMsg.meta) : null);
  let clusterText = message;
  if (isClientLog) {
    const parsedClientMsg = parseMaybeJsonObject(message);
    if (parsedClientMsg && typeof parsedClientMsg.event === 'string') {
      if (!code) code = parsedClientMsg.event.slice(0, 120);
      const keys = Object.keys(parsedClientMsg).filter((key) => key !== 'event').sort();
      clusterText = `${parsedClientMsg.event} {${keys.join(',')}}`;
    }
  } else if (structuredMeta) {
    const metaChannel = typeof structuredMeta.channel === 'string' ? structuredMeta.channel.trim() : '';
    const metaAction = typeof structuredMeta.action === 'string' ? structuredMeta.action.trim() : '';
    const metaPhase = typeof structuredMeta.phase === 'string' ? structuredMeta.phase.trim() : '';
    const qualifier = metaChannel
      || metaAction
      || (metaPhase && (message === 'sync phase failed' || message === 'turn relay configuration unavailable') ? metaPhase : '');
    if (qualifier) {
      clusterText = message ? `[${qualifier}] ${message}` : `[${qualifier}]`;
    }
  }
  const appVersion = stringField(raw, 'appVersion');
  const repeatCount = extractPositiveInt(parseMaybeJsonObject(field(raw, 'meta'))?.repeatCount)
    ?? extractPositiveInt(field(raw, 'repeatCount'))
    ?? extractPositiveInt(hasStructuredMsg ? parseMaybeJsonObject(parsedMsg.meta)?.repeatCount : undefined)
    ?? 1;
  return {
    topic,
    tsMs: resolveTimestamp(raw) ?? (hasStructuredMsg ? resolveTimestamp(parsedMsg) : null),
    platform: resolvePlatform(raw),
    level: normalizeLevel(field(raw, 'level') ?? (hasStructuredMsg ? parsedMsg.level : undefined)),
    category: (isClientLog
      ? stringField(raw, 'scope', 'category')
      : (stringField(raw, 'category') || (hasStructuredMsg && typeof parsedMsg.category === 'string' ? parsedMsg.category.trim() : '') || stringField(raw, 'scope'))) || '-',
    code: code || '-',
    message,
    clusterText,
    stack: stringField(raw, 'stack') || (hasStructuredMsg && typeof parsedMsg.stack === 'string' ? parsedMsg.stack.trim() : ''),
    route: stringField(raw, 'route') || (hasStructuredMsg && typeof parsedMsg.route === 'string' ? parsedMsg.route.trim() : ''),
    peerId: stringField(raw, 'peerId') || (hasStructuredMsg && typeof parsedMsg.peerId === 'string' ? parsedMsg.peerId.trim() : ''),
    appVersion,
    buildVersion: stringField(raw, 'buildVersion') || appVersion,
    region: stringField(raw, 'region') || context.region || '',
    accountId: stringField(raw, 'accountId', 'userId'),
    deviceId: stringField(raw, 'deviceId'),
    clientSessionId: stringField(raw, 'clientSessionId'),
    uploadCode: stringField(raw, 'uploadCode'),
    repeatCount,
  };
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_RE = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi;
const DURATION_RE = /\b\d{3,}(?:ms|s)\b/g;
const NUMBER_RE = /\d{4,}/g;

export function normalizeClusterMessage(message) {
  return String(message ?? '')
    .replace(UUID_RE, '<uuid>')
    .replace(HEX_RE, '<hex>')
    .replace(DURATION_RE, '<dur>')
    .replace(NUMBER_RE, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NORMALIZED_MESSAGE);
}

export function eventMatchesFilters(event, filters = {}) {
  if (!event) return false;
  if (filters.platform && filters.platform !== 'all' && event.platform !== filters.platform) return false;
  if (filters.region && filters.region !== 'all' && event.region !== filters.region) return false;
  if (filters.topic && filters.topic !== 'all' && event.topic !== filters.topic) return false;
  if (filters.user && event.accountId !== filters.user) return false;
  if (filters.version && event.appVersion !== filters.version && event.buildVersion !== filters.version) return false;
  if (filters.uploadCode && event.uploadCode.toUpperCase() !== filters.uploadCode.toUpperCase()) return false;
  if (filters.errorsOnly && !isErrorLevel(event.level)) return false;
  if (Number.isFinite(filters.fromMs) && (event.tsMs === null || event.tsMs < filters.fromMs)) return false;
  if (Number.isFinite(filters.toMs) && (event.tsMs === null || event.tsMs > filters.toMs)) return false;
  return true;
}

function boundedSet() {
  return { values: new Set(), total: new Set() };
}

function addToSet(set, value) {
  if (!value) return;
  set.total.add(value);
  if (set.values.size < MAX_SET_VALUES) set.values.add(value);
}

function sortedValues(set) {
  return [...set.values].sort();
}

function isoOrNull(ms) {
  return validTimestamp(ms) === null ? null : new Date(ms).toISOString();
}

export function clusterDiagnosticEvents(events, filters = {}) {
  const clusters = new Map();
  const byPlatform = {
    desktop: { events: 0, errors: 0 },
    mobile: { events: 0, errors: 0 },
    unknown: { events: 0, errors: 0 },
  };
  let records = 0;
  let expanded = 0;
  for (const event of events) {
    if (!eventMatchesFilters(event, filters)) continue;
    records += 1;
    const weight = Number.isInteger(event.repeatCount) && event.repeatCount >= 1
      ? Math.min(event.repeatCount, MAX_REPEAT_COUNT)
      : 1;
    expanded += weight;
    const errorish = isErrorLevel(event.level);
    const bucket = byPlatform[event.platform] ?? byPlatform.unknown;
    bucket.events += weight;
    if (errorish) bucket.errors += weight;

    const normMsg = normalizeClusterMessage(event.clusterText ?? event.message);
    const signature = `${event.platform}|${event.level}|${event.category}|${event.code}|${normMsg}`;
    let cluster = clusters.get(signature);
    if (!cluster) {
      cluster = {
        signature,
        platform: event.platform,
        level: event.level,
        category: event.category,
        code: event.code,
        normalizedMessage: normMsg,
        count: 0,
        records: 0,
        firstSeenMs: null,
        lastSeenMs: null,
        topics: boundedSet(),
        regions: boundedSet(),
        appVersions: boundedSet(),
        buildVersions: boundedSet(),
        accountIds: boundedSet(),
        deviceIds: boundedSet(),
        clientSessionIds: boundedSet(),
        peerIds: boundedSet(),
        uploadCodes: boundedSet(),
        sample: null,
      };
      clusters.set(signature, cluster);
    }
    cluster.count += weight;
    cluster.records += 1;
    const ts = event.tsMs;
    if (Number.isFinite(ts)) {
      if (cluster.firstSeenMs === null || ts < cluster.firstSeenMs) cluster.firstSeenMs = ts;
      if (cluster.lastSeenMs === null || ts >= cluster.lastSeenMs) {
        cluster.lastSeenMs = ts;
        cluster.sample = event;
      }
    }
    if (!cluster.sample) cluster.sample = event;
    addToSet(cluster.topics, event.topic);
    addToSet(cluster.regions, event.region);
    addToSet(cluster.appVersions, event.appVersion);
    addToSet(cluster.buildVersions, event.buildVersion);
    addToSet(cluster.accountIds, event.accountId);
    addToSet(cluster.deviceIds, event.deviceId);
    addToSet(cluster.clientSessionIds, event.clientSessionId);
    addToSet(cluster.peerIds, event.peerId);
    addToSet(cluster.uploadCodes, event.uploadCode);
  }

  const ordered = [...clusters.values()].sort((a, b) => {
    const errorDelta = Number(isErrorLevel(b.level)) - Number(isErrorLevel(a.level));
    if (errorDelta !== 0) return errorDelta;
    if (b.count !== a.count) return b.count - a.count;
    const lastDelta = (b.lastSeenMs ?? -Infinity) - (a.lastSeenMs ?? -Infinity);
    if (lastDelta !== 0 && Number.isFinite(lastDelta)) return lastDelta;
    if ((a.lastSeenMs === null) !== (b.lastSeenMs === null)) return a.lastSeenMs === null ? 1 : -1;
    return a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0;
  });

  const output = ordered.map((cluster, index) => ({
    rank: index + 1,
    signature: cluster.signature,
    platform: cluster.platform,
    level: cluster.level,
    category: cluster.category,
    code: cluster.code,
    normalizedMessage: cluster.normalizedMessage,
    count: cluster.count,
    records: cluster.records,
    firstSeen: isoOrNull(cluster.firstSeenMs),
    lastSeen: isoOrNull(cluster.lastSeenMs),
    topics: sortedValues(cluster.topics),
    regions: sortedValues(cluster.regions),
    appVersions: sortedValues(cluster.appVersions),
    buildVersions: sortedValues(cluster.buildVersions),
    accountIds: sortedValues(cluster.accountIds),
    deviceIds: sortedValues(cluster.deviceIds),
    peerIds: sortedValues(cluster.peerIds),
    uploadCodes: sortedValues(cluster.uploadCodes),
    affectedAccounts: cluster.accountIds.total.size,
    affectedDevices: cluster.deviceIds.total.size,
    affectedSessions: cluster.clientSessionIds.total.size,
    sampleRoute: cluster.sample.route || null,
    sampleMessage: cluster.sample.message.slice(0, MAX_SAMPLE_MESSAGE),
    sampleStack: cluster.sample.stack ? cluster.sample.stack.slice(0, MAX_SAMPLE_STACK) : null,
  }));

  return {
    clusters: output,
    byPlatform,
    totals: { records, events: expanded, clusters: output.length },
  };
}

const ANSI_RE = new RegExp(
  [
    '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?',
    '\\u001b[P^_X][^\\u001b]*(?:\\u001b\\\\)?',
    '\\u001b\\[[0-?]*[ -/]*[@-~]',
    '\\u009b[0-?]*[ -/]*[@-~]',
    '\\u001b[ -/]*[0-~]',
    '\\u001b',
  ].join('|'),
  'g',
);

const TERMINAL_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
const JSON_UNSAFE_RE = /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

export function escapeJsonOutput(json) {
  return json.replace(JSON_UNSAFE_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function escapeTerminalText(value) {
  return String(value ?? '')
    .replace(ANSI_RE, '')
    .replace(TERMINAL_UNSAFE_RE, (ch) => {
      if (ch === '\n') return '\\n';
      if (ch === '\r') return '\\r';
      if (ch === '\t') return '\\t';
      const code = ch.charCodeAt(0);
      return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
    });
}

export function safeResolveUnder(rootDir, relativeKey) {
  const key = String(relativeKey ?? '');
  if (!key || key.includes('\0') || path.isAbsolute(key) || path.win32.isAbsolute(key)) {
    throw new Error(`非法相对路径: ${escapeTerminalText(key)}`);
  }
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, key);
  const relative = path.relative(root, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`路径越出目录 ${root}: ${escapeTerminalText(key)}`);
  }
  return resolved;
}

export function desktopLogDirCandidates({ platform = process.platform, env = process.env, homedir = os.homedir(), region = 'all' } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  let base;
  if (platform === 'darwin') base = pathApi.join(homedir, 'Library', 'Application Support');
  else if (platform === 'win32') base = env.APPDATA || pathApi.join(homedir, 'AppData', 'Roaming');
  else base = env.XDG_CONFIG_HOME || pathApi.join(homedir, '.config');
  const names = region === 'global' ? ['CindyGlobal', 'Cindy'] : ['Cindy', 'CindyGlobal'];
  return names.map((name) => pathApi.join(base, name, 'logs'));
}

export async function detectDesktopLogDir(options = {}) {
  const exists = options.exists ?? fileExists;
  for (const candidate of desktopLogDirCandidates(options)) {
    if (await exists(candidate)) return candidate;
  }
  return null;
}

export async function pruneOldLocalDays(outDir, pruneDays, now = Date.now()) {
  if (!Number.isInteger(pruneDays) || pruneDays <= 0) return [];
  let entries;
  try {
    entries = await fs.readdir(outDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const cutoff = utcDayStart(now) - (pruneDays - 1) * DAY_MS;
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !DATE_DIR_RE.test(entry.name)) continue;
    const dayMs = Date.parse(`${entry.name}T00:00:00Z`);
    if (!Number.isFinite(dayMs) || formatUtcDate(dayMs) !== entry.name || dayMs >= cutoff) continue;
    const dayDir = safeResolveUnder(outDir, entry.name);
    const children = await fs.readdir(dayDir, { withFileTypes: true });
    if (!children.some((child) => child.isFile() && child.name.endsWith('.meta.json'))) continue;
    if (!children.every((child) => child.isFile() && CACHE_ENTRY_RE.test(child.name))) continue;
    await fs.rm(dayDir, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}

function displayList(values, limit = 3) {
  if (values.length === 0) return '-';
  const head = values.slice(0, limit).join(', ');
  return values.length > limit ? `${head} 等 ${values.length} 个` : head;
}

export function formatTextReport(report) {
  const t = escapeTerminalText;
  const lines = [];
  const { window, filters, byPlatform, totals } = report;
  const windowText = window.fromDate ? `${window.fromDate} → ${window.toDate} (UTC)` : '全部时间';
  const sourceText = report.source.mode === 'sls'
    ? `SLS ${report.source.targets.map((target) => target.region).join(',')}`
    : `本地 ${report.source.files.length} 个文件`;
  lines.push(`Cindy 客户端诊断巡检 · ${t(windowText)} · ${t(sourceText)} · topic ${t(filters.topic)}`);
  lines.push(`事件 ${totals.events}（记录 ${totals.records}）· 桌面 ${byPlatform.desktop.events} / 错误 ${byPlatform.desktop.errors} · 手机 ${byPlatform.mobile.events} / 错误 ${byPlatform.mobile.errors}`
    + (byPlatform.unknown.events ? ` · 未识别 ${byPlatform.unknown.events}` : '')
    + ` · 聚类 ${totals.clusters}`);
  const active = [
    filters.platform !== 'all' && `端=${filters.platform}`,
    filters.region !== 'all' && `区域=${filters.region}`,
    filters.user && `账号=${filters.user}`,
    filters.version && `版本=${filters.version}`,
    filters.uploadCode && `上传码=${filters.uploadCode}`,
    filters.errorsOnly && '仅错误',
  ].filter(Boolean);
  if (active.length > 0) lines.push(`筛选: ${t(active.join(' · '))}`);
  lines.push('');
  if (report.clusters.length === 0) {
    lines.push('窗口内没有匹配的诊断事件。');
  } else {
    lines.push(`Top ${report.clusters.length} 异常:`);
    for (const cluster of report.clusters) {
      lines.push(`${String(cluster.rank).padStart(3)}. [${t(cluster.level)}] ${t(cluster.platform)} · ${t(cluster.category)}/${t(cluster.code)} ×${cluster.count}`
        + `  最近 ${t(cluster.lastSeen ?? '-')}  版本 ${t(displayList(cluster.buildVersions))}  账号 ${cluster.affectedAccounts} 设备 ${cluster.affectedDevices} 会话 ${cluster.affectedSessions}`);
      lines.push(`     ${t(cluster.normalizedMessage || '(空消息)')}`);
      if (cluster.sampleRoute) lines.push(`     route: ${t(cluster.sampleRoute)}`);
      if (cluster.uploadCodes.length > 0) lines.push(`     上传码: ${t(displayList(cluster.uploadCodes))}`);
      if (cluster.sampleStack) lines.push(`     stack: ${t(cluster.sampleStack.split('\n')[0].slice(0, 200))}`);
    }
  }
  lines.push('');
  lines.push(`本机 Desktop 日志目录: ${t(report.desktopLogDir ?? '未找到')}`);
  if (report.source.mode === 'sls') {
    const fetched = report.source.days.filter((day) => day.status === 'fetched').length;
    const cached = report.source.days.length - fetched;
    lines.push(`本地缓存: ${t(report.outDir)}（拉取 ${fetched} 份 · 复用 ${cached} 份${report.prunedDays.length ? ` · 清理 ${report.prunedDays.length} 天` : ''}）`);
  }
  for (const warning of report.warnings) lines.push(`注意: ${t(warning)}`);
  return `${lines.join('\n')}\n`;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  let options;
  try {
    options = parseArgs(argv, { now: now() });
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`${escapeTerminalText(error.message)}\n运行 --help 查看用法\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    stdout.write(`${helpText()}\n`);
    return 0;
  }

  try {
    const topics = options.topic === 'all' ? KNOWN_TOPICS : [options.topic];
    const warnings = [];
    let normalized = [];
    let source;
    let prunedDays = [];
    if (options.offline) {
      const local = await loadLocalRecords({ inputDir: options.inputDir, files: options.files });
      warnings.push(...local.warnings);
      normalized = local.records.map(({ raw, context }) => normalizeRecord(raw, context)).filter(Boolean);
      source = { mode: 'local', files: local.sources };
    } else {
      const targets = resolveSlsTargets(options, deps.loadTargets);
      const credentials = readCredentials(env);
      if (!credentials) {
        stderr.write(`${missingCredentialsMessage()}\n`);
        return 1;
      }
      prunedDays = await pruneOldLocalDays(options.out, options.pruneDays === 0 ? 0 : Math.max(options.pruneDays, options.days), now());
      const ctx = { fetchImpl: deps.fetchImpl ?? globalThis.fetch, sleep: deps.sleep ?? defaultSleep, now };
      const { days, failures } = await syncSlsCache(ctx, {
        targets,
        credentials,
        topics,
        fromMs: options.fromMs,
        toMs: options.toMs,
        outDir: options.out,
        maxPages: options.maxPages,
        timeoutMs: options.timeoutSec * 1000,
      });
      for (const failure of failures) warnings.push(`${failure.region} 拉取失败，本次报告已整体排除该区域（含此前成功的日期）: ${failure.message}`);
      for (const day of days) {
        if (day.truncated) warnings.push(`${day.date} ${day.region} ${day.topic} 超过翻页上限 ${options.maxPages}，结果被截断；可调大 --max-pages`);
        if (day.incomplete) warnings.push(`${day.date} ${day.region} ${day.topic} SLS 返回不完整结果，下次运行会重新拉取`);
        let text = '';
        try {
          text = await fs.readFile(day.file, 'utf8');
        } catch (error) {
          warnings.push(`无法读取缓存 ${day.file}: ${error?.code ?? error?.message}`);
        }
        for (const raw of parseRecordsText(text).records) {
          const event = normalizeRecord(raw, { region: day.region, topic: day.topic });
          if (event) normalized.push(event);
        }
      }
      source = {
        mode: 'sls',
        targets: targets.map(({ region, project, logstore, endpointHost }) => ({ region, project, logstore, endpoint: endpointHost })),
        days: days.map(({ date, region, topic, status, records, truncated, incomplete }) => ({ date, region, topic, status, records, truncated, incomplete })),
        excludedTargets: failures,
      };
    }

    const applyWindow = !options.offline || options.explicitWindow;
    const filterByEventTime = options.offline && options.explicitWindow;
    const filters = {
      platform: options.platform,
      region: options.offline ? options.region : 'all',
      topic: options.topic,
      user: options.user,
      version: options.version,
      uploadCode: options.uploadCode,
      errorsOnly: options.errorsOnly,
      fromMs: filterByEventTime ? options.fromMs : undefined,
      toMs: filterByEventTime ? options.toMs : undefined,
    };
    const result = clusterDiagnosticEvents(normalized, filters);
    const desktopLogDir = options.desktopLogDir
      ?? await detectDesktopLogDir({ platform: deps.platform, env, homedir: deps.homedir, region: options.region, exists: deps.exists });

    const report = {
      schemaVersion: REPORT_SCHEMA_VERSION,
      generatedAt: new Date(now()).toISOString(),
      window: applyWindow
        ? { from: new Date(options.fromMs).toISOString(), to: new Date(options.toMs).toISOString(), fromDate: formatUtcDate(options.fromMs), toDate: formatUtcDate(options.toMs), days: options.days }
        : { from: null, to: null, fromDate: null, toDate: null, days: null },
      filters: {
        platform: options.platform,
        region: options.region,
        topic: options.topic,
        user: options.user,
        version: options.version,
        uploadCode: options.uploadCode,
        errorsOnly: options.errorsOnly,
      },
      source,
      totals: { rawRecords: normalized.length, ...result.totals },
      byPlatform: result.byPlatform,
      clusters: result.clusters.slice(0, options.top),
      desktopLogDir,
      outDir: options.offline ? null : options.out,
      prunedDays,
      warnings,
    };
    stdout.write(options.json ? `${escapeJsonOutput(JSON.stringify(report, null, 2))}\n` : formatTextReport(report));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`pull-client-diagnostics 失败: ${escapeTerminalText(message)}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (invokedDirectly()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`pull-client-diagnostics 失败: ${escapeTerminalText(error?.stack ?? String(error))}\n`);
    process.exitCode = 1;
  });
}
