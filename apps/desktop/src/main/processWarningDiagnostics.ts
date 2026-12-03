/**
 * 主进程 EventEmitter MaxListenersExceededWarning 诊断记录。
 *
 * 目的：在发生监听器泄漏突破默认上限时，于 main 日志的 `process` scope 下记录
 * emitter 类型与脱敏后的调用栈，便于快速定位具体注册点（#14944）。
 *
 * 隐私边界（遵守 docs/dev-rules/log-upload-and-redaction.md）：
 * - 绝不序列化 emitter 实例本身或其任意属性。
 * - 绝不原样透传 warning.message（可能携带动态事件名、路径或第三方文本）。
 * - emitter 类型、事件名与栈帧函数名均走严格标识符白名单；非安全形态回退为固定占位符。
 * - 调用栈由单一 V8 帧解析器校验并拆解结构：在帧位置边界内整段移除 URL query、fragment、
 *   userinfo 与内联/不透明协议载荷，再按路径段脱敏跨平台家目录用户名与敏感键值，最后经
 *   log-upload 红线脱敏器收口。
 */

import os from 'node:os';
import { homeUserName, redact } from './log-upload/redact.js';

export interface MaxListenersWarningLike {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  emitter?: unknown;
  type?: unknown;
  count?: unknown;
}

