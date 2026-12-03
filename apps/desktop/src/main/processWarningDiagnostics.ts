/**
 * 主进程 EventEmitter MaxListenersExceededWarning 诊断记录。
 *
 * 目的：在发生监听器泄漏突破默认上限时，于 main 日志的 `process` scope 下记录
 * emitter 类型与脱敏后的调用栈，便于快速定位具体注册点（#14944）。
 *
 * 隐私边界（遵守 docs/dev-rules/log-upload-and-redaction.md，采用封闭白名单投影而非黑名单改写）：
 * - 绝不序列化 emitter 实例本身或其任意属性，绝不原样透传 warning.message。
 * - emitter 类型、事件名与栈帧函数名均走严格标识符白名单；非安全形态回退为固定占位符。
 * - 调用栈由单一 V8 帧解析器校验并只保留最后一个连续真实帧块；帧位置采用封闭来源投影：
 *   1. 放行固定字面量（`native` / `<anonymous>` / `index N`）与经 `node:module` 核实的 `node:` 内置模块；
 *   2. 所有非 `file:` / `node:` URL 直接折叠为 `<scheme>:<redacted>` 或 `<redacted>`；
 *   3. 本地路径与 `file://` 路径不再从任意文本猜测目录锚点，仅在严格位于当前运行进程的
 *      已验证代码根（打包 `app.asar` / 源码仓库根 / 独立 Host 目录）下时剥离根前缀并投影为
 *      `<app>/...`、`<repo>/...` 或 `<node_modules>/...`，且相对路径须通过子目录白名单、
 *      安全段字符集与红线 `redact()` 复检；一切外部路径（UNC、自定义家目录、第三方插件目录、
 *      虚拟文件名等）统一 fail-closed 折叠为 `<redacted>`。
 */

import fs from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './log-upload/redact.js';

export interface CodeRoot {
  prefix: '<app>' | '<repo>' | '<node_modules>';
  rootDir: string;
}

export interface MaxListenersWarningLike {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  emitter?: unknown;
  type?: unknown;
  count?: unknown;
}

