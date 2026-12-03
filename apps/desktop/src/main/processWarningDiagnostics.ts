/**
 * 主进程 EventEmitter MaxListenersExceededWarning 诊断记录。
 *
 * 目的：在发生监听器泄漏突破默认上限时，于 main 日志的 `process` scope 下记录
 * emitter 类型与脱敏后的调用栈，便于快速定位具体注册点（#14944）。
 *
 * 隐私边界（遵守 docs/dev-rules/log-upload-and-redaction.md，采用封闭白名单投影而非黑名单改写）：
 * - 绝不序列化 emitter 实例本身或其任意属性。
 * - 绝不原样透传 warning.message（可能携带动态事件名、路径或第三方文本）。
 * - emitter 类型、事件名与栈帧函数名均走严格标识符白名单；非安全形态回退为固定占位符。
 * - 调用栈由单一 V8 帧解析器校验并只保留最后一个连续真实帧块；帧位置采用封闭白名单投影：
 *   1. 仅放行固定字面量（`native` / `<anonymous>` / `index N`）与严格字符集的 `node:` 内置模块；
 *   2. 所有非 `file:` / `node:` URL（`http:`/`https:`/`ws:`/`data:`/`blob:` 等）直接折叠为
 *      `<scheme>:<redacted>` 或 `<redacted>`，绝不输出任何域名、userinfo、路径、query 或 fragment；
 *   3. 本地路径与 `file://` 路径先整串经红线 `redact()` 检查（命中任何敏感规则即整体回退 `<redacted>`），
 *      再丢弃全部宿主/家目录/工作区前置目录，仅输出已知代码锚点（`<app>/...`、`<repo>/apps/...`、
 *      `<repo>/packages/...`、`<node_modules>/...`）或安全单文件名（`<file>/<basename>`），
 *      每个输出段均须通过严格安全段字符集与红线复检。
 */

import { builtinModules, isBuiltin } from 'node:module';
import os from 'node:os';
import { redact } from './log-upload/redact.js';

export interface MaxListenersWarningLike {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  emitter?: unknown;
  type?: unknown;
  count?: unknown;
}

export interface FormatMaxListenersWarningOptions {
  /** 显式传入用于家目录匹配与红线脱敏的 home 目录；未传时读取 os.homedir()。 */
  homeDir?: string;
}

export interface WarningEmitterLike {
  on(event: 'warning', listener: (warning: unknown) => void): unknown;
  removeListener(event: 'warning', listener: (warning: unknown) => void): unknown;
}

