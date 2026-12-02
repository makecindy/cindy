/**
 * 主进程 EventEmitter MaxListenersExceededWarning 诊断记录。
 *
 * 目的：在发生监听器泄漏突破默认上限时，于 main 日志的 `process` scope 下记录
 * emitter 类型与脱敏后的调用栈，便于快速定位具体注册点（#14944）。
 *
 * 隐私边界（遵守 docs/dev-rules/log-upload-and-redaction.md）：
 * - 绝不序列化 emitter 实例本身或其任意属性。
 * - 绝不原样透传 warning.message（可能携带动态事件名、路径或第三方文本）。
 * - emitter 类型与事件名均走严格标识符白名单；非安全形态回退为固定占位符。
 * - 调用栈仅保留 `at ` 堆栈帧，且经 log-upload 红线脱敏器与跨平台家目录用户名段清洗。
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
const SENSITIVE_EVENT_KEYWORD_RE =
  /(?:password|passwd|secret|token|api[_-]?key|apikey|credential|authorization|cookie|bearer)/i;
const EMITTER_FROM_MESSAGE_RE = /added to \[([^\]]+)\]/;
const COUNT_FROM_MESSAGE_RE = /\b(\d+)\s+\S+\s+listeners added to \[/;
// 在 redact() 之前完整清理家目录用户名段（含带空格 / URL 编码的用户名以及大小写 Windows 路径）。
// redact.ts 的 home-user-segment 在空白处停止，若先跑 redact() 会把 "C:\Users\John Smith\" 改成
// "C:\Users\<user> Smith\"，导致后续完整用户名替换失配并把姓氏残留进 process 日志。
const HOME_USER_DIR_SEGMENT_RE =
  /(\/Users\/|\/home\/|[A-Za-z]:[\\/][Uu][Ss][Ee][Rr][Ss][\\/])([^/\\:*?"<>|(),;\r\n]+)(?=[/\\])/g;
// 两组字符集完全不相交的纯字母数字临时哨兵：在 redact() 前临时占位家目录用户名段，
// 既不引入 `<` / `>` / 空白（避免截断 redact.ts 的 url-query-value 等规则），
// 也能保证至少一个候选绝不包含任意 ≥3 字符的真实用户名。
const HOME_USER_MASK_CANDIDATES = ['v7f9a3e2c1', 'm4b6d8q5z0'] as const;
const V8_AT_PREFIX_RE = /^\s+at\s+(?:async\s+)?/;
const V8_PAREN_LOCATION_RE = /^(?:.+:\d+:\d+|native|<anonymous>|index \d+)$/;
const V8_BARE_LOCATION_RE = /^(?:.+:\d+:\d+|native|<anonymous>)$/;

const MAX_STACK_LINE_LENGTH = 2048;
const MAX_STACK_FRAMES = 12;
const MAX_FRAME_LENGTH = 240;

function isV8StackFrame(line: string): boolean {
  if (line.length === 0 || line.length > MAX_STACK_LINE_LENGTH) return false;
  const prefixMatch = V8_AT_PREFIX_RE.exec(line);
  if (!prefixMatch) return false;
  const rest = line.slice(prefixMatch[0].length);
  if (!rest) return false;

  if (rest.endsWith(')')) {
    const openIdx = rest.lastIndexOf(' (');
    if (openIdx > 0 && V8_PAREN_LOCATION_RE.test(rest.slice(openIdx + 2, -1))) {
      return true;
    }
    if (rest.indexOf(' (eval at ') > 0) {
      return true;
    }
  }

  return V8_BARE_LOCATION_RE.test(rest);
}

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
  if (emitter !== null && emitter !== undefined && (typeof emitter === 'object' || typeof emitter === 'function')) {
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

function pickHomeUserMaskToken(text: string, userName: string | null): string {
  for (let i = 0; ; i++) {
    const base = HOME_USER_MASK_CANDIDATES[i % HOME_USER_MASK_CANDIDATES.length];
    const token = i < HOME_USER_MASK_CANDIDATES.length ? base : `${base}${i}`;
    if (userName && userName.length >= 3 && token.includes(userName)) continue;
    if (!text.includes(token)) return token;
  }
}

function sanitizeStackFrame(rawLine: string, homeDir?: string): string {
  // 去掉控制字符并规整为单行，防止伪造换行/记录头。
  const compact = rawLine.replace(/[\r\t]+/g, ' ').trim();
  const userName = homeUserName(homeDir);
  const maskToken = pickHomeUserMaskToken(compact, userName);
  // 1. 先用纯字母数字临时哨兵替换标准家目录路径段（完整覆盖含空格/URL 编码用户名与大小写 Windows 路径），
  //    绝不在 redact() 前插入 `<user>` 或做全文用户名替换，防止截断 url-query-value / 破坏 ?token=... 匹配。
  const homeSegmentMasked = compact.replace(HOME_USER_DIR_SEGMENT_RE, `$1${maskToken}`);
  // 2. 再跑 log-upload 红线脱敏器（按原序抹凭证/敏感字段/URL query/邮箱/家目录/全文 homeUserName）。
  let redacted = redact(homeSegmentMasked, homeDir).split(maskToken).join('<user>');
  // 3. 在敏感字段脱敏后再替换 URL 编码形态的 homeUserName（覆盖非 Users 自定义家目录的 file:// 路径）。
  if (userName && userName.length >= 3) {
    const encoded = encodeURIComponent(userName);
    if (encoded !== userName) {
      redacted = redacted.split(encoded).join('<user>');
    }
  }
  const bounded =
    redacted.length > MAX_FRAME_LENGTH ? `${redacted.slice(0, MAX_FRAME_LENGTH)}...` : redacted;
  return `  ${bounded}`;
}

function stripWarningHeaderFromStack(
  normalizedStack: string,
  warning: MaxListenersWarningLike,
): string {
  const name = typeof warning.name === 'string' ? warning.name : '';
  const message =
    typeof warning.message === 'string' ? warning.message.replace(/\r\n/g, '\n') : '';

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
  const normalizedStack = warning.stack.replace(/\r\n/g, '\n');
  const body = stripWarningHeaderFromStack(normalizedStack, warning);
  if (!body) return [];

  // 纵深防御：先按 V8 帧位置语法过滤，再仅保留最后一个连续真实帧块。
  // 即使 warning.message 在生成 stack 后被删改，夹在多行 message 中的任意
  // "    at ..." 文本也不会穿透到堆栈输出。
  let currentBlock: string[] = [];
  let lastBlock: string[] = [];
  for (const line of body.split('\n')) {
    if (isV8StackFrame(line)) {
      currentBlock.push(line);
      lastBlock = currentBlock;
    } else if (currentBlock.length > 0) {
      currentBlock = [];
    }
  }

  return lastBlock.slice(0, MAX_STACK_FRAMES).map((frame) => sanitizeStackFrame(frame, homeDir));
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