export interface FormatMaxListenersWarningOptions {
  /** 显式传入用于家目录防祖先校验与红线脱敏的 home 目录；未传时读取 os.homedir()。 */
  homeDir?: string;
  /** 显式传入可信代码根目录（供测试隔离不同平台布局）；未传时自动探测当前进程代码根。 */
  codeRoots?: readonly CodeRoot[];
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
const ENCODED_PATH_SEPARATOR_RE = /%(?:2f|5c)/i;

const EXTENDED_WIN_UNC_RE = /^[/\\]{2}[?.][/\\]UNC[/\\](.+)$/i;
const EXTENDED_WIN_DRIVE_RE = /^[/\\]{2}[?.][/\\]([A-Za-z]):[/\\](.*)$/;
const EXTENDED_WIN_DEVICE_RE = /^[/\\]{2}[?.][/\\]/;
const NATIVE_UNC_RE = /^(?:\\\\|\/\/)([^/\\?].*)$/;
const WINDOWS_DRIVE_RE = /^([A-Za-z]):[/\\](.*)$/;
const POSIX_SINGLE_ROOT_RE = /^\/(?!\/)(.+)$/;
const FILE_URL_DRIVE_PATH_RE = /^\/([A-Za-z])(?::|%3a)\/(.*)$/i;
const FILE_URL_LOCALHOST_PREFIX_RE = /^localhost(?=[/\\])/i;

const SAFE_NODE_BUILTIN_RE = /^node:[A-Za-z0-9_./-]{1,120}$/;
const KNOWN_NODE_BUILTINS = new Set<string>(
  builtinModules.map((name) => (name.startsWith('node:') ? name : `node:${name}`)),
);
// 封闭白名单：仅放行真实的 Node.js / Electron 内部模块栈帧，拒绝 node://host/path 或自定义 node: 虚拟来源。
const KNOWN_NODE_INTERNAL_MODULES = new Set<string>([
  'node:internal/abort_controller', 'node:internal/async_hooks', 'node:internal/child_process',
  'node:internal/crypto/util', 'node:internal/dns/promises', 'node:internal/electron/asar_init',
  'node:internal/errors', 'node:internal/event_target', 'node:internal/events/abort_listener',
  'node:internal/fs/promises', 'node:internal/fs/streams', 'node:internal/fs/watchers',
  'node:internal/http2/compat', 'node:internal/http2/core', 'node:internal/modules/cjs/loader',
  'node:internal/modules/esm/loader', 'node:internal/modules/esm/module_job',
  'node:internal/modules/helpers', 'node:internal/modules/run_main', 'node:internal/net',
  'node:internal/process/execution', 'node:internal/process/per_thread',
  'node:internal/process/promises', 'node:internal/process/task_queues',
  'node:internal/process/warning', 'node:internal/readline/interface',
  'node:internal/streams/add-abort-signal', 'node:internal/streams/compose',
  'node:internal/streams/destroy', 'node:internal/streams/duplex',
  'node:internal/streams/end-of-stream', 'node:internal/streams/legacy',
  'node:internal/streams/pipeline', 'node:internal/streams/readable',
  'node:internal/streams/state', 'node:internal/streams/transform',
  'node:internal/streams/writable', 'node:internal/timers', 'node:internal/tls/common',
  'node:internal/util', 'node:internal/webstreams/readablestream',
  'node:internal/webstreams/transformstream', 'node:internal/webstreams/writablestream',
  'node:internal/worker', 'node:internal/worker/io', 'node:electron/js2c/asar_bundle',
  'node:electron/js2c/browser_init', 'node:electron/js2c/node_init',
]);

const SAFE_CODE_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const SAFE_NODE_MODULE_SEGMENT_RE = /^[@A-Za-z0-9_.+-]{1,120}$/;
const SAFE_BUNDLE_FILENAME_RE = /^[A-Za-z0-9_.-]{1,64}\.(?:[cm]?js|node)$/;
const SAFE_NON_FILE_SCHEMES = new Set([
  'http', 'https', 'ws', 'wss', 'data', 'blob', 'javascript', 'eval', 'webpack', 'vite',
]);
const KNOWN_APP_DIRS = new Set(['desktop', 'mobile', 'host']);
const KNOWN_REPO_SUBDIRS = new Set(['src', 'dist', 'lib', '.vite', 'scripts', 'node_modules']);
const KNOWN_APP_SUBDIRS = new Set(['.vite', 'dist', 'src', 'bin', 'node_modules', 'resources']);
const RESERVED_POSIX_TOP_DIRS = new Set([
  'users', 'home', 'tmp', 'var', 'etc', 'usr', 'opt', 'mnt', 'volumes', 'private',
]);

const MAX_STACK_LINE_LENGTH = 2048;
const MAX_STACK_FRAMES = 12;
const MAX_FRAME_LENGTH = 240;
const MAX_FN_NAME_LENGTH = 120;
const MAX_EVAL_DEPTH = 8;
const MAX_REL_SEGMENTS = 16;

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

interface ParsedLocalPath {
  kind: 'posix' | 'drive' | 'unc';
  drive?: string;
  segments: string[];
}

interface CompiledCodeRoot {
  prefix: CodeRoot['prefix'];
  parsed: ParsedLocalPath;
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
  if (!trimmed || trimmed === 'Object' || !SAFE_EMITTER_NAME_RE.test(trimmed)) return null;
  if (SENSITIVE_EVENT_KEYWORD_RE.test(trimmed) || redact(trimmed, homeDir) !== trimmed) return null;
  return trimmed;
}

function extractEmitterType(warning: MaxListenersWarningLike, homeDir?: string): string {
  const emitter = warning.emitter;
  if (emitter !== null && emitter !== undefined && (typeof emitter === 'object' || typeof emitter === 'function')) {
    try {
      const fromCtor = sanitizeEmitterName(
        (emitter as { constructor?: { name?: unknown } }).constructor?.name,
        homeDir,
      );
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
  if (!SAFE_EVENT_NAME_RE.test(raw) || SENSITIVE_EVENT_KEYWORD_RE.test(raw) || redact(raw, homeDir) !== raw) {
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
    else if (text[i] === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function splitParenFrame(text: string): { fnName: string; inner: string } | null {
  if (!text.endsWith(')')) return null;
  let depth = 0;
  let balancedOpen = -1;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === ')') depth++;
    else if (text[i] === '(' && --depth === 0) {
      balancedOpen = i;
      break;
    }
  }
  if (balancedOpen > 1 && text[balancedOpen - 1] === ' ') {
    const candidateFn = text.slice(0, balancedOpen - 1);
    if (hasBalancedParens(candidateFn)) {
      return { fnName: candidateFn, inner: text.slice(balancedOpen + 1, -1) };
    }
  }
  const firstOpen = text.indexOf(' (');
  return firstOpen > 0 ? { fnName: text.slice(0, firstOpen), inner: text.slice(firstOpen + 2, -1) } : null;
}

function parseLocation(loc: string, allowIndex: boolean): ParsedLocation | null {
  if (!loc) return null;
  if (loc === 'native' || loc === '<anonymous>' || (allowIndex && INDEX_LOCATION_RE.test(loc))) {
    return { kind: 'literal', text: loc };
  }
  const match = LINE_COL_SUFFIX_RE.exec(loc);
  return match && match.index > 0 ? { kind: 'source', source: loc.slice(0, match.index), lineCol: match[0] } : null;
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
    return nested ? { evalFn: split.fnName, origin: nested, tail } : null;
  }
  const bareLoc = parseLocation(afterEvalAt, false);
  return bareLoc ? { evalFn: null, origin: bareLoc, tail } : null;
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
        if (evalOrigin) return { kind: 'eval', isAsync, fnName: split.fnName, evalOrigin };
      } else {
        const location = parseLocation(split.inner, true);
        if (location) return { kind: 'paren', isAsync, fnName: split.fnName, location };
      }
    }
  }
  const bareLocation = parseLocation(rest, false);
  return bareLocation ? { kind: 'bare', isAsync, location: bareLocation } : null;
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

function stripQueryAndFragment(text: string): string {
  const qIdx = text.indexOf('?');
  const hIdx = text.indexOf('#');
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) return text.slice(0, qIdx);
  return hIdx !== -1 ? text.slice(0, hIdx) : text;
}