const SAFE_EMITTER_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$/;
const SAFE_EVENT_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const SAFE_FN_NAME_RE =
  /^(?:(?:new|get|set)\s+)?[A-Za-z0-9_$.<>#[\]-]+(?:\s+\[as\s+(?:(?:get|set)\s+)?[A-Za-z0-9_$.<>#[\]-]+\])?$/;
const SENSITIVE_EVENT_KEYWORD_RE =
  /(?:password|passwd|secret|token|api[_-]?key|apikey|credential|authorization|cookie|bearer)/i;
const EMITTER_FROM_MESSAGE_RE = /added to \[([^\]]+)\]/;
const COUNT_FROM_MESSAGE_RE = /\b(\d+)\s+\S+\s+listeners added to \[/;

const V8_AT_PREFIX_RE = /^\s+at\s+(async\s+)?/;
const LINE_COL_SUFFIX_RE = /:(\d+):(\d+)$/;
const INDEX_LOCATION_RE = /^index \d+$/;
const URI_SCHEME_PREFIX_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const EMBEDDED_SCHEME_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_SEGMENT_RE = /^[A-Za-z]:$/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[/\\]/;
const FILE_URL_LOCALHOST_RE = /^localhost(?=[/\\]|$)/i;
const EXTENDED_WIN_PREFIX_RE = /^[/\\]*[/\\]{2}(?:[?.]|%3f)[/\\](?:UNC[/\\])?/i;
const EXTENDED_WIN_UNC_PREFIX_RE = /^[/\\]*[/\\]{2}(?:[?.]|%3f)[/\\]UNC[/\\]/i;
const UNC_BACKSLASH_PREFIX_RE = /^\\\\[^\\/?]/;
const FILE_URL_UNC_SLASH_PREFIX_RE = /^\/{2,}[^/\\?]/;
const LEADING_DRIVE_PREFIX_RE = /^[/\\]+[A-Za-z](?::|%3a)[/\\]/i;
const ENCODED_PATH_SEPARATOR_RE = /%(?:2f|5c)/i;

const SAFE_NODE_BUILTIN_RE = /^node:[A-Za-z0-9_./-]{1,120}$/;
const KNOWN_NODE_BUILTINS = new Set<string>(
  builtinModules.map((name) => (name.startsWith('node:') ? name : `node:${name}`)),
);
/**
 * 封闭白名单：仅放行真实的 Node.js / Electron 内部模块栈帧标识，
 * 拒绝把任意 `node://host/path`、`node:custom/secret` 或 `node:internal/PRIVATE` 当作内置模块输出。
 */
const KNOWN_NODE_INTERNAL_MODULES = new Set<string>([
  'node:internal/abort_controller',
  'node:internal/async_hooks',
  'node:internal/child_process',
  'node:internal/crypto/util',
  'node:internal/dns/promises',
  'node:internal/electron/asar_init',
  'node:internal/errors',
  'node:internal/event_target',
  'node:internal/events/abort_listener',
  'node:internal/fs/promises',
  'node:internal/fs/streams',
  'node:internal/fs/watchers',
  'node:internal/http2/compat',
  'node:internal/http2/core',
  'node:internal/modules/cjs/loader',
  'node:internal/modules/esm/loader',
  'node:internal/modules/esm/module_job',
  'node:internal/modules/esm/resolve',
  'node:internal/modules/esm/translators',
  'node:internal/modules/helpers',
  'node:internal/modules/run_main',
  'node:internal/net',
  'node:internal/process/execution',
  'node:internal/process/per_thread',
  'node:internal/process/promises',
  'node:internal/process/task_queues',
  'node:internal/process/warning',
  'node:internal/readline/interface',
  'node:internal/streams/add-abort-signal',
  'node:internal/streams/compose',
  'node:internal/streams/destroy',
  'node:internal/streams/duplex',
  'node:internal/streams/end-of-stream',
  'node:internal/streams/legacy',
  'node:internal/streams/pipeline',
  'node:internal/streams/readable',
  'node:internal/streams/state',
  'node:internal/streams/transform',
  'node:internal/streams/writable',
  'node:internal/timers',
  'node:internal/tls/common',
  'node:internal/util',
  'node:internal/webstreams/readablestream',
  'node:internal/webstreams/transformstream',
  'node:internal/webstreams/writablestream',
  'node:internal/worker',
  'node:internal/worker/io',
  'node:electron/js2c/asar_bundle',
  'node:electron/js2c/browser_init',
  'node:electron/js2c/node_init',
]);
const SAFE_CODE_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const SAFE_SCOPED_PKG_SEGMENT_RE = /^@?[A-Za-z0-9_.-]{1,80}$/;
const SAFE_STANDALONE_FILENAME_RE = /^[A-Za-z0-9_.-]{1,64}\.(?:[cm]?[jt]sx?|json|node)$/;

const SAFE_NON_FILE_SCHEMES = new Set([
  'http',
  'https',
  'ws',
  'wss',
  'data',
  'blob',
  'javascript',
  'eval',
  'webpack',
  'vite',
]);
const KNOWN_APP_DIRS = new Set(['desktop', 'mobile', 'host']);

const MAX_STACK_LINE_LENGTH = 2048;
const MAX_STACK_FRAMES = 12;
const MAX_FRAME_LENGTH = 240;
const MAX_FN_NAME_LENGTH = 120;
const MAX_EVAL_DEPTH = 8;
const MAX_ANCHOR_TAIL_SEGMENTS = 16;

type ParsedLocation =
  | { kind: 'literal'; text: string }
  | { kind: 'source'; source: string; lineCol: string };

interface ParsedEvalOrigin {
  evalFn: string | null;
  origin: ParsedEvalOrigin | ParsedLocation;
  tail: ParsedLocation | null;
}

type ParsedStackFrame =
  | { kind: 'bare'; isAsync: boolean; location: ParsedLocation }
  | { kind: 'paren'; isAsync: boolean; fnName: string; location: ParsedLocation }
  | { kind: 'eval'; isAsync: boolean; fnName: string; evalOrigin: ParsedEvalOrigin };

function resolveHomeDir(explicit?: string): string | undefined {
  if (explicit !== undefined) return explicit;
  try {
    return os.homedir();
  } catch {
    return undefined;
  }
}

function sanitizeEmitterName(raw: unknown, homeDir?: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'Object') return null;
  if (!SAFE_EMITTER_NAME_RE.test(trimmed)) return null;
  if (SENSITIVE_EVENT_KEYWORD_RE.test(trimmed)) return null;
  if (redact(trimmed, homeDir) !== trimmed) return null;
  return trimmed;
}

