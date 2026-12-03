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

const SAFE_NODE_BUILTIN_RE = /^node:[A-Za-z0-9_./-]{1,120}$/;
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

function stripExtendedWinPrefix(text: string): string {
  return text
    .replace(/^\/+(?=\/\/\?\/|\\\\\?\\)/, '')
    .replace(/^\\\\\?\\(?:UNC\\)?|^\/\/\?\/(?:UNC\/)?/i, '')
    .replace(/^\/(?=[A-Za-z]:[/\\])/, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * 将路径开头的已知 `homeDir` 前缀整体折叠为 `<home>`。
 * 在 `redact()` 之后、`file://` 的 `?`/`#` 截断之前执行：
 * - Windows 盘符路径按大小写不敏感匹配，避免 `D:\CustomHomes\Alice # Smith` 中的 `#`
 *   被误判为 `file://` fragment 或因大小写差异漏匹配；
 * - 即使 `homeDir` 本身包含 `apps/desktop` 或短用户名，也会先整体折叠，不会被误判为代码锚点。
 */
function maskHomeDirPrefix(text: string, homeDir: string | undefined, isFileUrl: boolean): string {
  if (!homeDir) return text;
  const homeSegs = stripExtendedWinPrefix(homeDir).split(/[/\\]+/).filter(Boolean);
  if (homeSegs.length < 2) return text;

  const caseInsensitive = WINDOWS_DRIVE_SEGMENT_RE.test(homeSegs[0]);
  const segPatterns = homeSegs.map((seg, idx) => {
    const alts = new Set<string>([seg]);
    if (idx === homeSegs.length - 1) alts.add('<user>');
    if (isFileUrl) {
      alts.add(encodeURIComponent(seg));
      alts.add(encodeRfc3986(seg));
    }
    return `(?:${Array.from(alts).map(escapeRegExp).join('|')})`;
  });

  const prefixRe = new RegExp(
    `^([/\\\\]?)${segPatterns.join('[/\\\\]+')}(?=[/\\\\]|$)`,
    caseInsensitive ? 'i' : '',
  );
  return text.replace(prefixRe, '$1<home>');
}

function computeAnchorSearchStart(segments: readonly string[]): number {
  let start = 0;
  if (segments[0] === '<home>') {
    start = 1;
  }

  // 跳过跨平台标准家目录前缀（/Users/<user>、/home/<user>、<drive>:/Users/<user>），
  // 防止用户名本身恰好叫 `packages` 或 `node_modules` 时被误判为代码锚点。
  if (segments.length >= 2 && (segments[0] === 'Users' || segments[0] === 'home')) {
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
      localBody = afterPrefix.slice('localhost'.length);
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

  // 先对完整未拆分的本地路径执行红线脱敏：保证跨斜杠引号敏感值（如 token='SECRET/home/alice'）、
  // Authorization 整头以及真实 homeDir 用户名都在拆分或截断前被完整识别。
  const normalized = maskHomeDirPrefix(
    stripExtendedWinPrefix(redact(localBody, homeDir)),
    homeDir,
    isFileUrl,
  );
  const pathPart = isFileUrl ? stripFileUrlQueryAndFragment(normalized) : normalized;

  // 红线扫描在路径主体内命中任意凭证/敏感规则时直接 fail-closed，不保留任何路径片段。
  if (pathPart.includes('<redacted:')) {
    return '<redacted>';
  }

  const segments = pathPart.split(/[/\\]+/).filter(Boolean);
  if (segments.length === 0) return '<redacted>';

  const searchStart = computeAnchorSearchStart(segments);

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

    // Node / Electron 内置模块（严格字符集白名单，杜绝参数/路径注入）。
    if (schemeLower === 'node') {
      if (
        SAFE_NODE_BUILTIN_RE.test(source) &&
        !source.includes('..') &&
        redact(source, homeDir) === source
      ) {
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