function splitAndValidateSegments(body: string, decodePercent: boolean): string[] | null {
  if (!body || EMBEDDED_SCHEME_RE.test(body)) return null;
  if (decodePercent && ENCODED_PATH_SEPARATOR_RE.test(body)) return null;
  const out: string[] = [];
  for (const part of body.split(/[/\\]+/)) {
    if (!part) continue;
    let seg = part;
    if (decodePercent) {
      try {
        seg = decodeURIComponent(part);
      } catch {
        return null;
      }
    }
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    out.push(seg);
  }
  return out.length > 0 ? out : null;
}

function parseNativePath(rawPath: string): ParsedLocalPath | null {
  if (!rawPath || EMBEDDED_SCHEME_RE.test(rawPath)) return null;
  let m: RegExpExecArray | null;
  if ((m = EXTENDED_WIN_UNC_RE.exec(rawPath))) {
    const segments = splitAndValidateSegments(m[1], false);
    return segments && segments.length >= 2 ? { kind: 'unc', segments } : null;
  }
  if ((m = EXTENDED_WIN_DRIVE_RE.exec(rawPath))) {
    const segments = splitAndValidateSegments(m[2], false);
    return segments ? { kind: 'drive', drive: m[1].toLowerCase(), segments } : null;
  }
  if (EXTENDED_WIN_DEVICE_RE.test(rawPath)) return null;
  if ((m = NATIVE_UNC_RE.exec(rawPath))) {
    const segments = splitAndValidateSegments(m[1], false);
    return segments && segments.length >= 2 ? { kind: 'unc', segments } : null;
  }
  if ((m = WINDOWS_DRIVE_RE.exec(rawPath))) {
    const segments = splitAndValidateSegments(m[2], false);
    return segments ? { kind: 'drive', drive: m[1].toLowerCase(), segments } : null;
  }
  if ((m = POSIX_SINGLE_ROOT_RE.exec(rawPath))) {
    const segments = splitAndValidateSegments(m[1], false);
    return segments ? { kind: 'posix', segments } : null;
  }
  return null;
}