function extractEmitterType(warning: MaxListenersWarningLike, homeDir?: string): string {
  const emitter = warning.emitter;
  if (
    emitter !== null &&
    emitter !== undefined &&
    (typeof emitter === 'object' || typeof emitter === 'function')
  ) {
    try {
      const ctorName = (emitter as { constructor?: { name?: unknown } }).constructor?.name;
      const fromCtor = sanitizeEmitterName(ctorName, homeDir);
      if (fromCtor) return fromCtor;
    } catch {
      // Proxy 或已销毁原生对象访问 constructor 失败时回退到 message 解析。
    }
  }
  if (typeof warning.message === 'string') {
    const match = EMITTER_FROM_MESSAGE_RE.exec(warning.message);
    if (match) {
      const fromMsg = sanitizeEmitterName(match[1], homeDir);
      if (fromMsg) return fromMsg;
    }
  }
  return 'UnknownEmitter';
}

function extractEventType(warning: MaxListenersWarningLike, homeDir?: string): string | null {
  if (warning.type === undefined || warning.type === null) return null;
  if (typeof warning.type !== 'string') return '<redacted>';
  const raw = warning.type;
  if (
    !SAFE_EVENT_NAME_RE.test(raw) ||
    SENSITIVE_EVENT_KEYWORD_RE.test(raw) ||
    redact(raw, homeDir) !== raw
  ) {
    return '<redacted>';
  }
  return raw;
}

function extractListenerCount(warning: MaxListenersWarningLike): number | null {
  if (typeof warning.count === 'number' && Number.isFinite(warning.count) && warning.count >= 0) {
    return Math.trunc(warning.count);
  }
  if (typeof warning.message === 'string') {
    const match = COUNT_FROM_MESSAGE_RE.exec(warning.message);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return null;
}

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function splitParenFrame(text: string): { fnName: string; inner: string } | null {
  if (!text.endsWith(')')) return null;

  let depth = 0;
  let balancedOpen = -1;
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === ')') {
      depth++;
    } else if (ch === '(') {
      depth--;
      if (depth === 0) {
        balancedOpen = i;
        break;
      }
    }
  }
  if (balancedOpen > 1 && text[balancedOpen - 1] === ' ') {
    const candidateFn = text.slice(0, balancedOpen - 1);
    if (hasBalancedParens(candidateFn)) {
      return { fnName: candidateFn, inner: text.slice(balancedOpen + 1, -1) };
    }
  }

  const firstOpen = text.indexOf(' (');
  if (firstOpen > 0) {
    return { fnName: text.slice(0, firstOpen), inner: text.slice(firstOpen + 2, -1) };
  }
  return null;
}

function parseLocation(loc: string, allowIndex: boolean): ParsedLocation | null {
  if (!loc) return null;
  if (loc === 'native' || loc === '<anonymous>') {
    return { kind: 'literal', text: loc };
  }
  if (allowIndex && INDEX_LOCATION_RE.test(loc)) {
    return { kind: 'literal', text: loc };
  }
  const match = LINE_COL_SUFFIX_RE.exec(loc);
  if (match && match.index > 0) {
    return { kind: 'source', source: loc.slice(0, match.index), lineCol: match[0] };
  }
  return null;
}

function parseEvalOrigin(inner: string, depth: number): ParsedEvalOrigin | null {
  if (depth >= MAX_EVAL_DEPTH || !inner.startsWith('eval at ')) return null;

  let head = inner;
  let tail: ParsedLocation | null = null;

  const parenCommaIdx = inner.lastIndexOf('), ');
  if (parenCommaIdx > 0) {
    const maybeTail = parseLocation(inner.slice(parenCommaIdx + 3), false);
    if (maybeTail) {
      head = inner.slice(0, parenCommaIdx + 1);
      tail = maybeTail;
    }
  } else if (!inner.endsWith(')')) {
    const commaIdx = inner.lastIndexOf(', ');
    if (commaIdx > 0) {
      const maybeTail = parseLocation(inner.slice(commaIdx + 2), false);
      if (maybeTail) {
        head = inner.slice(0, commaIdx);
        tail = maybeTail;
      }
    }
  }

  const afterEvalAt = head.slice('eval at '.length);
  if (!afterEvalAt) return null;

  if (afterEvalAt.endsWith(')')) {
    const split = splitParenFrame(afterEvalAt);
    if (!split) return null;
    const nested = split.inner.startsWith('eval at ')
      ? parseEvalOrigin(split.inner, depth + 1)
      : parseLocation(split.inner, false);
    if (!nested) return null;
    return { evalFn: split.fnName, origin: nested, tail };
  }

  const bareLoc = parseLocation(afterEvalAt, false);
  if (!bareLoc) return null;
  return { evalFn: null, origin: bareLoc, tail };
}

