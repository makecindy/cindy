import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';

import { mapJsonPathText, pathTextContext, type ExecutorWorkspace, type PathTextContext } from '../executor/workspace';

const FILE_URL_SCHEMES = new Set(['file', 'xdt-file', 'xdt-audio', 'xdt-image']);
const FILE_URL_BODY = /[^\s\x60"'<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]+/y;
const OTHER_URL_BODY = /[^\s\x60"'<>]+/y;
const MARKDOWN_FILE_LINK_OPEN = /\]\(([ \t]*(?:file:\/\/|xdt-(?:file|image):\/\/\/))/gi;
const MARKDOWN_PATH_OPEN = /\]\([ \t]*(<)?(?=\/(?!\/)|[A-Za-z]:[\\/])/g;
const FILE_URL_SCHEME = /^(?:file|xdt-(?:file|audio|image)):\/\//i;
const BARE_URL_LINE_STOP = /[\r\n\x60"'<>]/;
const BARE_URL_STOP = /[\s\x60"'<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]/;
const BARE_URL_STOP_G = /[\s\x60"'<>()[\]{}，。、；：！？（）【】《》「」『』“”‘’]/g;
const URL_END_G = /[\s\x60"'<>()[\]{}]/g;
const PATH_END_G = /[\s\x60"'<>()[\]{};|&]/g;
const FILE_URL_PREFIX_BEFORE_PATH = /(?:file|xdt-(?:file|audio|image)):\/\/(?:localhost)?\/*$/i;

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

function localPathOfFileUrl(url: URL, workspace: ExecutorWorkspace): string | null {
  const pathname = decodeURIComponent(url.pathname);
  if (url.hostname) return mappedAlias('//' + url.hostname + pathname, workspace);
  const remote = pathname.replace(/^\/(?=[A-Za-z]:[\\/])/, '');
  const local = mappedAlias(remote, workspace);
  if (local !== null || !/^[\\/]{2}/.test(remote)) return local;
  return mappedAlias(remote.replace(/^[\\/]+(?=[A-Za-z]:[\\/])/, '').replace(/^[\\/]{2,}/, '/'), workspace);
}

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

function splitMarkdownLinkTarget(raw: string, workspace: ExecutorWorkspace): { target: string; suffix: string } {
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

const MARKDOWN_PATH_DELIMITERS = /[()[\]<>\\]/;

function markdownPathEnd(text: string, start: number, angled: boolean): number {
  let depth = 0;
  let end = start;
  for (; end < text.length; end++) {
    const ch = text[end];
    if (ch === '\\' && MARKDOWN_PATH_DELIMITERS.test(text[end + 1] ?? '')) {
      end++;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === '<' || ch === '>') break;
    if (angled) continue;
    if (ch === ']' && text[end + 1] === '(') break;
    if (ch === ' ' || ch === '\t' || (ch === ')' && depth === 0)) break;
    if (ch === '(') depth++;
    if (ch === ')') depth--;
  }
  return end;
}

const markdownPrefixCache = new WeakMap<readonly string[], { value: string; windows: boolean }[]>();

function* markdownWorkspacePaths(text: string, workspace: ExecutorWorkspace) {
  if (!text.includes('](')) return;
  const aliases = workspace.agentPathPrefixes();
  let prefixes = markdownPrefixCache.get(aliases);
  if (!prefixes) {
    prefixes = aliases.flatMap(alias => {
      const forward = alias.replace(/\\/g, '/').replace(/\/+$/, '');
      const windows = /^[A-Za-z]:|^\/\//.test(forward);
      return [...new Set([forward, forward.replaceAll(' ', '%20'), encodeURI(forward)])]
        .map(value => ({ value: windows ? value.toLowerCase() : value, windows }));
    });
    markdownPrefixCache.set(aliases, prefixes);
  }
  const pattern = new RegExp(MARKDOWN_PATH_OPEN);
  for (let match; (match = pattern.exec(text));) {
    const start = pattern.lastIndex;
    if (!prefixes.some(({ value, windows }) => {
      const sample = text.slice(start, start + value.length).replace(/\\/g, '/');
      const candidate = windows ? sample.toLowerCase() : sample;
      return value.startsWith(candidate) && (candidate.length < value.length
        || /^[\\/)>\s]?$/.test(text[start + value.length] ?? ''));
    })) continue;
    const end = markdownPathEnd(text, start, Boolean(match[1]));
    yield { open: match.index, start, end, angled: Boolean(match[1]) };
    pattern.lastIndex = end;
  }
}

function replaceEncodedMarkdownPaths(text: string, workspace: ExecutorWorkspace): string {
  if (!text.includes('%20')) return text;
  let result = '';
  let last = 0;
  for (const { start, end, angled } of markdownWorkspacePaths(text, workspace)) {
    if (angled ? text[end] !== '>' : !/[) \t]/.test(text[end] ?? '')) continue;
    const target = text.slice(start, end);
    const pathname = target.split(/[?#]/, 1)[0];
    if (!pathname.includes('%20') || /%(?:2f|5c|00)/i.test(pathname)) continue;
    let decoded: string;
    try { decoded = decodeURIComponent(pathname.replace(/\\([()[\]<>\\])/g, '$1')); } catch { continue; }
    if (decoded.split(/[\\/]/).includes('..')) continue;
    const local = mappedAlias(decoded, workspace);
    if (local === null) continue;
    const url = pathToFileURL(local).href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    result += text.slice(last, start) + 'xdt-file:' + url.slice('file:'.length) + target.slice(pathname.length);
    last = end;
  }
  return last ? result + text.slice(last) : text;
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
  } catch { }
  return value;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUrlSchemeChar(code: number): boolean {
  return isAsciiLetter(code)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2b
    || code === 0x2d
    || code === 0x2e ;
}

function nextUrlMatch(value: string, from: number): { start: number; raw: string; fileScheme: boolean } | null {
  for (let searchFrom = from; ;) {
    const sep = value.indexOf('://', searchFrom);
    if (sep < 0) return null;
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

export function localText(value: string, workspace: ExecutorWorkspace, context: PathTextContext = 'text'): string {
  if (/^\s*[{["]/.test(value)) {
    try {
      return mapJsonPathText(value, (decoded, context) => {
        const local = workspace.mapAlias(decoded);
        const complete = context === 'path' || ((context === 'untyped' || context === 'ambiguous-path')
          && local !== decoded && fs.existsSync(local));
        return localText(complete ? local : decoded, workspace, context);
      });
    } catch { }
  }
  value = replaceEncodedMarkdownPaths(value, workspace);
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
  value = replaceMarkdownFileLinks(value, workspace);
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
    if (!regexMatchesFrom(BARE_URL_STOP_G, text, restStart)
      && !BARE_URL_LINE_STOP.test(text.slice(afterTarget, restStart))) {
      return false;
    }
  }
  return true;
}

function pendingPathIndex(text: string, workspace: ExecutorWorkspace): number {
  let pending = text.length;
  const prefixes = pendingPrefixes(workspace);
  if (!prefixes.length) return pending;
  for (const { open, end } of markdownWorkspacePaths(text, workspace)) {
    if (end === text.length) pending = open;
  }
  const link = text.lastIndexOf('](');
  if (link >= 0 && /^\]\([ \t]*<?(?:[A-Za-z]:?)?$/.test(text.slice(link))) pending = Math.min(pending, link);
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
      if (!isUrlScheme && start >= 7 && FILE_URL_PREFIX_BEFORE_PATH.test(text.slice(Math.max(0, start - 32), start))) return false;
      return true;
    };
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

export class RemoteEventProjection {
  private pending = new Map<string, AgentEvent>();

  constructor(private readonly workspace: ExecutorWorkspace) {}

  fork(): RemoteEventProjection {
    const copy = new RemoteEventProjection(this.workspace);
    copy.pending = new Map(this.pending);
    return copy;
  }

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
    if (event.type === 'image' && event.source === 'codex'
      && (event.data as { kind?: unknown } | null)?.kind === 'generation') return [event];
    const data = event.data as { text?: unknown; isFinal?: boolean; isFullText?: boolean; isRunning?: boolean; agentMessageId?: string } | null;
    const stream = this.streamKey(event);
    let pending = this.pending.get(stream);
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
    if (event.type === 'text' && pending && typeof data?.text === 'string' && (data.isFinal || data.isFullText)) {
      const previous = pending.data as typeof data;
      if (previous?.agentMessageId === data.agentMessageId
        && (data.isFullText || (typeof previous.text === 'string' && data.text.includes(previous.text)))) this.pending.delete(stream);
    }
    const stopped = event.type === 'status' && data?.isRunning === false;
    const terminal = !event.agentMeta?.parentUuid && event.turnScope !== 'background'
      && (stopped || ['done', 'compact_boundary'].includes(event.type)
        || (event.type === 'error' && isTerminalAgentErrorEvent(event)));
    const output = event.type === 'text' || stopped || TEXT_BOUNDARIES.has(event.type)
      ? this.flush(terminal ? undefined : stream) : [];
    output.push({ ...event, data: event.type === 'interaction_request' ? event.data : localValue(event.data, this.workspace) });
    return output;
  }
}