function parseFileUrlCandidates(
  rawSource: string,
): { status: 'non-local' } | { status: 'invalid' } | { status: 'ok'; candidates: ParsedLocalPath[] } {
  const afterPrefix = rawSource.slice('file://'.length);
  // 在 new URL() 规范化前先校验原始路径段，防止 `..` / `%2e%2e` / `%5C` 被规范化吞掉。
  if (!splitAndValidateSegments(stripQueryAndFragment(afterPrefix), true)) {
    // 含非法字符的 userinfo URL（如 file://user:pass@host/...）可能抛 Invalid URL，交由 URL 分类返回 file:<redacted>。
    try {
      const probe = new URL(rawSource);
      if (probe.username || probe.password || probe.port) return { status: 'non-local' };
    } catch {
      return { status: 'non-local' };
    }
    return { status: 'invalid' };
  }

  let url: URL;
  try {
    url = new URL(rawSource);
  } catch {
    return { status: 'non-local' };
  }
  if (url.username || url.password || url.port) return { status: 'non-local' };

  if (url.hostname) {
    const segs = splitAndValidateSegments(url.pathname, true);
    return segs ? { status: 'ok', candidates: [{ kind: 'unc', segments: [url.hostname, ...segs] }] } : { status: 'invalid' };
  }
  if (url.pathname.startsWith('//')) {
    const segs = splitAndValidateSegments(url.pathname.slice(2), true);
    return segs && segs.length >= 2 ? { status: 'ok', candidates: [{ kind: 'unc', segments: segs }] } : { status: 'invalid' };
  }
  const driveMatch = FILE_URL_DRIVE_PATH_RE.exec(url.pathname);
  if (driveMatch) {
    const segs = splitAndValidateSegments(driveMatch[2], true);
    return segs
      ? { status: 'ok', candidates: [{ kind: 'drive', drive: driveMatch[1].toLowerCase(), segments: segs }] }
      : { status: 'invalid' };
  }
  if (url.pathname.startsWith('/')) {
    const segs = splitAndValidateSegments(url.pathname.slice(1), true);
    if (!segs) return { status: 'invalid' };
    const candidates: ParsedLocalPath[] = [{ kind: 'posix', segments: segs }];
    if (FILE_URL_LOCALHOST_PREFIX_RE.test(afterPrefix)) {
      candidates.push({ kind: 'unc', segments: ['localhost', ...segs] });
    }
    return { status: 'ok', candidates };
  }
  return { status: 'invalid' };
}

function segmentsMatch(a: string, b: string, kind: ParsedLocalPath['kind']): boolean {
  if (kind === 'drive' || kind === 'unc' || process.platform === 'win32' || process.platform === 'darwin') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function isSameOrAncestorPath(ancestor: ParsedLocalPath, descendant: ParsedLocalPath): boolean {
  if (ancestor.kind !== descendant.kind) return false;
  if (ancestor.kind === 'drive' && ancestor.drive !== descendant.drive) return false;
  if (ancestor.segments.length > descendant.segments.length) return false;
  return ancestor.segments.every((seg, idx) => segmentsMatch(seg, descendant.segments[idx], ancestor.kind));
}

function isValidCodeRoot(parsed: ParsedLocalPath, parsedHome: ParsedLocalPath | null): boolean {
  if (parsed.kind === 'posix') {
    const first = parsed.segments[0]?.toLowerCase() ?? '';
    if (parsed.segments.length < 1) return false;
    if (parsed.segments.length === 1 && RESERVED_POSIX_TOP_DIRS.has(first)) return false;
    if (parsed.segments.length === 2 && (first === 'users' || first === 'home')) return false;
  } else if (parsed.kind === 'drive') {
    if (parsed.segments.length < 1) return false;
    if (parsed.segments[0].toLowerCase() === 'users' && parsed.segments.length <= 2) return false;
  } else {
    if (parsed.segments.length < 3) return false;
    const share = parsed.segments[1].toLowerCase();
    if (parsed.segments.length === 3 && (share === 'users' || share === 'home')) return false;
  }
  return !(parsedHome && isSameOrAncestorPath(parsed, parsedHome));
}

function tryRealpath(dir: string): string | null {
  try {
    const real = fs.realpathSync(dir);
    return real && real !== dir ? real : null;
  } catch {
    return null;
  }
}

function detectModuleDir(): string | null {
  try {
    if (typeof __dirname === 'string' && __dirname.length > 0) return __dirname;
  } catch {
    // ESM 模式下无 __dirname
  }
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // 忽略非文件模块 URL
  }
  return null;
}