function parseV8StackFrame(rawLine: string): ParsedStackFrame | null {
  if (rawLine.length === 0 || rawLine.length > MAX_STACK_LINE_LENGTH) return null;
  const prefixMatch = V8_AT_PREFIX_RE.exec(rawLine);
  if (!prefixMatch) return null;

  const isAsync = Boolean(prefixMatch[1]);
  const rest = rawLine
    .slice(prefixMatch[0].length)
    .replace(/[\t\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (!rest) return null;

  if (rest.endsWith(')')) {
    const split = splitParenFrame(rest);
    if (split) {
      if (split.inner.startsWith('eval at ')) {
        const evalOrigin = parseEvalOrigin(split.inner, 0);
        if (evalOrigin) {
          return { kind: 'eval', isAsync, fnName: split.fnName, evalOrigin };
        }
      } else {
        const location = parseLocation(split.inner, true);
        if (location) {
          return { kind: 'paren', isAsync, fnName: split.fnName, location };
        }
      }
    }
  }

  const bareLocation = parseLocation(rest, false);
  if (bareLocation) {
    return { kind: 'bare', isAsync, location: bareLocation };
  }
  return null;
}

function sanitizeFnName(raw: string, homeDir?: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_FN_NAME_LENGTH ||
    !SAFE_FN_NAME_RE.test(trimmed) ||
    redact(trimmed, homeDir) !== trimmed
  ) {
    return '<redacted>';
  }
  return trimmed;
}

function stripFileUrlQueryAndFragment(text: string): string {
  const qIdx = text.indexOf('?');
  const hIdx = text.indexOf('#');
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
    return text.slice(0, qIdx);
  }
  if (hIdx !== -1) {
    return text.slice(0, hIdx);
  }
  return text;
}

function isPathSeparator(ch: string): boolean {
  return ch === '/' || ch === '\\';
}