export interface FormatMaxListenersWarningOptions {
  /** 显式传入用于用户名段脱敏的 home 目录；未传时读取 os.homedir()。 */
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

const MAX_STACK_LINE_LENGTH = 2048;
const MAX_STACK_FRAMES = 12;
const MAX_FRAME_LENGTH = 240;
const MAX_FN_NAME_LENGTH = 120;
const MAX_EVAL_DEPTH = 8;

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
  if (!trimmed || trimmed.length > MAX_FN_NAME_LENGTH || !SAFE_FN_NAME_RE.test(trimmed)) {
    return '<redacted>';
  }
  return redact(trimmed, homeDir);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodeUriComponentSafe(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripQueryAndFragment(
  text: string,
  allowExtendedWinPrefix: boolean,
): { base: string; suffix: string } {
  const searchFrom =
    allowExtendedWinPrefix && (text.startsWith('\\\\?\\') || text.startsWith('//?/')) ? 4 : 0;
  const qIdx = text.indexOf('?', searchFrom);
  const hIdx = text.indexOf('#', searchFrom);
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
    return { base: text.slice(0, qIdx), suffix: '?<redacted:url-query>' };
  }
  if (hIdx !== -1) {
    return { base: text.slice(0, hIdx), suffix: '#<redacted:url-fragment>' };
  }
  return { base: text, suffix: '' };
}

function sanitizePathSegment(segment: string, homeDir?: string): string {
  if (!segment || segment === '<user>') return segment;
  let out = redact(segment, homeDir);
  // 单个路径段内命中敏感键值（如 `token=PRIVATE SPACE`）时收口到段尾，避免空白后的私有值残留。
  const sensitiveIdx = out.indexOf('<redacted:sensitive-field>');
  if (sensitiveIdx !== -1) {
    out = out.slice(0, sensitiveIdx + '<redacted:sensitive-field>'.length);
  }
  const userName = homeUserName(homeDir);
  if (userName && userName.length >= 3) {
    for (const encoded of new Set([encodeURIComponent(userName), encodeRfc3986(userName)])) {
      if (encoded !== userName) {
        out = out.split(encoded).join('<user>');
      }
    }
    if (out.includes('%')) {
      const decoded = decodeUriComponentSafe(out);
      if (decoded !== out && decoded.includes(userName)) {
        out = redact(decoded, homeDir);
      }
    }
  }
  return out;
}

function sanitizePath(pathStr: string, homeDir?: string): string {
  const tokens = pathStr.split(/([/\\])/);
  const segCount = (tokens.length + 1) / 2;

  // 1. 精确按段匹配已知 homeDir（支持自定义非 Users/home 根目录与任意标点/百分号编码用户名）。
  if (homeDir) {
    const homeSegs = homeDir.split(/[/\\]/).filter(Boolean);
    if (homeSegs.length >= 2) {
      const parentSegs = homeSegs.slice(0, -1);
      const homeUser = homeSegs[homeSegs.length - 1];
      const caseInsensitive = WINDOWS_DRIVE_SEGMENT_RE.test(homeSegs[0]);
      const norm = (value: string) => (caseInsensitive ? value.toLowerCase() : value);
      const targetParents = parentSegs.map(norm);
      const targetUser = norm(homeUser);

      for (let s = 0; s <= segCount - homeSegs.length; s++) {
        let parentsMatch = true;
        for (let j = 0; j < targetParents.length; j++) {
          if (norm(tokens[2 * (s + j)]) !== targetParents[j]) {
            parentsMatch = false;
            break;
          }
        }
        if (!parentsMatch) continue;
        const userTokenIdx = 2 * (s + targetParents.length);
        const rawUserSeg = tokens[userTokenIdx];
        if (
          rawUserSeg &&
          (norm(rawUserSeg) === targetUser ||
            norm(decodeUriComponentSafe(rawUserSeg)) === targetUser)
        ) {
          tokens[userTokenIdx] = '<user>';
        }
      }
    }
  }

  // 2. 按段匹配跨平台标准家目录前缀（/Users/<user>、/home/<user>、<drive>:[\/]Users[\/]<user>），
  //    整段替换天然覆盖含空格、撇号、括号、& 及百分号编码的用户名。
  for (let i = 0; i + 2 < tokens.length; i += 2) {
    const seg = tokens[i];
    const nextSeg = tokens[i + 2];
    if (!nextSeg) continue;
    const isPosixHomeParent = i >= 2 && (seg === 'Users' || seg === 'home');
    const isWindowsHomeParent =
      i >= 2 && WINDOWS_DRIVE_SEGMENT_RE.test(tokens[i - 2]) && seg.toLowerCase() === 'users';
    if (isPosixHomeParent || isWindowsHomeParent) {
      tokens[i + 2] = '<user>';
    }
  }

  // 3. 对其余路径段执行红线脱敏与编码用户名收口。
  for (let i = 0; i < tokens.length; i += 2) {
    tokens[i] = sanitizePathSegment(tokens[i], homeDir);
  }

  return tokens.join('');
}

function sanitizeSource(source: string, homeDir?: string): string {
  const schemeMatch = URI_SCHEME_PREFIX_RE.exec(source);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const schemeLower = scheme.toLowerCase();
    const afterColon = source.slice(scheme.length + 1);

    // Windows 盘符路径（如 C:\... / c:/...）按本地路径处理。
    if (scheme.length === 1 && (afterColon.startsWith('/') || afterColon.startsWith('\\'))) {
      const { base, suffix } = stripQueryAndFragment(source, false);
      return `${sanitizePath(base, homeDir)}${suffix}`;
    }

    // 层级 URL（http://、https://、file://、ws:// 等）：先在帧位置边界内整段移除 query/fragment，
    // 再去除 authority 中的 userinfo@ 并按段脱敏路径。
    if (afterColon.startsWith('//')) {
      const rest = afterColon.slice(2);
      const { base, suffix } = stripQueryAndFragment(rest, schemeLower === 'file');
      const slashIdx = base.search(/[/\\]/);
      const rawAuthority = slashIdx === -1 ? base : base.slice(0, slashIdx);
      const rawPath = slashIdx === -1 ? '' : base.slice(slashIdx);

      if (
        schemeLower === 'file' &&
        (rawAuthority === '' || WINDOWS_DRIVE_SEGMENT_RE.test(rawAuthority))
      ) {
        return `${scheme}://${sanitizePath(base, homeDir)}${suffix}`;
      }

      const atIdx = rawAuthority.lastIndexOf('@');
      const cleanAuthority =
        atIdx !== -1
          ? `<redacted:userinfo>@${sanitizePathSegment(rawAuthority.slice(atIdx + 1), homeDir)}`
          : sanitizePathSegment(rawAuthority, homeDir);
      const cleanPath = rawPath ? sanitizePath(rawPath, homeDir) : '';
      return `${scheme}://${cleanAuthority}${cleanPath}${suffix}`;
    }

    // Node 内置模块（如 node:events / node:internal/timers）。
    if (schemeLower === 'node') {
      const { base, suffix } = stripQueryAndFragment(source, false);
      return `${sanitizePath(base, homeDir)}${suffix}`;
    }

    // 其他不透明/内联协议（data:、blob:、javascript:、mailto: 等）整段隐藏载荷。
    return `${schemeLower}:<redacted>`;
  }

  const { base, suffix } = stripQueryAndFragment(source, true);
  // 兜底：若异常帧把 scheme:// 夹在非开头位置，拆开确保 URL userinfo/路径同样被结构化脱敏。
  const embeddedScheme = EMBEDDED_SCHEME_RE.exec(base);
  if (embeddedScheme && embeddedScheme.index > 0) {
    const prefix = sanitizePath(base.slice(0, embeddedScheme.index), homeDir);
    const urlPart = sanitizeSource(base.slice(embeddedScheme.index), homeDir);
    return `${prefix}${urlPart}${suffix}`;
  }

  return `${sanitizePath(base, homeDir)}${suffix}`;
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