function resolveCompiledCodeRoots(
  explicitRoots: readonly CodeRoot[] | undefined,
  homeDir: string | undefined,
): CompiledCodeRoot[] {
  const parsedHome = homeDir ? parseNativePath(homeDir) : null;
  const compiled: CompiledCodeRoot[] = [];
  const seen = new Set<string>();
  const addParsed = (prefix: CodeRoot['prefix'], parsed: ParsedLocalPath | null) => {
    if (!parsed || !isValidCodeRoot(parsed, parsedHome)) return;
    const key = `${prefix}:${parsed.kind}:${parsed.drive ?? ''}:${parsed.segments.join('/')}`;
    if (seen.has(key)) return;
    seen.add(key);
    compiled.push({ prefix, parsed });
  };

  if (explicitRoots !== undefined) {
    for (const root of explicitRoots) addParsed(root.prefix, parseNativePath(root.rootDir));
  } else {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath;
    if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
      for (const base of [resourcesPath, tryRealpath(resourcesPath)]) {
        const parsed = base ? parseNativePath(base) : null;
        if (!parsed) continue;
        addParsed('<app>', { ...parsed, segments: [...parsed.segments, 'app.asar'] });
        addParsed('<app>', { ...parsed, segments: [...parsed.segments, 'app.asar.unpacked'] });
      }
    }

    const moduleDir = detectModuleDir();
    if (moduleDir) {
      for (const candidateDir of [moduleDir, tryRealpath(moduleDir)]) {
        const parsed = candidateDir ? parseNativePath(candidateDir) : null;
        if (!parsed) continue;

        let asarIdx = -1;
        for (let i = parsed.segments.length - 1; i >= 0; i--) {
          const lower = parsed.segments[i].toLowerCase();
          if (lower === 'app.asar' || lower === 'app.asar.unpacked') {
            asarIdx = i;
            break;
          }
        }
        if (asarIdx >= 0) {
          const baseSegs = parsed.segments.slice(0, asarIdx);
          addParsed('<app>', { ...parsed, segments: [...baseSegs, 'app.asar'] });
          addParsed('<app>', { ...parsed, segments: [...baseSegs, 'app.asar.unpacked'] });
          continue;
        }

        let repoIdx = -1;
        for (let i = parsed.segments.length - 3; i >= 1; i--) {
          if (
            parsed.segments[i] === 'apps' &&
            KNOWN_APP_DIRS.has(parsed.segments[i + 1]) &&
            KNOWN_REPO_SUBDIRS.has(parsed.segments[i + 2])
          ) {
            repoIdx = i;
            break;
          }
        }
        if (repoIdx >= 1) {
          addParsed('<repo>', { ...parsed, segments: parsed.segments.slice(0, repoIdx) });
          continue;
        }

        // 独立打包的 Node Host（如 <installDir>/bin/host.mjs）
        addParsed('<app>', parsed);
        const lastSeg = parsed.segments[parsed.segments.length - 1].toLowerCase();
        if ((lastSeg === 'bin' || lastSeg === 'dist') && parsed.segments.length >= 2) {
          addParsed('<node_modules>', {
            ...parsed,
            segments: [...parsed.segments.slice(0, -1), 'node_modules'],
          });
        }
      }
    }
  }

  compiled.sort((a, b) => b.parsed.segments.length - a.parsed.segments.length);
  return compiled;
}