function safeDecodePercent(segment: string): string {
  if (!segment.includes('%')) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function stripExtendedWinPrefix(text: string): string {
  return text
    .replace(EXTENDED_WIN_PREFIX_RE, '')
    .replace(/^[/\\]+(?=[A-Za-z]:[/\\])/, '');
}

function isExplicitUncPath(rawPath: string, isFileUrl: boolean): boolean {
  if (EXTENDED_WIN_UNC_PREFIX_RE.test(rawPath)) return true;
  if (EXTENDED_WIN_PREFIX_RE.test(rawPath)) return false;
  if (UNC_BACKSLASH_PREFIX_RE.test(rawPath)) return true;
  if (isFileUrl && !LEADING_DRIVE_PREFIX_RE.test(rawPath)) {
    if (/^[/\\]?\\\\[^\\/?]/.test(rawPath) || FILE_URL_UNC_SLASH_PREFIX_RE.test(rawPath)) {
      return true;
    }
  }
  return false;
}

function splitCleanSegments(rawPath: string): string[] {
  return stripExtendedWinPrefix(rawPath)
    .split(/[/\\]+/)
    .filter((seg) => seg.length > 0 && seg !== '.');
}

function isLocalhostUncHome(homeDir: string | undefined): boolean {
  if (!homeDir) return false;
  if (!/^[/\\]{2}[^\\/?]/.test(homeDir) && !EXTENDED_WIN_UNC_PREFIX_RE.test(homeDir)) {
    return false;
  }
  const segs = splitCleanSegments(homeDir);
  return segs.length >= 2 && segs[0].toLowerCase() === 'localhost';
}

function segmentMatchesHome(
  candidate: string,
  expectedVariants: readonly string[],
  isFileUrl: boolean,
): boolean {
  const lower = candidate.toLowerCase();
  if (expectedVariants.includes(lower)) return true;
  if (isFileUrl && candidate.includes('%')) {
    const decodedLower = safeDecodePercent(candidate).toLowerCase();
    if (expectedVariants.includes(decodedLower)) return true;
  }
  return false;
}

/**
 * 将路径开头的已知 `homeDir` 前缀整体折叠为 `<home>`。
 * 在 `redact()` 之后、`file://` 的 `?`/`#` 截断之前执行：
 * - 允许 0/1/2+ 个前导路径分隔符，覆盖 POSIX、盘符、Windows UNC（`\\server\share\...`）、
 *   扩展长路径（`\\?\UNC\...`）与 `file:////server/share/...`；
 * - 逐段按大小写不敏感与安全百分号解码匹配，兼容 `D:\CustomHomes\Alice # Smith` 与
 *   Node `pathToFileURL` 的部分百分号编码，并跳过前导/段间 `.`；
 * - 即使 `homeDir` 本身包含 `apps/desktop`、`packages` 或 `< 3` 字符短用户名，也会先整体折叠，
 *   不会被误判为代码锚点。
 */
function maskHomeDirPrefix(text: string, homeDir: string | undefined, isFileUrl: boolean): string {
  if (!homeDir) return text;
  const rawHomeSegs = splitCleanSegments(homeDir);
  if (rawHomeSegs.length < 2) return text;

  const redactedHome = redact(homeDir, homeDir);
  const redactedHomeSegs = redactedHome.includes('<redacted:')
    ? null
    : splitCleanSegments(redactedHome);
  const useRedactedSegs =
    redactedHomeSegs !== null && redactedHomeSegs.length === rawHomeSegs.length;

  const expectedByIndex = rawHomeSegs.map((seg, idx) => {
    const variants = new Set<string>([seg.toLowerCase()]);
    if (useRedactedSegs) {
      variants.add(redactedHomeSegs[idx].toLowerCase());
    }
    if (idx === rawHomeSegs.length - 1) {
      variants.add('<user>');
    }
    return Array.from(variants);
  });

  let pos = 0;
  while (pos < text.length && isPathSeparator(text[pos])) {
    pos++;
  }

  let matched = 0;
  while (matched < expectedByIndex.length && pos < text.length) {
    let segEnd = pos;
    while (segEnd < text.length && !isPathSeparator(text[segEnd])) {
      segEnd++;
    }
    const rawSeg = text.slice(pos, segEnd);
    if (rawSeg === '.') {
      pos = segEnd;
      while (pos < text.length && isPathSeparator(text[pos])) pos++;
      continue;
    }

    const expected = expectedByIndex[matched];
    if (segmentMatchesHome(rawSeg, expected, isFileUrl)) {
      matched++;
      pos = segEnd;
      if (matched < expectedByIndex.length) {
        while (pos < text.length && isPathSeparator(text[pos])) pos++;
      }
      continue;
    }

    // file:// 路径末段紧跟 ?query 或 #fragment 时，尝试匹配分隔符前的前缀并保留 ?/# 供后续剥离。
    if (isFileUrl && matched === expectedByIndex.length - 1) {
      for (let i = 1; i < rawSeg.length; i++) {
        if (
          (rawSeg[i] === '?' || rawSeg[i] === '#') &&
          segmentMatchesHome(rawSeg.slice(0, i), expected, true)
        ) {
          matched++;
          pos += i;
          break;
        }
      }
      if (matched === expectedByIndex.length) break;
    }

    return text;
  }

  if (matched !== expectedByIndex.length) return text;
  return `<home>${text.slice(pos)}`;
}

function computeAnchorSearchStart(segments: readonly string[], isUnc: boolean): number {
  if (segments[0] === '<home>') {
    return 1;
  }

  let start = 0;
  if (isUnc) {
    // UNC 路径前两段固定为 <server>/<share>，绝不是代码仓库锚点；
    // 若 share 或其下首段为 Users/home（如 \\corp\Users\<user> 或 \\wsl.localhost\Ubuntu\home\<user>），
    // 再跳过对应的用户名段。
    start = Math.min(segments.length, 2);
    if (
      segments.length >= 3 &&
      (segments[1].toLowerCase() === 'users' || segments[1].toLowerCase() === 'home')
    ) {
      start = Math.max(start, 3);
    } else if (
      segments.length >= 4 &&
      (segments[2].toLowerCase() === 'users' || segments[2].toLowerCase() === 'home')
    ) {
      start = Math.max(start, 4);
    }
    return start;
  }

  // 跳过跨平台标准家目录前缀（/Users/<user>、/home/<user>、<drive>:/Users/<user>），
  // 防止用户名本身恰好叫 `packages` 或 `node_modules` 时被误判为代码锚点。
  const firstLower = segments[0].toLowerCase();
  if (segments.length >= 2 && (firstLower === 'users' || firstLower === 'home')) {
    start = Math.max(start, 2);
  } else if (
    segments.length >= 3 &&
    WINDOWS_DRIVE_SEGMENT_RE.test(segments[0]) &&
    segments[1].toLowerCase() === 'users'
  ) {
    start = Math.max(start, 3);
  }

  return start;
}

function isSafeCodeSegment(segment: string, allowScoped: boolean, homeDir?: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false;
  const re = allowScoped ? SAFE_SCOPED_PKG_SEGMENT_RE : SAFE_CODE_SEGMENT_RE;
  if (!re.test(segment)) return false;
  return redact(segment, homeDir) === segment;
}

function isSafeStandaloneFilename(name: string, homeDir?: string): boolean {
  if (!name || name.startsWith('.') || name.includes('..')) return false;
  if (!SAFE_STANDALONE_FILENAME_RE.test(name)) return false;
  return redact(name, homeDir) === name;
}

function sanitizeLocalPath(rawSource: string, isFileUrl: boolean, homeDir?: string): string {
  let localBody: string;
  if (isFileUrl) {
    const afterPrefix = rawSource.slice('file://'.length);
    if (EMBEDDED_SCHEME_RE.test(afterPrefix)) return '<redacted>';
    if (afterPrefix.startsWith('/') || afterPrefix.startsWith('\\')) {
      localBody = afterPrefix;
    } else if (FILE_URL_LOCALHOST_RE.test(afterPrefix)) {
      const afterHost = afterPrefix.slice('localhost'.length);
      localBody =
        isLocalhostUncHome(homeDir) && !LEADING_DRIVE_PREFIX_RE.test(afterHost)
          ? afterPrefix
          : afterHost;
    } else if (WINDOWS_DRIVE_PREFIX_RE.test(afterPrefix)) {
      localBody = afterPrefix;
    } else {
      // 非本机 host/userinfo 的 file:// URL（如 file://user:pass@host/...）直接折叠。
      return 'file:<redacted>';
    }
  } else {
    if (EMBEDDED_SCHEME_RE.test(rawSource)) return '<redacted>';
    localBody = rawSource;
  }

  const isUnc = isExplicitUncPath(localBody, isFileUrl);

  // 先对完整未拆分的本地路径执行红线脱敏：保证跨斜杠引号敏感值（如 token='FAKE_SECRET/home/alice'）、
  // Authorization 整头以及真实 homeDir 用户名都在拆分或截断前被完整识别。
  const normalized = maskHomeDirPrefix(
    stripExtendedWinPrefix(redact(localBody, homeDir)),
    homeDir,
    isFileUrl,
  );
  const pathPart = isFileUrl ? stripFileUrlQueryAndFragment(normalized) : normalized;

  // 红线扫描在路径主体内命中任意凭证/敏感规则，或 file:// 含编码路径分隔符时直接 fail-closed。
  if (pathPart.includes('<redacted:') || (isFileUrl && ENCODED_PATH_SEPARATOR_RE.test(pathPart))) {
    return '<redacted>';
  }

  const segments = pathPart.split(/[/\\]+/).filter(Boolean);
  if (segments.length === 0) return '<redacted>';

  // 含路径穿越段（..）或非前导 `.` 段（含 file:// 百分号编码变体）时 fail-closed，
  // 防止借 `foo/../apps/desktop/Al` 或 `C:/./Users/packages/...` 绕过家目录与标准前缀剥离。
  for (let i = 0; i < segments.length; i++) {
    const decoded = isFileUrl ? safeDecodePercent(segments[i]) : segments[i];
    if (decoded === '..' || (decoded === '.' && i > 0)) {
      return '<redacted>';
    }
  }
  if ((isFileUrl ? safeDecodePercent(segments[0]) : segments[0]) === '.') {
    segments.shift();
    if (segments.length === 0) return '<redacted>';
  }

  const searchStart = computeAnchorSearchStart(segments, isUnc);

  let anchor: { prefix: string; tail: string[]; allowScopedFirst: boolean } | null = null;
  for (let i = searchStart; i < segments.length; i++) {
    const seg = segments[i];
    if ((seg === 'app.asar' || seg === 'app.asar.unpacked') && i + 1 < segments.length) {
      anchor = { prefix: '<app>', tail: segments.slice(i + 1), allowScopedFirst: false };
    } else if (
      seg === 'apps' &&
      i + 2 < segments.length &&
      KNOWN_APP_DIRS.has(segments[i + 1])
    ) {
      anchor = { prefix: '<repo>', tail: segments.slice(i), allowScopedFirst: false };
    } else if (seg === 'packages' && i + 2 < segments.length) {
      anchor = { prefix: '<repo>', tail: segments.slice(i), allowScopedFirst: false };
    } else if (seg === 'node_modules' && i + 1 < segments.length) {
      anchor = { prefix: '<node_modules>', tail: segments.slice(i + 1), allowScopedFirst: true };
    }
  }

  if (anchor) {
    if (
      anchor.tail.length <= MAX_ANCHOR_TAIL_SEGMENTS &&
      anchor.tail.every((seg, idx) =>
        isSafeCodeSegment(seg, idx === 0 && anchor.allowScopedFirst, homeDir),
      )
    ) {
      return `${anchor.prefix}/${anchor.tail.join('/')}`;
    }
    return '<redacted>';
  }

  const basename = segments[segments.length - 1];
  if (isSafeStandaloneFilename(basename, homeDir)) {
    return `<file>/${basename}`;
  }
  return '<redacted>';
}

function isVerifiedNodeBuiltin(source: string): boolean {
  if (
    !source.startsWith('node:') ||
    source.includes('//') ||
    source.includes('..') ||
    !SAFE_NODE_BUILTIN_RE.test(source)
  ) {
    return false;
  }
  if (KNOWN_NODE_BUILTINS.has(source) || KNOWN_NODE_INTERNAL_MODULES.has(source)) {
    return true;
  }
  return typeof isBuiltin === 'function' && isBuiltin(source);
}

function sanitizeSource(source: string, homeDir?: string): string {
  if (source === '<anonymous>') return '<anonymous>';

  const schemeMatch = URI_SCHEME_PREFIX_RE.exec(source);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const schemeLower = scheme.toLowerCase();
    const afterColon = source.slice(scheme.length + 1);

    // Windows 盘符路径（如 C:\... / c:/...）按本地路径投影处理。
    if (scheme.length === 1 && (afterColon.startsWith('/') || afterColon.startsWith('\\'))) {
      return sanitizeLocalPath(source, false, homeDir);
    }

    // Node / Electron 内置模块（封闭白名单：仅放行经 node:module 确认的内置模块与已知内部模块，
    // 拒绝 node://host/path 或任意未确认的 node:... 虚拟路径）。
    if (schemeLower === 'node') {
      if (isVerifiedNodeBuiltin(source) && redact(source, homeDir) === source) {
        return source;
      }
      return '<redacted>';
    }

    // ESM file:// URL 按本地路径投影处理。
    if (schemeLower === 'file' && afterColon.startsWith('//')) {
      return sanitizeLocalPath(source, true, homeDir);
    }

    // 所有网络/内联/第三方协议整段折叠，绝不输出任何域名、路径、query、fragment 或载荷。
    return SAFE_NON_FILE_SCHEMES.has(schemeLower) ? `${schemeLower}:<redacted>` : '<redacted>';
  }

  return sanitizeLocalPath(source, false, homeDir);
}

