/** 远程事件落库和广播前还原文件引用；不改 Agent 的原生会话或执行权限。 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';

import { mapJsonPathText, pathTextContext, type ExecutorWorkspace, type PathTextContext } from '../executor/workspace';

// 文件链接仍按 Markdown 分隔符与中文标点取路径；其它 URL 的括号、IPv6 方括号等属于地址，不能当成本机路径正文。
const FILE_URL_SCHEMES = new Set(['file', 'xdt-file', 'xdt-audio', 'xdt-image']);
const FILE_URL_BODY = /[^\s\x60"'<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]+/y;
const OTHER_URL_BODY = /[^\s\x60"'<>]+/y;
/** Markdown 链接 `[名称](file:///绝对路径)` 与 `[名称](xdt-file:///绝对路径)` 开头；支持前导水平空白。 */
const MARKDOWN_FILE_LINK_OPEN = /\]\(([ \t]*(?:file:\/\/|xdt-(?:file|image):\/\/\/))/gi;
const FILE_URL_SCHEME = /^(?:file|xdt-(?:file|audio|image)):\/\//i;
const BARE_URL_LINE_STOP = /[\r\n\x60"'<>]/;
const BARE_URL_STOP = /[\s\x60"'<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]/;
const BARE_URL_STOP_G = /[\s\x60"'<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]/g;
const URL_END_G = /[\s\x60"'<>()[\]{}]/g;
const PATH_END_G = /[\s\x60"'<>()[\]{};|&]/g;
const FILE_URL_PREFIX_BEFORE_PATH = /(?:file|xdt-(?:file|audio|image)):\/\/(?:localhost)?\/*$/i;

/**
 * 扫描 Markdown 链接 `](...)` 内容直到匹配的闭合 `)`；支持路径中的成对括号，并跳过空白后的引号标题
 * (`"..."` / `'...'`) 内的括号。遇到换行或串尾仍未闭合时返回 -1。
 */
function findMarkdownLinkEnd(text: string, contentStart: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let index = contentStart; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\r' || ch === '\n') return -1;
    if (quote) {
      if (ch === '\\' && index + 1 < text.length) {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && index > contentStart && /[ \t]/.test(text[index - 1])) {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return -1;
}

function mappedAlias(remote: string, workspace: ExecutorWorkspace): string | null {
  const local = workspace.mapAlias(remote);
  return local === remote ? null : local;
}

/**
 * 文件 URL 指向的影子路径还原成本机路径，不是影子路径时返回 null。不能用本机平台的 fileURLToPath
 * 解析另一台电脑的 Windows/POSIX URL。Agent 会把绝对路径直接接在 `file:///` 后写成 `file:////Users/…`
 * (执行电脑是 Windows 时，工具输出里的 `file:///C:/…` 投影成影子路径后也是这个形态)；多出的前导斜杠
 * 只有去掉后命中影子目录才按同一路径还原，带主机名或未命中影子目录的 UNC 路径保持原样。
 */
function localPathOfFileUrl(url: URL, workspace: ExecutorWorkspace): string | null {
  const pathname = decodeURIComponent(url.pathname);
  if (url.hostname) return mappedAlias('//' + url.hostname + pathname, workspace);
  const remote = pathname.replace(/^\/(?=[A-Za-z]:[\\/])/, '');
  const local = mappedAlias(remote, workspace);
  if (local !== null || !/^[\\/]{2}/.test(remote)) return local;
  return mappedAlias(remote.replace(/^[\\/]+(?=[A-Za-z]:[\\/])/, '').replace(/^[\\/]{2,}/, '/'), workspace);
}

/** `file://` 与影子目录前缀之间的斜杠数：盘符前一个，以及 Agent 多写的(`file:////Users/…`)；UNC 前缀自带 `//`。 */
function fileUrlPathLead(afterScheme: string, target: string, windows: boolean): number {
  if (target.startsWith('//')) return 0;
  const slashes = /^[\\/]*/.exec(afterScheme)![0].length;
  return Math.max(0, slashes - (windows ? 0 : 1));
}

function fileUrlExistsLocally(urlValue: string, workspace: ExecutorWorkspace): boolean {
  try {
    const url = new URL(urlValue);
    if (url.protocol !== 'file:' && url.protocol !== 'xdt-file:' && url.protocol !== 'xdt-image:') return false;
    const local = localPathOfFileUrl(url, workspace);
    return local !== null && fs.existsSync(local);
  } catch {
    return false;
  }
}

/** 分离 Markdown 链接目标与尾部空白 / 三种合法标题定界形式（`"..."`、`'...'`、`(...)`）。 */
function splitMarkdownLinkTarget(raw: string, workspace: ExecutorWorkspace): { target: string; suffix: string } {
  // 逆向扫描尾部空白与括号标题，避免 `[ \t]+$` 在长水平空白上二次方回溯。
  let trimmedLen = raw.length;
  while (trimmedLen > 0 && (raw[trimmedLen - 1] === ' ' || raw[trimmedLen - 1] === '\t')) trimmedLen -= 1;
  const trimmedEnd = raw.slice(0, trimmedLen);
  const trailingSpace = raw.slice(trimmedLen);
  const lastChar = trimmedEnd.at(-1);
  if (lastChar === '"' || lastChar === "'") {
    for (let index = trimmedEnd.length - 2; index > 0; index -= 1) {
      if (trimmedEnd[index] !== lastChar) continue;
      let slashes = 0;
      for (let back = index - 1; back >= 0 && trimmedEnd[back] === '\\'; back -= 1) slashes += 1;
      if (slashes % 2 === 1) continue;
      if (/[ \t]/.test(trimmedEnd[index - 1])) {
        let sep = index - 1;
        while (sep > 0 && /[ \t]/.test(trimmedEnd[sep - 1])) sep -= 1;
        return { target: trimmedEnd.slice(0, sep), suffix: trimmedEnd.slice(sep) + trailingSpace };
      }
      break;
    }
  }
  if (lastChar === ')') {
    const open = trimmedEnd.lastIndexOf('(');
    if (open > 0
      && (trimmedEnd[open - 1] === ' ' || trimmedEnd[open - 1] === '\t')
      && trimmedEnd.indexOf(')', open + 1) === trimmedEnd.length - 1
      && !/[\r\n]/.test(trimmedEnd.slice(open + 1, -1))
      && !fileUrlExistsLocally(trimmedEnd.replace(/\s/g, encodeURIComponent), workspace)) {
      let sep = open - 1;
      while (sep > 0 && (trimmedEnd[sep - 1] === ' ' || trimmedEnd[sep - 1] === '\t')) sep -= 1;
      return { target: trimmedEnd.slice(0, sep), suffix: trimmedEnd.slice(sep) + trailingSpace };
    }
  }
  return { target: trimmedEnd, suffix: trailingSpace };
}

function replaceMarkdownFileLinks(value: string, workspace: ExecutorWorkspace): string {
  if (!value.includes('](')) return value;
  let result = '';
  let last = 0;
  for (const match of value.matchAll(MARKDOWN_FILE_LINK_OPEN)) {
    const start = match.index!;
    if (start < last) continue;
    const contentStart = start + 2;
    const close = findMarkdownLinkEnd(value, contentStart);
    if (close < 0) continue;
    const raw = value.slice(contentStart, close);
    const body = raw.replace(/^[ \t]+/, '');
    const leading = raw.slice(0, raw.length - body.length);
    const { target, suffix } = splitMarkdownLinkTarget(body, workspace);
    const encoded = target.replace(/\s/g, encodeURIComponent);
    const local = localFileUrl(encoded, workspace);
    if (local === encoded) continue;
    // Markdown 链接目标里的括号需要编码，避免本机目录或文件名带括号时提前闭合链接。
    const safe = local.replace(/\(/g, '%28').replace(/\)/g, '%29');
    result += value.slice(last, start) + '](' + leading + safe + suffix + ')';
    last = close + 1;
  }
  return last === 0 ? value : result + value.slice(last);
}
const TEXT_BOUNDARIES = new Set(['tool_use', 'tool_result', 'tool_result_full', 'interaction_request', 'done', 'error', 'compact_boundary']);
const IDENTITY_FIELDS = new Set(['id', 'toolUseId', 'toolUseIds', 'agentMessageId', 'taskId', 'parentToolUseId', 'turnId', 'requestId', 'blockId', 'sessionId', 'sdkSessionId', 'toolName', 'lastToolName', 'model', 'providerId']);

interface DelimitedAliasPrefix { target: string; windows: boolean }
const delimitedAliasCache = new WeakMap<readonly string[], DelimitedAliasPrefix[]>();

function delimitedAliasPrefixes(workspace: ExecutorWorkspace): DelimitedAliasPrefix[] {
  const aliases = workspace.agentPathPrefixes();
  let cached = delimitedAliasCache.get(aliases);
  if (cached) return cached;
  cached = aliases
    .filter((alias) => BARE_URL_STOP.test(alias))
    .map((alias) => {
      const forward = alias.replace(/\\/g, '/').replace(/\/+$/, '');
      const windows = /^[A-Za-z]:|^\/\//.test(forward);
      return { target: windows ? forward.toLowerCase() : forward, windows };
    });
  delimitedAliasCache.set(aliases, cached);
  return cached;
}

/** 裸 `file://` URL 命中含空格或标点的影子目录前缀(如 `Application Support` 或中文括号目录)时，补全完整路径段。 */
function extendDelimitedFileUrl(
  value: string, start: number, raw: string, workspace: ExecutorWorkspace,
): { raw: string; mapped: string } | null {
  const scheme = /^(?:file:\/\/(?:localhost)?|xdt-(?:file|image):\/\/)/i.exec(raw);
  if (!scheme) return null;
  const delimited = delimitedAliasPrefixes(workspace);
  if (!delimited.length) return null;
  const restStart = start + scheme[0].length;
  const afterScheme = value.slice(restStart);
  for (const { target, windows } of delimited) {
    const lead = fileUrlPathLead(afterScheme, target, windows);
    const candidate = afterScheme.slice(lead, lead + target.length).replace(/\\/g, '/');
    const compared = windows ? candidate.toLowerCase() : candidate;
    if (compared !== target) continue;
    let end = lead + target.length;
    const next = afterScheme[end];
    if (next !== undefined && next !== '/' && next !== '\\' && next !== '?' && next !== '#' && !BARE_URL_STOP.test(next)) continue;
    while (end < afterScheme.length && !BARE_URL_STOP.test(afterScheme[end])) end += 1;
    const full = value.slice(start, restStart + end);
    const encoded = full.replace(/\s/g, encodeURIComponent);
    const mapped = localFileUrl(encoded, workspace);
    if (mapped !== encoded) return { raw: full, mapped };
  }
  return null;
}

function localFileUrl(value: string, workspace: ExecutorWorkspace): string {
  try {
    const url = new URL(value);
    if (url.protocol === 'file:') {
      const local = localPathOfFileUrl(url, workspace);
      if (local === null) return value;
      const result = pathToFileURL(local);
      result.search = url.search;
      result.hash = url.hash;
      return result.href;
    }
    if ((url.protocol === 'xdt-file:' || url.protocol === 'xdt-image:') && !url.hostname && !url.searchParams.has('path')) {
      // 无 host 形态由出站收集器按本机路径读盘；括号也要编码，否则会提前闭合 Markdown 链接。
      const local = localPathOfFileUrl(url, workspace);
      if (local === null) return value;
      return url.protocol + pathToFileURL(local).href.slice('file:'.length).replace(/\(/g, '%28').replace(/\)/g, '%29');
    }
    if (url.protocol === 'xdt-file:' || url.protocol === 'xdt-audio:') {
      const remote = url.searchParams.get('path');
      if (!remote) return value;
      const local = workspace.mapAlias(remote);
      if (local === remote) return value;
      url.searchParams.set('path', local);
      return url.href;
    }
  } catch { /* 普通文本和无法解析的 URL 保持既有行为。 */ }
  return value;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUrlSchemeChar(code: number): boolean {
  return isAsciiLetter(code)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2b /* + */
    || code === 0x2d /* - */
    || code === 0x2e /* . */;
}

/**
 * 以 `://` 为锚点线性扫描下一个 URL：避免 `[a-z][a-z0-9+.-]*://` 在大段 Base64（ASCII 文本编码后几乎
 * 不含 `/`）或长标识符上从每个字符位置重复向右扫描导致 O(N²) 阻塞主进程。
 * 匹配边界与原两分支 URL 正则等价：文件链接按 Markdown 分隔符与中文标点截断，其它 URL 保留括号等字符。
 */
function nextUrlMatch(value: string, from: number): { start: number; raw: string; fileScheme: boolean } | null {
  for (let searchFrom = from; ;) {
    const sep = value.indexOf('://', searchFrom);
    if (sep < 0) return null;
    // `:` 不是 scheme 字符，向左扫描不超过 searchFrom，整串最坏只扫一遍。
    let runStart = sep;
    while (runStart > searchFrom && isUrlSchemeChar(value.charCodeAt(runStart - 1))) runStart -= 1;
    let start = runStart;
    while (start < sep && !isAsciiLetter(value.charCodeAt(start))) start += 1;
    const bodyStart = sep + 3;
    if (start < sep && bodyStart < value.length) {
      const fileScheme = sep - start <= 9 && FILE_URL_SCHEMES.has(value.slice(start, sep).toLowerCase());
      let body: RegExpExecArray | null = null;
      if (fileScheme) {
        FILE_URL_BODY.lastIndex = bodyStart;
        body = FILE_URL_BODY.exec(value);
      }
      if (!body) {
        OTHER_URL_BODY.lastIndex = bodyStart;
        body = OTHER_URL_BODY.exec(value);
      }
      if (body) {
        return { start, raw: value.slice(start, bodyStart + body[0].length), fileScheme };
      }
    }
    searchFrom = bodyStart;
  }
}

/** 事件正文与 MCP 文本入参共用的还原；URL、JSON 转义和源码分隔符沿用同一判据。 */
export function localText(value: string, workspace: ExecutorWorkspace, context: PathTextContext = 'text'): string {
  // 先处理 JSON 字符串，保留 Windows 转义、正文格式和非字符串字节。
  if (/^\s*[{["]/.test(value)) {
    try {
      return mapJsonPathText(value, (decoded, context) => {
        const local = workspace.mapAlias(decoded);
        const complete = context === 'path' || ((context === 'untyped' || context === 'ambiguous-path')
          && local !== decoded && fs.existsSync(local));
        return localText(complete ? local : decoded, workspace, context);
      });
    } catch { /* 非 JSON 按文件引用投影。 */ }
  }
  // 尖括号链接是明确的完整路径。代码段也可能是命令，含空白时只有已存在的完整
  // 文件/目录才按单一路径处理；其余回到下方逐 token 投影，保留参数和正文中的斜杠。
  // 分隔符沿用 Agent 的写法：Markdown 会把链接里的 `\.git`、`\_x` 当成转义吃掉。
  if (value.includes('\x60') || value.includes('<')) {
    value = value.replace(/\x60([^\x60\r\n]+)\x60|<([^<>\r\n]+)>/g, (literal, code: string | undefined, angle: string | undefined) => {
      const remote = code ?? angle!;
      if (angle !== undefined && FILE_URL_SCHEME.test(remote)) {
        const encoded = remote.replace(/\s/g, encodeURIComponent);
        const local = localFileUrl(encoded, workspace);
        return local === encoded ? literal : '<' + local + '>';
      }
      const local = workspace.mapAliasInText(remote);
      if (code !== undefined && local !== remote && /\s/.test(remote) && !fs.existsSync(local)) return literal;
      return local === remote ? literal : code !== undefined ? '\x60' + local + '\x60' : '<' + local + '>';
    });
  }
  // URL 分词会在裸空格处截断路径，Markdown 文件链接先按括号取完整地址；未映射的保持原文。
  value = replaceMarkdownFileLinks(value, workspace);
  // URL 单独解析；HTTP 与媒体仓标识不得被普通路径替换改写。
  const first = nextUrlMatch(value, 0);
  if (!first) return workspace.mapTextFromAgent(value, context);
  const parts: string[] = [];
  let end = 0;
  for (let match: ReturnType<typeof nextUrlMatch> = first; match; match = nextUrlMatch(value, end)) {
    const { start, fileScheme } = match;
    let { raw } = match;
    let mapped = fileScheme ? localFileUrl(raw, workspace) : raw;
    if (fileScheme && mapped === raw) {
      const extended = extendDelimitedFileUrl(value, start, raw, workspace);
      if (extended) {
        raw = extended.raw;
        mapped = extended.mapped;
      }
    }
    if (start > end) {
      const gap = value.slice(end, start);
      // projectPathText 仅映射长度 > 2 的目录别名，跳过短分隔符避免 URL 密集输出反复触发路径扫描。
      parts.push(gap.length > 2 ? workspace.mapTextFromAgent(gap, context) : gap);
    }
    parts.push(mapped);
    end = start + raw.length;
  }
  if (end < value.length) {
    const tail = value.slice(end);
    parts.push(tail.length > 2 ? workspace.mapTextFromAgent(tail, context) : tail);
  }
  return parts.join('');
}

function localValue(value: unknown, workspace: ExecutorWorkspace, key = ''): unknown {
  if (typeof value === 'string') return localText(value, workspace, pathTextContext(key));
  if (Array.isArray(value)) return value.map((item) => localValue(item, workspace, key));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, IDENTITY_FIELDS.has(key) ? item : localValue(item, workspace, key)]));
}

/**
 * 计划审阅：计划正文与计划文件按本机路径展示和保存，计划里的文件才能点开。权限与提问的回执要与
 * 原请求逐字对应，保持原样。
 */
export function localPlanReview<T extends { kind: string }>(request: T, workspace: ExecutorWorkspace): T {
  if (request.kind !== 'plan_review') return request;
  const { plan, planFilePath } = request as { plan?: unknown; planFilePath?: unknown };
  return {
    ...request,
    ...(typeof plan === 'string' ? { plan: localText(plan, workspace) } : {}),
    ...(typeof planFilePath === 'string' ? { planFilePath: workspace.mapAlias(planFilePath) } : {}),
  };
}

interface PendingPrefix { prefix: string; insensitive: boolean; target: string }

/** 前缀展开只与别名数组有关，按 agentPathPrefixes() 返回的数组引用缓存(#7710)：每个 delta 都要判断。 */
const pendingPrefixCache = new WeakMap<readonly string[], PendingPrefix[]>();

function pendingPrefixes(workspace: ExecutorWorkspace): PendingPrefix[] {
  const aliases = workspace.agentPathPrefixes();
  let cached = pendingPrefixCache.get(aliases);
  if (cached) return cached;
  const prefixes = aliases.flatMap((prefix) => {
    const forward = prefix.replace(/\\/g, '/');
    const backward = forward.replace(/\//g, '\\');
    return [forward, backward, backward.replace(/\\/g, '\\\\')];
  });
  // 完整 URL 出现前保留 scheme，才能在后续 delta 中判断文件 URL 或外部 URL。
  if (prefixes.length) prefixes.push('file://', 'xdt-file://', 'xdt-audio://', 'xdt-image://', 'http://', 'https://', 'cindy-media://');
  cached = prefixes.map((prefix) => {
    const insensitive = /^[A-Za-z]:|^[a-z-]+:\/\//i.test(prefix);
    return { prefix, insensitive, target: insensitive ? prefix.toLowerCase() : prefix };
  });
  pendingPrefixCache.set(aliases, cached);
  return cached;
}

function regexMatchesFrom(pattern: RegExp, text: string, start: number): boolean {
  pattern.lastIndex = start;
  return pattern.test(text);
}

/** 单次前扫判断 Markdown 链接是否已结束（遇到换行或匹配的闭合 `)` 即停，不扫剩余全文）。 */
function hasClosingParenAt(text: string, start: number): boolean {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\r' || ch === '\n') return true;
    if (quote) {
      if (ch === '\\' && index + 1 < text.length) {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && index > start && (text[index - 1] === ' ' || text[index - 1] === '\t')) {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) return true;
      depth -= 1;
    }
  }
  return false;
}

/**
 * 判断裸文件 URL 是否已结束；所有检查均按当前位置局部前瞻，避免重复已结束链接在
 * `BARE_URL_LINE_STOP` 或含空白别名归一化时反复扫描/复制剩余整段文本（O(N²)）。
 */
function isBareFileUrlEndedAt(text: string, afterTarget: number, workspace: ExecutorWorkspace): boolean {
  if (!regexMatchesFrom(BARE_URL_STOP_G, text, afterTarget)) return false;
  const delimited = delimitedAliasPrefixes(workspace);
  if (!delimited.length) return true;
  const hasLocalhost = afterTarget + 9 < text.length
    && (text[afterTarget + 9] === '/' || text[afterTarget + 9] === '\\')
    && text.slice(afterTarget, afterTarget + 9).toLowerCase() === 'localhost';
  const bodyStart = hasLocalhost ? afterTarget + 9 : afterTarget;
  let slashes = 0;
  while (bodyStart + slashes < text.length && (text[bodyStart + slashes] === '/' || text[bodyStart + slashes] === '\\')) {
    slashes += 1;
  }
  for (const { target, windows } of delimited) {
    const lead = target.startsWith('//') ? 0 : Math.max(0, slashes - (windows ? 0 : 1));
    const pathStart = bodyStart + lead;
    const remaining = text.length - pathStart;
    if (remaining <= target.length) {
      const candidate = text.slice(pathStart).replace(/\\/g, '/');
      const compared = windows ? candidate.toLowerCase() : candidate;
      if (target.startsWith(compared) && !BARE_URL_LINE_STOP.test(text.slice(afterTarget))) return false;
      continue;
    }
    const restStart = pathStart + target.length;
    const next = text[restStart];
    if (next !== '/' && next !== '\\' && next !== '?' && next !== '#') continue;
    const first = text[pathStart] === '\\' ? '/' : windows ? text[pathStart].toLowerCase() : text[pathStart];
    if (first !== target[0]) continue;
    const candidate = text.slice(pathStart, restStart).replace(/\\/g, '/');
    const compared = windows ? candidate.toLowerCase() : candidate;
    if (compared !== target) continue;
    // BARE_URL_LINE_STOP 是 BARE_URL_STOP 的子集；restStart 之后无 BARE_URL_STOP 时，
    // 只需核对 [afterTarget, restStart) 内是否出现过行/引号停顿符。
    if (!regexMatchesFrom(BARE_URL_STOP_G, text, restStart)
      && !BARE_URL_LINE_STOP.test(text.slice(afterTarget, restStart))) {
      return false;
    }
  }
  return true;
}

/** 只暂存末尾未闭合的路径，避免地址被多个 delta 切开后漏掉映射。 */
function pendingPathIndex(text: string, workspace: ExecutorWorkspace): number {
  let pending = text.length;
  const prefixes = pendingPrefixes(workspace);
  if (!prefixes.length) return pending;
  let lowered: string | undefined;
  for (const { prefix, insensitive, target } of prefixes) {
    if (!target) continue;
    const isUrlScheme = prefix.includes('://');
    const isFileUrlScheme = prefix === 'file://' || prefix === 'xdt-file://' || prefix === 'xdt-image://';
    const source = insensitive ? lowered ??= text.toLowerCase() : text;
    const openContext = (start: number) => {
      const quote = text[start - 1];
      const closing = quote === '<' ? '>' : /["'\x60]/.test(quote ?? '') ? quote : undefined;
      let linkOpen = -1;
      if (isFileUrlScheme && start >= 2) {
        let before = start - 1;
        while (before > 0 && (text[before] === ' ' || text[before] === '\t')) before -= 1;
        if (before >= 1 && text[before - 1] === ']' && text[before] === '(') linkOpen = before - 1;
      }
      const markdownLink = linkOpen >= 0;
      const openStart = markdownLink ? linkOpen : closing ? start - 1 : start;
      return { closing, markdownLink, openStart };
    };
    const isCandidateStart = (start: number): boolean => {
      if (start && /[A-Za-z0-9_]/.test(text[start - 1])) return false;
      // 紧跟在 file:// / xdt-file:// 后的路径归对应 URL scheme 统一判断边界，不能把 scheme 和路径拆开刷出。
      if (!isUrlScheme && start >= 7 && FILE_URL_PREFIX_BEFORE_PATH.test(text.slice(Math.max(0, start - 32), start))) return false;
      return true;
    };
    // 完整前缀用 indexOf(target) 直接定位，避免在长文本里按首字符逐个扫描；未闭合半截前缀只在串尾窗口检查。
    // 同一 target 命中首个未闭合位置后，后续位置的 openStart 只会更大，直接中止可避免重复未闭合前缀退化为 O(N²)。
    let matchedUnended = false;
    for (let start = source.indexOf(target); start >= 0; start = source.indexOf(target, start + 1)) {
      if (!isCandidateStart(start)) continue;
      const { closing, markdownLink, openStart } = openContext(start);
      const afterTarget = start + target.length;
      if (afterTarget === source.length) {
        pending = Math.min(pending, openStart);
        matchedUnended = true;
        break;
      }
      const nextChar = source[afterTarget];
      if (!isUrlScheme && nextChar !== '/' && nextChar !== '\\') continue;
      const ended = markdownLink
        ? hasClosingParenAt(text, afterTarget)
        : closing
          ? text.indexOf(closing, afterTarget) >= 0
          : isFileUrlScheme
            ? isBareFileUrlEndedAt(text, afterTarget, workspace)
            : isUrlScheme
              ? regexMatchesFrom(URL_END_G, text, afterTarget)
              : regexMatchesFrom(PATH_END_G, text, afterTarget);
      if (!ended) {
        pending = Math.min(pending, openStart);
        matchedUnended = true;
        break;
      }
    }
    if (matchedUnended) continue;
    const tailMin = Math.max(0, source.length - target.length + 1);
    for (let start = source.indexOf(target[0], tailMin); start >= 0; start = source.indexOf(target[0], start + 1)) {
      if (!isCandidateStart(start)) continue;
      if (target.startsWith(source.slice(start))) {
        pending = Math.min(pending, openContext(start).openStart);
        break;
      }
    }
  }
  // 引号或 Markdown 链接开括号可能独占一个 delta；保留它们，下一段路径才能按完整引用(含空格)解析。
  if (pending === text.length) {
    let openEnd = text.length;
    while (openEnd > 0 && (text[openEnd - 1] === ' ' || text[openEnd - 1] === '\t')) openEnd -= 1;
    if (openEnd >= 2 && text[openEnd - 2] === ']' && text[openEnd - 1] === '(') pending = openEnd - 2;
    else if (text.endsWith(']')) pending = text.length - 1;
    else {
      const trailing = text.at(-1);
      if (trailing && /["'\x60<]/.test(trailing)
        && (trailing === '<' || text.split(trailing).length % 2 === 0)) pending = text.length - 1;
    }
  }
  return pending;
}

/** 保留原事件身份和增量/全文语义；仅把数据中的已知虚拟文件引用还原。 */
export class RemoteEventProjection {
  private pending = new Map<string, AgentEvent>();

  constructor(private readonly workspace: ExecutorWorkspace) {}

  private streamKey(event: AgentEvent): string {
    return JSON.stringify([event.source, event.turnScope, event.agentMeta?.parentUuid,
      event.turnAttemptToken, event.sessionTurnGeneration, event.sessionInstanceId, event.backgroundTurnStartedAt]);
  }

  flush(stream?: string): AgentEvent[] {
    const output: AgentEvent[] = [];
    for (const key of stream === undefined ? this.pending.keys() : [stream]) {
      const event = this.pending.get(key);
      if (!event) continue;
      this.pending.delete(key);
      output.push({ ...event, data: localValue(event.data, this.workspace) });
    }
    return output;
  }

  project(event: AgentEvent): AgentEvent[] {
    // Native image payloads are bytes and source-side recovery metadata, not
    // virtual-workspace text. In particular JPEG Base64 can start with '/'.
    if (event.type === 'image' && event.source === 'codex'
      && (event.data as { kind?: unknown } | null)?.kind === 'generation') return [event];
    const data = event.data as { text?: unknown; isFinal?: boolean; isFullText?: boolean; isRunning?: boolean; agentMessageId?: string } | null;
    const stream = this.streamKey(event);
    let pending = this.pending.get(stream);
    // 独立提示有自己的持久行，不能截断正在流式传输的正文路径。
    if (event.type === 'text' && event.standaloneText) {
      return [{ ...event, data: localValue(event.data, this.workspace) }];
    }
    if (event.type === 'text' && typeof data?.text === 'string' && !data.isFinal && !data.isFullText && !event.standaloneText) {
      const output: AgentEvent[] = [];
      if (pending) {
        const previous = pending.data as typeof data;
        if (previous?.agentMessageId !== data.agentMessageId) {
          output.push(...this.flush(stream));
          pending = undefined;
        }
      }
      const raw = (pending?.data as typeof data)?.text;
      const text = (typeof raw === 'string' ? raw : '') + data.text;
      const boundary = pendingPathIndex(text, this.workspace);
      if (boundary < text.length) this.pending.set(stream, { ...event, data: { ...data, text: text.slice(boundary) } });
      else this.pending.delete(stream);
      if (boundary) output.push({ ...event, data: { ...data, text: localText(text.slice(0, boundary), this.workspace) } });
      return output;
    }
    // 全文终态覆盖同一消息的未闭合尾段；先输出半截虚拟前缀会让 Claude 的前缀校准失效。
    if (event.type === 'text' && pending && typeof data?.text === 'string' && (data.isFinal || data.isFullText)) {
      const previous = pending.data as typeof data;
      if (previous?.agentMessageId === data.agentMessageId
        && (data.isFullText || (typeof previous.text === 'string' && data.text.includes(previous.text)))) this.pending.delete(stream);
    }
    // Agent 可先发停止状态，且不一定随后有 done；正文必须在停止状态前送出。
    const stopped = event.type === 'status' && data?.isRunning === false;
    const terminal = !event.agentMeta?.parentUuid && event.turnScope !== 'background'
      && (stopped || ['done', 'compact_boundary'].includes(event.type)
        || (event.type === 'error' && isTerminalAgentErrorEvent(event)));
    const output = event.type === 'text' || stopped || TEXT_BOUNDARIES.has(event.type)
      ? this.flush(terminal ? undefined : stream) : [];
    // agentMeta、session/tool id 和权限回执不经过递归文本改写。
    output.push({ ...event, data: event.type === 'interaction_request' ? event.data : localValue(event.data, this.workspace) });
    return output;
  }
}