function isAllowedRelativeTail(prefix: CodeRoot['prefix'], tail: readonly string[]): boolean {
  if (tail.length === 0 || tail.length > MAX_REL_SEGMENTS) return false;
  if (prefix === '<repo>') {
    if (tail[0] === 'apps' && tail.length >= 4 && KNOWN_APP_DIRS.has(tail[1]) && KNOWN_REPO_SUBDIRS.has(tail[2])) {
      return true;
    }
    if (tail[0] === 'packages' && tail.length >= 4 && KNOWN_REPO_SUBDIRS.has(tail[2])) return true;
    return tail[0] === 'node_modules' && tail.length >= 2;
  }
  if (prefix === '<app>') {
    return (KNOWN_APP_SUBDIRS.has(tail[0]) && tail.length >= 2) || (tail.length === 1 && SAFE_BUNDLE_FILENAME_RE.test(tail[0]));
  }
  return tail.length >= 1;
}

function projectLocalCandidates(
  candidates: readonly ParsedLocalPath[],
  compiledRoots: readonly CompiledCodeRoot[],
  homeDir: string | undefined,
): string {
  for (const candidate of candidates) {
    for (const root of compiledRoots) {
      if (candidate.segments.length <= root.parsed.segments.length || !isSameOrAncestorPath(root.parsed, candidate)) {
        continue;
      }
      const tail = candidate.segments.slice(root.parsed.segments.length);
      if (!isAllowedRelativeTail(root.prefix, tail)) continue;

      let inNodeModules = root.prefix === '<node_modules>';
      let valid = true;
      for (const seg of tail) {
        if (seg === 'node_modules') {
          inNodeModules = true;
          continue;
        }
        if (!(inNodeModules ? SAFE_NODE_MODULE_SEGMENT_RE : SAFE_CODE_SEGMENT_RE).test(seg)) {
          valid = false;
          break;
        }
      }
      if (!valid) continue;

      const relPath = tail.join('/');
      if (redact(relPath, homeDir) !== relPath) continue;
      if (root.prefix === '<repo>' && tail[0] === 'node_modules') {
        return `<node_modules>/${tail.slice(1).join('/')}`;
      }
      return `${root.prefix}/${relPath}`;
    }
  }
  return '<redacted>';
}

function isVerifiedNodeBuiltin(source: string): boolean {
  if (!source.startsWith('node:') || source.includes('//') || source.includes('..') || !SAFE_NODE_BUILTIN_RE.test(source)) {
    return false;
  }
  return (
    KNOWN_NODE_BUILTINS.has(source) ||
    KNOWN_NODE_INTERNAL_MODULES.has(source) ||
    (typeof isBuiltin === 'function' && isBuiltin(source))
  );
}

function sanitizeSource(
  source: string,
  compiledRoots: readonly CompiledCodeRoot[],
  homeDir?: string,
): string {
  if (source === '<anonymous>') return '<anonymous>';

  const schemeMatch = URI_SCHEME_PREFIX_RE.exec(source);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const schemeLower = scheme.toLowerCase();
    const afterColon = source.slice(scheme.length + 1);

    if (scheme.length === 1 && (afterColon.startsWith('/') || afterColon.startsWith('\\'))) {
      const parsed = parseNativePath(source);
      return parsed ? projectLocalCandidates([parsed], compiledRoots, homeDir) : '<redacted>';
    }
    if (schemeLower === 'node') {
      return isVerifiedNodeBuiltin(source) && redact(source, homeDir) === source ? source : '<redacted>';
    }
    if (schemeLower === 'file' && afterColon.startsWith('//')) {
      const parsed = parseFileUrlCandidates(source);
      if (parsed.status === 'non-local') return 'file:<redacted>';
      if (parsed.status === 'invalid') return '<redacted>';
      return projectLocalCandidates(parsed.candidates, compiledRoots, homeDir);
    }
    return SAFE_NON_FILE_SCHEMES.has(schemeLower) ? `${schemeLower}:<redacted>` : '<redacted>';
  }

  const parsed = parseNativePath(source);
  return parsed ? projectLocalCandidates([parsed], compiledRoots, homeDir) : '<redacted>';
}

function formatSanitizedLocation(
  loc: ParsedLocation,
  compiledRoots: readonly CompiledCodeRoot[],
  homeDir?: string,
): string {
  return loc.kind === 'literal' ? loc.text : `${sanitizeSource(loc.source, compiledRoots, homeDir)}${loc.lineCol}`;
}