function formatSanitizedLocation(loc: ParsedLocation, homeDir?: string): string {
  if (loc.kind === 'literal') return loc.text;
  return `${sanitizeSource(loc.source, homeDir)}${loc.lineCol}`;
}

function formatSanitizedEvalOrigin(evalOrigin: ParsedEvalOrigin, homeDir?: string): string {
  const originText =
    'evalFn' in evalOrigin.origin
      ? formatSanitizedEvalOrigin(evalOrigin.origin, homeDir)
      : formatSanitizedLocation(evalOrigin.origin, homeDir);
  const head =
    evalOrigin.evalFn !== null
      ? `eval at ${sanitizeFnName(evalOrigin.evalFn, homeDir)} (${originText})`
      : `eval at ${originText}`;
  if (!evalOrigin.tail) return head;
  return `${head}, ${formatSanitizedLocation(evalOrigin.tail, homeDir)}`;
}

function formatSanitizedStackFrame(frame: ParsedStackFrame, homeDir?: string): string {
  const prefix = frame.isAsync ? 'at async ' : 'at ';
  let formatted: string;
  if (frame.kind === 'bare') {
    formatted = `${prefix}${formatSanitizedLocation(frame.location, homeDir)}`;
  } else if (frame.kind === 'paren') {
    formatted = `${prefix}${sanitizeFnName(frame.fnName, homeDir)} (${formatSanitizedLocation(frame.location, homeDir)})`;
  } else {
    formatted = `${prefix}${sanitizeFnName(frame.fnName, homeDir)} (${formatSanitizedEvalOrigin(frame.evalOrigin, homeDir)})`;
  }
  const bounded =
    formatted.length > MAX_FRAME_LENGTH ? `${formatted.slice(0, MAX_FRAME_LENGTH)}...` : formatted;
  return `  ${bounded}`;
}