function formatSanitizedEvalOrigin(
  evalOrigin: ParsedEvalOrigin,
  compiledRoots: readonly CompiledCodeRoot[],
  homeDir?: string,
): string {
  const originText =
    'evalFn' in evalOrigin.origin
      ? formatSanitizedEvalOrigin(evalOrigin.origin, compiledRoots, homeDir)
      : formatSanitizedLocation(evalOrigin.origin, compiledRoots, homeDir);
  const head =
    evalOrigin.evalFn !== null
      ? `eval at ${sanitizeFnName(evalOrigin.evalFn, homeDir)} (${originText})`
      : `eval at ${originText}`;
  return evalOrigin.tail ? `${head}, ${formatSanitizedLocation(evalOrigin.tail, compiledRoots, homeDir)}` : head;
}

function formatSanitizedStackFrame(
  frame: ParsedStackFrame,
  compiledRoots: readonly CompiledCodeRoot[],
  homeDir?: string,
): string {
  const prefix = frame.isAsync ? 'at async ' : 'at ';
  const formatted =
    frame.kind === 'bare'
      ? `${prefix}${formatSanitizedLocation(frame.location, compiledRoots, homeDir)}`
      : frame.kind === 'paren'
        ? `${prefix}${sanitizeFnName(frame.fnName, homeDir)} (${formatSanitizedLocation(frame.location, compiledRoots, homeDir)})`
        : `${prefix}${sanitizeFnName(frame.fnName, homeDir)} (${formatSanitizedEvalOrigin(frame.evalOrigin, compiledRoots, homeDir)})`;
  const bounded = formatted.length > MAX_FRAME_LENGTH ? `${formatted.slice(0, MAX_FRAME_LENGTH)}...` : formatted;
  return `  ${bounded}`;
}

function stripWarningHeaderFromStack(normalizedStack: string, warning: MaxListenersWarningLike): string {
  const name = typeof warning.name === 'string' ? warning.name : '';
  const message = typeof warning.message === 'string' ? warning.message.replace(/\r\n?/g, '\n') : '';
  let rest = normalizedStack;
  if (name && message) {
    const fullHeader = `${name}: ${message}`;
    if (rest.startsWith(fullHeader)) rest = rest.slice(fullHeader.length);
  } else if (message && rest.startsWith(message)) {
    rest = rest.slice(message.length);
  } else if (name && rest.startsWith(`${name}\n`)) {
    rest = rest.slice(name.length);
  }
  if (rest.length > 0 && !rest.startsWith('\n')) {
    const nl = rest.indexOf('\n');
    rest = nl === -1 ? '' : rest.slice(nl + 1);
  }
  return rest;
}

function extractSanitizedStackFrames(
  warning: MaxListenersWarningLike,
  compiledRoots: readonly CompiledCodeRoot[],
  homeDir?: string,
): string[] {
  if (typeof warning.stack !== 'string' || !warning.stack) return [];
  const body = stripWarningHeaderFromStack(warning.stack.replace(/\r\n?/g, '\n'), warning);
  if (!body) return [];

  // 纵深防御：用同一 V8 帧解析器校验并仅保留最后一个连续真实帧块，防止多行 message 中伪造 "at ..." 穿透。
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
  return lastBlock.slice(0, MAX_STACK_FRAMES).map((frame) => formatSanitizedStackFrame(frame, compiledRoots, homeDir));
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
  const compiledRoots = resolveCompiledCodeRoots(opts?.codeRoots, homeDir);
  const emitterType = extractEmitterType(candidate, homeDir);
  const eventType = extractEventType(candidate, homeDir);
  const count = extractListenerCount(candidate);
  const frames = extractSanitizedStackFrames(candidate, compiledRoots, homeDir);

  const headerParts = [`MaxListenersExceededWarning emitter=${emitterType}`];
  if (eventType !== null) headerParts.push(`event=${eventType}`);
  if (count !== null) headerParts.push(`count=${count}`);

  return frames.length === 0
    ? `${headerParts.join(' ')}\n  stack=<unavailable>`
    : `${headerParts.join(' ')}\n${frames.join('\n')}`;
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