function stripWarningHeaderFromStack(
  normalizedStack: string,
  warning: MaxListenersWarningLike,
): string {
  const name = typeof warning.name === 'string' ? warning.name : '';
  const message =
    typeof warning.message === 'string' ? warning.message.replace(/\r\n?/g, '\n') : '';

  let rest = normalizedStack;
  if (name && message) {
    const fullHeader = `${name}: ${message}`;
    if (rest.startsWith(fullHeader)) {
      rest = rest.slice(fullHeader.length);
    }
  } else if (message && rest.startsWith(message)) {
    rest = rest.slice(message.length);
  } else if (name && rest.startsWith(`${name}\n`)) {
    rest = rest.slice(name.length);
  }

  // 若剥离后恰好停在行中，跳到下一行起点。
  if (rest.length > 0 && !rest.startsWith('\n')) {
    const nl = rest.indexOf('\n');
    rest = nl === -1 ? '' : rest.slice(nl + 1);
  }
  return rest;
}

function extractSanitizedStackFrames(warning: MaxListenersWarningLike, homeDir?: string): string[] {
  if (typeof warning.stack !== 'string' || !warning.stack) return [];
  const normalizedStack = warning.stack.replace(/\r\n?/g, '\n');
  const body = stripWarningHeaderFromStack(normalizedStack, warning);
  if (!body) return [];

  // 纵深防御：用同一 V8 帧解析器校验并仅保留最后一个连续真实帧块。
  // 即使 warning.message 在生成 stack 后被删改，夹在多行 message 中的任意
  // "    at ..." 文本也不会穿透到堆栈输出。
  let currentBlock: ParsedStackFrame[] = [];
  let lastBlock: ParsedStackFrame[] = [];
  for (const line of body.split('\n')) {
    const parsed = parseV8StackFrame(line);
    if (parsed) {
      currentBlock.push(parsed);
      lastBlock = currentBlock;
    } else if (currentBlock.length > 0) {
      currentBlock = [];
    }
  }

  return lastBlock
    .slice(0, MAX_STACK_FRAMES)
    .map((frame) => formatSanitizedStackFrame(frame, homeDir));
}

/**
 * 将 `MaxListenersExceededWarning` 格式化为不含用户隐私的诊断摘要；
 * 非 `MaxListenersExceededWarning` 返回 `null`。
 */
export function formatMaxListenersWarning(
  warning: unknown,
  opts?: FormatMaxListenersWarningOptions,
): string | null {
  if (!warning || typeof warning !== 'object') return null;
  const candidate = warning as MaxListenersWarningLike;
  if (candidate.name !== 'MaxListenersExceededWarning') return null;

  const homeDir = resolveHomeDir(opts?.homeDir);
  const emitterType = extractEmitterType(candidate, homeDir);
  const eventType = extractEventType(candidate, homeDir);
  const count = extractListenerCount(candidate);
  const frames = extractSanitizedStackFrames(candidate, homeDir);

  const headerParts = [`MaxListenersExceededWarning emitter=${emitterType}`];
  if (eventType !== null) headerParts.push(`event=${eventType}`);
  if (count !== null) headerParts.push(`count=${count}`);

  if (frames.length === 0) {
    return `${headerParts.join(' ')}\n  stack=<unavailable>`;
  }
  return `${headerParts.join(' ')}\n${frames.join('\n')}`;
}

/**
 * 在目标 EventEmitter（主进程默认 `process`）上注册 `warning` 诊断监听器，
 * 返回幂等的清理函数。
 */
export function installMaxListenersWarningDiagnostics(
  target: WarningEmitterLike,
  onWarning: (formatted: string) => void,
  opts?: FormatMaxListenersWarningOptions,
): () => void {
  const listener = (warning: unknown) => {
    try {
      const formatted = formatMaxListenersWarning(warning, opts);
      if (formatted) onWarning(formatted);
    } catch {
      // 诊断记录失败绝不反过来影响主进程。
    }
  };
  target.on('warning', listener);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    target.removeListener('warning', listener);
  };
}
