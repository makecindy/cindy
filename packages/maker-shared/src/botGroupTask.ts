import type { BotGroupMessageView } from './botGroupChat';
import { readBotCollaborationMeta, type BotCollaborationMeta } from './botCollaboration';
import { stripBotGroupAttachmentLinks } from './botGroupAttachmentLinks';
import { botGroupOwnWords } from './botGroupSelectionQuote.js';
import { createDisplayMathChecker } from './mathMarkdown';

export const BOT_GROUP_TASK_NAMESPACE = 'cindy.task';
export const BOT_GROUP_TASK_SCHEMA_REVISION = 1;

export type BotGroupTaskCardState = 'started' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'timed-out';
const STATES: readonly BotGroupTaskCardState[] = ['started', 'waiting', 'completed', 'failed', 'cancelled', 'timed-out'];

export interface BotGroupTaskCardView {
  meta: BotCollaborationMeta;
  state: BotGroupTaskCardState;
  title: string;
  summary?: string;
}

export interface BotGroupTaskCard {
  type: 'card';
  namespace: typeof BOT_GROUP_TASK_NAMESPACE;
  schemaRevision: typeof BOT_GROUP_TASK_SCHEMA_REVISION;
  fallback: string;
  data: { meta: BotCollaborationMeta; state: BotGroupTaskCardState; title: string; summary?: string };
}

export function botGroupMessageSummaryText(
  message: Pick<BotGroupMessageView, 'content' | 'task' | 'deleted'> & Partial<Pick<BotGroupMessageView, 'liveTask' | 'liveTasks'>>,
): string {
  const text = botGroupOwnWords(message.content.trim())
    || (message.deleted ? '' : message.task?.title.trim() ?? message.liveTasks?.[0]?.title.trim() ?? message.liveTask?.title.trim() ?? '');
  return stripBotGroupAttachmentLinks(text);
}

const TITLE_MAX = 120;
const SUMMARY_MAX = 400;

export interface BotGroupTaskCardLabels {
  task: string;
  untitled: string;
  states: Record<BotGroupTaskCardState, string>;
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  let end = max - 1;
  const high = text.charCodeAt(end - 1);
  if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function buildBotGroupTaskCard(view: BotGroupTaskCardView, labels: BotGroupTaskCardLabels): BotGroupTaskCard {
  const title = clip(view.title, TITLE_MAX) || clip(labels.untitled, TITLE_MAX);
  const summary = view.summary ? clip(view.summary, SUMMARY_MAX) : undefined;
  return {
    type: 'card',
    namespace: BOT_GROUP_TASK_NAMESPACE,
    schemaRevision: BOT_GROUP_TASK_SCHEMA_REVISION,
    fallback: `[${labels.task}] ${title} · ${labels.states[view.state]}${summary ? `: ${summary}` : ''}`,
    data: { meta: view.meta, state: view.state, title, ...(summary ? { summary } : {}) },
  };
}

function viewFromFields(data: Record<string, unknown>): BotGroupTaskCardView | null {
  const meta = readBotCollaborationMeta(data.meta);
  if (!meta || meta.role !== 'delegation-request') return null;
  if (typeof data.state !== 'string' || !STATES.includes(data.state as BotGroupTaskCardState)) return null;
  if (typeof data.title !== 'string') return null;
  if (data.summary !== undefined && typeof data.summary !== 'string') return null;
  return {
    meta,
    state: data.state as BotGroupTaskCardState,
    title: clip(data.title, TITLE_MAX),
    ...(data.summary ? { summary: clip(data.summary, SUMMARY_MAX) } : {}),
  };
}

export function readBotGroupTaskCard(block: unknown): BotGroupTaskCardView | null {
  if (!block || typeof block !== 'object') return null;
  const value = block as { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown };
  if (value.type !== 'card' || value.namespace !== BOT_GROUP_TASK_NAMESPACE
    || value.schemaRevision !== BOT_GROUP_TASK_SCHEMA_REVISION) return null;
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data)
    ? value.data as Record<string, unknown> : null;
  return data ? viewFromFields(data) : null;
}

export function parseBotGroupTaskCardView(value: unknown): BotGroupTaskCardView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return viewFromFields(value as Record<string, unknown>);
}

export const BOT_GROUP_LIVE_TASK_SCHEMA_REVISION = 2;
export type BotGroupLiveTaskState = 'running' | 'waiting' | 'idle' | 'failed';
const LIVE_STATES: readonly BotGroupLiveTaskState[] = ['running', 'waiting', 'idle', 'failed'];

export function botGroupLiveTaskStateOfPhase(phase: string | undefined): BotGroupLiveTaskState | undefined {
  return phase === 'running' ? 'running' : phase === 'needs-interaction' ? 'waiting'
    : phase === 'error' ? 'failed' : phase === 'completed' ? 'idle' : undefined;
}

export interface BotGroupLiveTaskView {
  taskId: string;
  deviceId: string | null;
  title: string;
  state: BotGroupLiveTaskState;
  requesterName: string;
  botName: string;
  prUrl?: string;
  summary?: string;
}

export interface BotGroupLiveTaskCardLabels {
  task: string;
  untitled: string;
  states: Record<BotGroupLiveTaskState, string>;
}

const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
const NAME_MAX = 80;
const LINE_MAX = 80;

const MARKDOWN_BLOCK_PREFIX_RE = /^(?:#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;

function stripMarkdownBlockPrefixes(raw: string): string {
  const trimmed = raw.trimStart();
  let rest = trimmed;
  let matched = false;
  for (;;) {
    if (rest.startsWith('```')) return '';
    const m = MARKDOWN_BLOCK_PREFIX_RE.exec(rest);
    if (!m) break;
    matched = true;
    rest = rest.slice(m[0].length);
  }
  return matched ? rest : raw;
}

function isPriceBeforeUrl(text: string, next: string): boolean {
  const url = text.search(/https?:\/\//i);
  if (url < 0 || /\\[a-zA-Z\\]/.test(text)) return false;

  const prefix = text.slice(0, url);
  if (/[+=^×÷]\s*$/.test(prefix)) return false;
  const proseStart = prefix.search(/[\s+./,;:!?（(](?:\p{L}{2,}(?=[\s.,;:!?])|[\[!_*~](?=\S))|[，。；：！？、]/u);
  const productStart = prefix.search(/\d\s*\*\s*\w+\s*\*(?:\w|\s+\d)|\w\*\w/);
  if (productStart >= 0 && (proseStart < 0 || productStart < proseStart)) return false;
  if (proseStart < 0) return /[^\s+*/=^-]\s+$/.test(prefix) && /\s[!_*~\[]/.test(text.slice(url));

  const continuesUrl = /[=/]$/.test(text) || /\w/.test(next);
  return continuesUrl || !/^\d[\d.,]*\s*[+*/=^-]\s*(?:__|\*\*|\[)/.test(prefix);
}

function isPriceBeforeMarkup(text: string, next: string): boolean {
  if (!/^\d/.test(text)) return false;
  if (isPriceBeforeUrl(text, next)) return true;
  if (!text.includes('<')) return false;

  const mathStart = text.search(/\\[A-Za-z\\]|\w(?:__|\*\*|\^|\[)\w|[\w)\]]\s*[+*/=^-]\s*(?:__|\*\*|\[)/);
  const openValue = /\s*=\s*(?:"[^"]*|'[^']*|[^\s"'`=<>]*)$/y;
  for (const { 0: token, index } of text.matchAll(/\\[\\<]|<(?=[A-Za-z][\w-]*\s+[A-Za-z_:])/g)) {
    if (mathStart >= 0 && mathStart < index) break;
    if (token !== '<') continue;
    openValue.lastIndex = replyHtmlAttributesEnd(text, index);
    if (openValue.test(text)) return true;
  }
  return false;
}

function replyDollarMathClose(input: string, index: number, delimiter: string): number | undefined {
  const body = /((?:\\[^`]|[^\\`$])+)(\$+)/y;
  body.lastIndex = index + delimiter.length;
  const match = body.exec(input);
  if (!match || match[2] !== delimiter || !/\S/.test(match[1])) return undefined;
  if (delimiter === '$') {
    const next = input.charAt(body.lastIndex);
    if (/^\s|\s$/.test(match[1]) || /\d/.test(next)) return undefined;
    if (isPriceBeforeMarkup(match[1], next)) return undefined;
  }
  return body.lastIndex - 1;
}

function looksLikeProseLink(span: string, label: number): boolean {
  return /^\$\d/.test(span) || /\s/.test(span.charAt(label - 1));
}

function openReplyLabel(span: string): number {
  let closed = 0;
  for (let i = span.length - 1; i >= 0; i--) {
    if (span[i] === ']') closed++;
    if (span[i] !== '[') continue;
    if (!closed) return i;
    closed--;
  }
  return -1;
}

function isPriceBeforeWrappedMath(input: string, span: string, close: number, ends: ReadonlyMap<number, number>): boolean {
  const wrap = /^\$\d[\d.,]*\s+(\*+|_+|~~)\$$/.exec(span)?.[1];
  if (!wrap) return false;
  const nextClose = ends.get(close);
  return nextClose !== undefined && input.startsWith(wrap, nextClose + 1);
}

function crossesReplyLabel(span: string): boolean {
  if (!span.includes('](')) return false;
  let depth = 0;
  let paren = -1;
  for (const { 0: token, index } of span.matchAll(/\\.|[()\[\]]/g)) {
    if (token === '(') paren = index;
    if (token === ')') paren = -1;
    if (token === '[') depth++;
    if (token !== ']') continue;
    const interval = paren >= 0 && span.slice(paren, index).includes(',');
    if (depth > 0) depth--;
    else if (!interval && span[index + 1] === '(') return true;
    paren = -1;
  }
  return false;
}

function indexReplyDollarMath(input: string, tokens: RegExp, ends: Map<number, number>): Set<number> {
  const indexed = new Set<number>();
  for (let match; (match = tokens.exec(input)); ) {
    const { 0: opener, index } = match;
    if (/^https?:\/\//i.test(opener)) {
      const close = opener.lastIndexOf(']');
      let label = opener.indexOf('[', close + 1);
      if (label < 0 && close >= 0 && opener[close + 1] !== '=') {
        const math = opener.lastIndexOf('$', close);
        if (math >= 0 && (opener.indexOf('$', close) >= 0 || /\s/.test(input.charAt(tokens.lastIndex)))) {
          label = opener.lastIndexOf('[', math);
        }
      }
      if (label >= 0) tokens.lastIndex = index + label;
      continue;
    }
    if (!opener.startsWith('$')) continue;
    indexed.add(index);
    const close = replyDollarMathClose(input, index, opener);
    if (close === undefined) continue;
    const token = input.slice(index, close + 1);
    const target = token.lastIndexOf('](');
    if (target >= 0) {
      const label = token.lastIndexOf('[', target);
      if (label >= 0 && looksLikeProseLink(token, label)) {
        const next = input.charAt(close + 1);
        const inTarget = token.charAt(target + 2) === '<' ? /[\w>]/.test(next) : /[\w)"']/.test(next);
        if (inTarget || (token.lastIndexOf(')') < target && token.lastIndexOf(']') === target)) continue;
      }
    }
    ends.set(index, close);
  }
  return indexed;
}

function replyUrlEnd(token: string, index: number, ends: ReadonlyMap<number, number>, insideLabel = false): number {
  let depth = 0;
  for (const { 0: part, index: offset } of token.matchAll(/\\[\\!\[\]]|!?\[|\]/g)) {
    if (part.startsWith('\\')) continue;
    if (part === ']') {
      if (insideLabel && !depth) return index + offset;
      if (depth) depth--;
    } else {
      if (ends.has(index + offset + part.length - 1)) return index + offset;
      depth++;
    }
  }
  return index + token.length;
}

function replyUrlCodeLabel(input: string, token: string, index: number,
  codeEnds: ReadonlyMap<number, number>, targets: ReadonlyMap<number, number>): number {
  for (const { 1: prefix, 2: ticks, index: offset } of token.matchAll(/(\[[^\[\]`]*)(`+)/g)) {
    const start = offset + prefix.length;
    const close = codeEnds.get(index + start);
    if (close === undefined) continue;
    const bracket = token.indexOf(']', start);
    const end = close + ticks.length;
    const endsLabel = input.startsWith('](', end) && targets.has(end + 1);
    if (bracket >= 0 && index + bracket < close && !endsLabel) {
      const rest = input.slice(index + bracket, close);
      if (rest.includes('[') || rest.includes('](')) continue;
    }
    return index + offset;
  }
  return index + token.length;
}

function indexReplyCode(input: string, tokens: RegExp, delimiters: RegExp, ends: Map<number, number>): void {
  if (!input.includes('`')) return;
  const ticks = new Map<number, number>();
  for (const { 0: token, index } of [...input.matchAll(/`+/g)].reverse()) {
    const close = ticks.get(token.length);
    if (close !== undefined) ends.set(index, close);
    if (token.length > 1 && input[index - 1] === '\\') {
      const afterEscape = ticks.get(token.length - 1);
      if (afterEscape !== undefined) ends.set(index + 1, afterEscape);
    }
    ticks.set(token.length, index);
  }
  if (!ends.size || !/https?:\/\//i.test(input)) return;
  const hasLinks = input.includes('](');
  const targets = new Map<number, number>();
  if (hasLinks || input.includes('<')) indexReplyLinks(input, delimiters, targets, 'links');
  const maskUrlBackticks = (codeEnds: Map<number, number>, links?: ReadonlyMap<number, number>) => {
    for (let match; (match = tokens.exec(input)); ) {
      const { 0: token, index } = match;
      if (token.startsWith('`')) {
        const close = codeEnds.get(index);
        if (close !== undefined) tokens.lastIndex = close + token.length;
        continue;
      }
      if (token === '<' || (token === ']' && input[index + 1] === '(')) {
        const close = links?.get(index) ?? targets.get(token === ']' ? index + 1 : index);
        if (close !== undefined) tokens.lastIndex = close + 1;
        continue;
      }
      if (!/^https?:\/\//i.test(token) || !token.includes('`')) continue;
      if (links) tokens.lastIndex = replyUrlEnd(token, index, links);
      else if (hasLinks) tokens.lastIndex = replyUrlCodeLabel(input, token, index, codeEnds, targets);
      for (const run of input.slice(index, tokens.lastIndex).matchAll(/`+/g)) {
        const at = index + run.index;
        codeEnds.delete(at);
        if (input[at - 1] === '\\') codeEnds.delete(at + 1);
      }
    }
  };
  const links = hasLinks ? new Map(ends) : undefined;
  if (links) {
    maskUrlBackticks(links);
    indexReplyLinks(input, delimiters, links, 'links');
  }
  maskUrlBackticks(ends, links);
}

function replyHtmlAttributesEnd(input: string, start: number): number {
  const name = /<[A-Za-z][\w-]*/y;
  name.lastIndex = start;
  if (!name.test(input)) return start;

  let end = name.lastIndex;
  const attribute = /\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+(?=[\s>])))?/y;
  attribute.lastIndex = end;
  while (attribute.test(input)) end = attribute.lastIndex;
  return end;
}

function nextReplyDelimiter(
  input: string,
  delimiters: RegExp,
  scanInside?: (markup: string) => boolean,
): RegExpExecArray | null {
  for (let match; (match = delimiters.exec(input)); ) {
    if (match[0] === '<') {
      const close = /\s*\/?>/y;
      close.lastIndex = replyHtmlAttributesEnd(input, match.index);
      if (!close.test(input)) continue;
      delimiters.lastIndex = close.lastIndex;
    }
    if (match[0].startsWith('<') && scanInside?.(input.slice(match.index, delimiters.lastIndex))) {
      delimiters.lastIndex = match.index + 1;
      continue;
    }
    return match;
  }
  return null;
}

function replyDelimiterEnds(input: string, tokens: RegExp) {
  const ends = new Map<number, number>();
  const delimiters = /\\[\\$()<\[\]`]|`+|\$+|[()\[\]]|[ \t]["']|<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>|<(?=[A-Za-z])/g;
  indexReplyCode(input, tokens, delimiters, ends);
  const indexedDollars = input.includes('$') && input.includes('](')
    ? indexReplyDollarMath(input, tokens, ends)
    : undefined;
  if (input.includes('\\(') || input.includes('\\[')) {
    const targets = input.includes('](') ? new Map(ends) : undefined;
    if (targets) indexReplyLinks(input, delimiters, targets, 'targets');
    type MathStart = { index: number; bracketDepth: number; urlEnd: number };
    const beforeLabels: Map<string, MathStart>[] = [];
    let mathStarts = new Map<string, MathStart>();
    const mathDelimiters = new RegExp(delimiters.source + '|https?://', 'gi');
    const urlToken = new RegExp(tokens.source, 'iy');
    let urlEnd = 0;
    let bracketDepth = 0;
    const isDisplayMath = createDisplayMathChecker(input);
    const containsMathCloser = (markup: string) => {
      if (!mathStarts.size) return false;
      for (const [part] of markup.matchAll(/\\[\\)\]]/g)) {
        if (mathStarts.has(part)) return true;
      }
      return false;
    };
    for (let match; (match = nextReplyDelimiter(input, mathDelimiters, containsMathCloser)); ) {
      const { 0: token, index } = match;
      if (token.startsWith('`')) {
        const close = ends.get(index);
        if (close === undefined) continue;
        beforeLabels.length = 0;
        mathStarts.clear();
        mathDelimiters.lastIndex = close + token.length;
      } else if (token.startsWith('$') && !mathStarts.size) {
        const close = (targets ?? ends).get(index);
        if (close !== undefined) mathDelimiters.lastIndex = close + 1;
      } else if (/^https?:/i.test(token)) {
        urlToken.lastIndex = index;
        if (urlToken.test(input)) urlEnd = urlToken.lastIndex;
      } else if (token === '[') {
        if (targets?.has(index)) {
          beforeLabels.push(mathStarts);
          const insideLabelMath = [...mathStarts.values()].some(start => start.bracketDepth > 0);
          if (!insideLabelMath) mathStarts = new Map();
        }
        bracketDepth++;
      } else if (token === ']') {
        if (bracketDepth > 0) bracketDepth--;
        if (input[index + 1] !== '(') continue;
        if (targets?.has(index)) mathStarts = beforeLabels.pop() ?? new Map();
        const close = targets?.get(index + 1);
        if (close !== undefined) mathDelimiters.lastIndex = close + 1;
      } else if (token === '\\(' || token === '\\[') {
        const closer = token === '\\(' ? '\\)' : '\\]';
        const previous = mathStarts.get(closer);
        const afterUrl = previous && previous.index < previous.urlEnd && index >= previous.urlEnd;
        if (!previous || afterUrl) mathStarts.set(closer, { index, bracketDepth, urlEnd });
      } else if (token === '\\)' || token === '\\]') {
        const opening = mathStarts.get(token);
        if (!opening) continue;
        const start = opening.index;
        mathStarts.delete(token);
        if (index === start + 2 || (token === '\\]' && !isDisplayMath(start, index + 2))) continue;
        ends.set(start, index + 1);
        bracketDepth = opening.bracketDepth;
        for (const [closer, other] of mathStarts) {
          if (other.index > start) mathStarts.delete(closer);
        }
      }
    }
  }
  indexReplyLinks(input, delimiters, ends, 'links');
  return { ends, indexedDollars };
}

function indexReplyLinks(input: string, delimiters: RegExp, ends: Map<number, number>, mode: 'targets' | 'links'): void {
  const parens: number[] = [];
  const brackets: number[] = [];
  const destinations: number[] = [];
  const angle = /[ \t]*<(?:\\.|[^<>\\])*>/y;
  const title = /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')(?=[ \t]*\))/y;
  const skipTargetPart = (pattern: RegExp, start: number) => {
    pattern.lastIndex = start;
    const match = pattern.exec(input);
    if (!match) return;
    if (mode === 'targets') {
      const mathEnd = match[0].search(/\\[)\]]/);
      if (mathEnd >= 0) {
        const rest = match[0].slice(mathEnd + 2);
        if (rest.includes('](') && /\\[(\[]|\$/.test(rest)) return;
      }
    }
    delimiters.lastIndex = pattern.lastIndex;
  };
  const containsMathTarget = mode === 'targets'
    ? (markup: string) => markup.includes('](') && /\\[)\]]/.test(markup)
    : undefined;
  for (let match; (match = nextReplyDelimiter(input, delimiters, containsMathTarget)); ) {
    const { 0: token, index } = match;
    const destination = destinations.at(-1) ?? -1;
    if (token.startsWith('<')) {
      ends.set(index, delimiters.lastIndex - 1);
    } else if (token.startsWith('`')) {
      const close = ends.get(index);
      if (destination < 0 && close !== undefined) delimiters.lastIndex = close + token.length;
    } else if (destination < 0 && (token.startsWith('$') || token === '\\(' || token === '\\[')) {
      const close = ends.get(index);
      if (close === undefined) continue;
      if (token.startsWith('$')) {
        const span = input.slice(index, close + 1);
        if (brackets.length && (crossesReplyLabel(span) || isPriceBeforeWrappedMath(input, span, close, ends))) {
          ends.delete(index);
          continue;
        }
        if (/[^\s\]]/.test(input.charAt(close + 1))) {
          const label = openReplyLabel(span);
          const startsLabelMath = span.endsWith('[' + token) && ends.has(close + 1 - token.length);
          if (label >= 0 && (!brackets.length || startsLabelMath) && looksLikeProseLink(span, label)) {
            if (mode === 'targets') ends.delete(index);
            continue;
          }
        }
      }
      delimiters.lastIndex = close + 1;
    } else if (token === ']' && input[index + 1] === '(') {
      if (destination < 0 || mode === 'targets') destinations.push(index + 1);
    } else if (token === '[' || token === ']') {
      if (destination >= 0) continue;
      if (token === '[') brackets.push(index);
      else brackets.pop();
    } else if (token === '(') {
      parens.push(index);
      if (index === destination) skipTargetPart(angle, index + 1);
    } else if (token === ')') {
      const open = parens.pop();
      if (open === destination) {
        destinations.pop();
        const label = destinations.length ? undefined : brackets.pop();
        if (label !== undefined) {
          ends.set(label, index);
          ends.set(destination - 1, index);
        }
      }
      if (open !== undefined) ends.set(open, index);
    } else if (!token.startsWith('\\')) {
      if (parens.at(-1) === destination) skipTargetPart(title, index + 1);
    }
  }
}

function closesInsideReplySpan(token: string, start: number, ends: ReadonlyMap<number, number>): boolean {
  for (const span of token.matchAll(/[\\\[\]]/g)) {
    const close = ends.get(start + span.index);
    if (close !== undefined && close >= start + token.length) return true;
  }
  return false;
}

function plainReplyLine(input: string): string {
  const literals: string[] = [];
  const keep = (text: string): string => {
    literals.push(text);
    return '<`' + (literals.length - 1) + '`>';
  };
  const linkBoundary = ' `link` ';
  const restore = (line: string) => line.replaceAll(linkBoundary, '')
    .replace(/<`(\d+)`>/g, (_, index) => literals[Number(index)]);
  const parts: string[] = [];
  const labels: number[] = [];
  const scanWithMaskedUrlDollars = input.includes('$')
    ? input.replace(/\{\s*https?:\/\/[^\s{}]*\s*\}/gi, url => url.replace(/\$/g, 'x'))
    : input;
  const escapedMarkers = new Map<string, string>();
  let hasUrlLabel = false;
  let cursor = 0;
  let afterUrl = -1;
  const tokens =
    /https?:\/\/(?:(?!\]\(|https?:\/\/)[^\s<>"'，。！？；：、）】》」』”’—–…])+|\\[\\!`(\[\]$*_~]|<|\$+|!?\[|\]|`+/gi;
  const { ends, indexedDollars } = replyDelimiterEnds(scanWithMaskedUrlDollars, tokens);
  while (cursor < input.length) {
    tokens.lastIndex = cursor;
    const match = tokens.exec(scanWithMaskedUrlDollars);
    if (!match) break;
    const index = match.index;
    const token = input.slice(index, tokens.lastIndex);
    const touchesUrl = cursor === afterUrl && /^[*_~]*$/.test(input.slice(cursor, index));
    if (touchesUrl && (token === '[' || token === '![')) {
      const end = ends.get(tokens.lastIndex - 1);
      if (end !== undefined) {
        let wrapWidth = 0;
        while (index - wrapWidth > cursor && input[index - 1 - wrapWidth] === input[end + 1 + wrapWidth]) wrapWidth++;
        parts.push(input.slice(cursor, index - wrapWidth), linkBoundary);
        cursor = index - wrapWidth;
        afterUrl = end + 1;
      }
    }
    parts.push(input.slice(cursor, index));
    cursor = tokens.lastIndex;
    if (/^https?:\/\//i.test(token)) {
      cursor = replyUrlEnd(token, index, ends, labels.length > 0);
      while (/[*_~]/.test(input.charAt(cursor - 1))) cursor--;
      afterUrl = cursor;
      parts.push(input.slice(index, cursor));
      continue;
    }
    if (token === '<' || token === '\\(' || token === '\\[') {
      const close = ends.get(index);
      if (close !== undefined) {
        cursor = close + 1;
        parts.push(keep(input.slice(index, cursor)));
        continue;
      }
    }
    if (token.startsWith('$')) {
      const close = indexedDollars?.has(index)
        ? ends.get(index)
        : replyDollarMathClose(scanWithMaskedUrlDollars, index, token);
      if (close !== undefined) {
        const formula = input.slice(index, close + 1);
        if (!closesInsideReplySpan(formula, index, ends)) {
          parts.push(keep(formula));
          cursor = close + 1;
          continue;
        }
      }
      parts.push(token);
      continue;
    }
    if (token === '\\`' || token === '\\\\') {
      parts.push(keep(token.charAt(1)));
      continue;
    }
    if (token.startsWith('\\') && /[*_~]/.test(token.charAt(1))) {
      const literal = escapedMarkers.get(token[1]) ?? keep(token);
      if (/[*_~]/.test(input.charAt(cursor))) escapedMarkers.set(token[1], literal);
      parts.push(literal);
      continue;
    }
    if (token.startsWith('`')) {
      const close = ends.get(index);
      if (close === undefined) continue;
      const body = input.slice(cursor, close);
      parts.push(keep(body.startsWith(' ') && body.endsWith(' ') && body.trim() ? body.slice(1, -1) : body));
      cursor = close + token.length;
      continue;
    }
    if (token === '[' || token === '![') {
      labels.push(parts.length);
    } else if (token === ']') {
      const label = labels.pop();
      const close = input[cursor] === '(' ? ends.get(cursor) : undefined;
      if (label !== undefined && close !== undefined) {
        const labelText = parts.splice(label + 1).join('');
        hasUrlLabel ||= /https?:\/\//i.test(labelText);
        const plainLabel = protectReplyUrls(labelText, keep, 'label', escapedMarkers);
        parts[label] = keep(restore(plainLabel));
        cursor = close + 1;
        if (touchesUrl) afterUrl = cursor;
        continue;
      }
    }
    parts.push(token);
  }
  parts.push(input.slice(cursor));
  const plain = protectReplyUrls(parts.join(''), keep, hasUrlLabel ? 'lineWithUrlLabel' : 'line', escapedMarkers)
    .replace(/(\*\*|__)/g, '')
    .replace(/(^|[\s(（【《「『“‘—–…])[*_]([^*_\s][^*_]*)[*_](?=$|[\s.,;:!?)，。！？；：、）】》」』”’—–…\u3040-\u30ff\u3400-\u9fff])/g, '$1$2');
  return restore(plain);
}

function canFlankReplyMarker(inside: string, outside: string): boolean {
  const text = /[^\s\p{P}\p{S}]$/u;
  return /\S$/u.test(inside) && (text.test(inside) || !text.test(outside));
}

function startsNextLabelEmphasis(token: string, next: number): boolean {
  const match = /^([^*_~]+)(\*+|_+|~~)([^*_~]+)\2/.exec(token.slice(next));
  if (!match || !/[\p{L}\p{N}]/u.test(match[3])) return false;
  return match[2][0] !== '_' || !/[\p{L}\p{N}]$/u.test(match[1]);
}

function beforeReplyUrlPunctuation(token: string, end = token.length): number {
  while (end > 0 && '.,;:!?)]'.includes(token[end - 1])) end--;
  return end;
}

function lastPairedUrlBracketEnd(token: string, limit: number): number {
  const depth = { ')': 0, ']': 0 };
  let end = 0;
  for (let i = 0; i < limit; i++) {
    const ch = token[i];
    if (ch === '(') depth[')']++;
    else if (ch === '[') depth[']']++;
    else if ((ch === ')' || ch === ']') && depth[ch]) {
      depth[ch]--;
      end = i + 1;
    }
  }
  return end;
}

const REPLY_CJK_TEXT = /^[\u3040-\u30ff\u3400-\u9fff]+$/;
const REPLY_WRAPPER_END = /[*_~)\]>]$/;

function canCloseUrlBeforeCjk(token: string, offset: number, after: string, innerMarkers: readonly string[]): boolean {
  const wrapper = token[offset - 1];
  let edge = offset;
  if (REPLY_WRAPPER_END.test(wrapper)) {
    while (token[edge - 1] === wrapper) edge--;
  }
  if (canFlankReplyMarker(token.slice(edge - 2, edge), after)) return true;
  if (!innerMarkers.length) return false;
  const innerEnd = beforeReplyUrlPunctuation(token, offset);
  return innerMarkers.some(marker => token.endsWith(marker, innerEnd));
}

function replyUrlSuffixStart(
  token: string,
  open: ReadonlyMap<string, readonly number[]>,
  insideLabel: boolean,
  nextIsUrl: boolean,
  literalOpeners: Set<number>,
): number {
  let end = beforeReplyUrlPunctuation(token);
  if (!open.size) return end;
  const markers = [...open.keys()];
  const innerMarkers = markers.length > 1 || open.get(markers[0])!.length > 1 ? markers : [];
  const wrappedAtEnd = markers.some(marker => token.endsWith(marker, end));
  const opensNextUrl = nextIsUrl && /[^\p{L}\p{N}*_~][*_~]+$/u.test(token);
  const openStars = (open.get('*')?.length ?? 0) + 2 * (open.get('**')?.length ?? 0);
  for (const { 0: run, index: offset } of token.matchAll(/\*+|_+|~+/g)) {
    if (run.endsWith('~~~')) continue;
    const next = offset + run.length;
    const after = token.charAt(next);
    const beforeCjk = REPLY_CJK_TEXT.test(after);
    if (beforeCjk && !insideLabel && !canCloseUrlBeforeCjk(token, offset, after, innerMarkers)) {
      for (const pending of open.values()) literalOpeners.add(pending[pending.length - 1]);
      continue;
    }
    if (!markers.some(marker => run.endsWith(marker))) continue;
    if (beforeCjk) {
      if (run[0] !== '_') return next;
      if (!wrappedAtEnd || nextIsUrl) end = next;
      continue;
    }
    if (!insideLabel || !/[!-~]/.test(after)) continue;
    if (/[A-Za-z0-9]/.test(after)) {
      const nested = end === offset && run[0] === '*';
      if (run[0] === '_' || (!nested && /[\p{P}\p{S}]/u.test(token[offset - 1]))) continue;
      if (run[0] === '*' && run.length % 3 !== 0 && (openStars + run.length) % 3 === 0) continue;
    }
    if (startsNextLabelEmphasis(token, next)) return next;
    if (!wrappedAtEnd || opensNextUrl) end = next;
  }
  return end;
}

function protectReplyUrls(
  line: string,
  keep: (text: string) => string,
  context: 'label' | 'line' | 'lineWithUrlLabel',
  escapedMarkers: ReadonlyMap<string, string>,
): string {
  const output: string[] = [];
  const escapedWidths = new Map<number, number>();
  const open = new Map<string, number[]>();
  const literalOpeners = new Set<number>();
  const preserveUnpaired = (marker: string, start: number) => {
    for (const [inner, pending] of open) {
      if (marker !== '~~' && inner !== '~~') continue;
      while (pending.length && pending[pending.length - 1] > start) {
        output[pending.pop()!] = keep(inner);
      }
      if (!pending.length) open.delete(inner);
    }
  };
  const close = (marker: string, suffix?: [string, number][]): boolean => {
    const positions = open.get(marker);
    if (!positions?.length) return false;
    const start = positions.pop()!;
    literalOpeners.delete(start);
    output[start] = '';
    if (!positions.length) open.delete(marker);
    if (marker === '~~' || open.has('~~')) {
      if (suffix) suffix.push([marker, start]);
      else preserveUnpaired(marker, start);
    }
    return true;
  };
  let openedUntil = -1;
  const recordOpen = (marker: string, offset: number, escapedWidth = 0) => {
    const positions = open.get(marker) ?? [];
    positions.push(output.length);
    open.set(marker, positions);
    if (escapedWidth) escapedWidths.set(output.length, escapedWidth);
    output.push(escapedWidth ? keep(marker) : marker);
    openedUntil = offset + marker.length;
  };
  const canCloseUrlRun = (char: string, width: number): boolean => {
    const pair = char + char;
    const singles = open.get(char);
    const doubles = open.get(pair);
    while (escapedWidths.size) {
      const single = singles?.at(-1) ?? -1;
      const double = doubles?.at(-1) ?? -1;
      const escapedWidth = escapedWidths.get(Math.max(single, double));
      if (!escapedWidth || escapedWidth === width) break;
      const pending = (singles?.length ?? 0) + 2 * (doubles?.length ?? 0);
      if (pending <= escapedWidth) return false;
      const marker = single > double ? char : pair;
      const positions = open.get(marker)!;
      escapedWidths.delete(positions.pop()!);
      if (!positions.length) open.delete(marker);
    }
    return true;
  };
  let textStart = 0;
  const appendText = (index: number) => {
    const start = textStart;
    for (const { 0: run, index: offset } of line.slice(start, index).matchAll(/\*+|_+|(?<!~)~~(?!~)/g)) {
      const at = start + offset;
      const prefix = line.slice(textStart, at);
      output.push(prefix);
      textStart = at + run.length;
      const before = line.charAt(at - 1);
      if (run === '~~') {
        const after = line.charAt(textStart);
        const canOpen = canFlankReplyMarker(after, before);
        if ((!canOpen || at !== openedUntil) && canFlankReplyMarker(before, after) && close(run)) continue;
        if (canOpen) recordOpen(run, at);
        else output.push(run);
        continue;
      }
      const after = textStart < line.length ? String.fromCodePoint(line.codePointAt(textStart)!) : '';
      const underscore = run[0] === '_';
      const joinsUrls = start > 0 && textStart === index && REPLY_CJK_TEXT.test(line.slice(start, at));
      const boundary = joinsUrls || !/[\p{L}\p{N}]\p{M}*$/u.test(prefix);
      const followedByText = /[^\s\p{P}\p{S}]/u.test(after);
      const canOpen = boundary ? /\S/.test(after) : run[0] === '*' && followedByText;
      const insideWord = underscore && !boundary && /[\p{L}\p{N}\p{M}]/u.test(after);
      const afterPunctuation = /[\p{P}\p{S}]$/u.test(prefix || before);
      const escaped = escapedMarkers.get(run[0]);
      const afterEscape = escaped && prefix.endsWith(escaped) && at - escaped.length !== openedUntil;
      const wordBeforeEscape = afterEscape && /[\p{L}\p{N}]\p{M}*$/u.test(prefix.slice(0, -escaped.length));
      const glob = afterEscape && !wordBeforeEscape && /^[./]\S/.test(line.slice(textStart));
      const wrapped = !underscore && literalOpeners.size > 0 && REPLY_WRAPPER_END.test(before) && REPLY_CJK_TEXT.test(after);
      const canClose = /\S/.test(before) && !insideWord && !glob
        && (!afterPunctuation || !followedByText || wrapped || (!underscore && wordBeforeEscape));
      for (let i = 0; i < run.length; i += 2) {
        const marker = run.slice(i, i + 2);
        if (canClose && at + i !== openedUntil && close(marker)) continue;
        if (canOpen) recordOpen(marker, at + i, afterEscape ? run.length : 0);
        else output.push(keep(marker));
      }
    }
    output.push(line.slice(textStart, index));
  };
  const urls = /https?:\/\/(?:(?!https?:\/\/)[^\s<>"'，。！？；：、）】》」』”’—–…]|(?<![*_~])[，。！？；：、）】》」』”’—–…][\p{L}\p{M}\p{N}./%+-]*\/(?=[*_~]+[\u3040-\u30ff\u3400-\u9fff]))+/giu;
  for (const { 0: token, index } of line.matchAll(urls)) {
    appendText(index);
    const nextIsUrl = open.size > 0 && /^https?:\/\//i.test(line.slice(index + token.length));
    const suffixStart = replyUrlSuffixStart(token, open, context === 'label', nextIsUrl, literalOpeners);
    let end = suffixStart;
    const suffix: [string, number][] = [];
    let literalSuffix = '';
    let bracketEnd: number | undefined;
    let outer: { start: number; width: number } | undefined;
    while (open.size && end > 0 && /[*_~]/.test(token[end - 1])) {
      const char = token[end - 1];
      let start = end - 1;
      while (token[start - 1] === char) start--;
      let slash = start;
      while (token[slash - 1] === '\\') slash--;
      const first = start + ((start - slash) % 2);
      const width = end - first;
      const singles = open.get(char);
      const doubles = width >= 2 ? open.get(char + char) : undefined;
      if (outer) {
        bracketEnd ??= lastPairedUrlBracketEnd(token, suffixStart);
        if (end < bracketEnd) break;
        const innerStart = Math.max(singles?.at(-1) ?? -1, doubles?.at(-1) ?? -1);
        if (innerStart < outer.start || (innerStart === outer.start && end - start > outer.width)) break;
      }
      const outerStart = Math.min(singles?.[0] ?? Infinity, doubles?.[0] ?? Infinity);
      if (char === '~') {
        if (width === 2 && close('~~', suffix)) end = first;
      } else if (width && canCloseUrlRun(char, width)) {
        while (end - first >= 2 && close(char + char, suffix)) end -= 2;
        while (end > first && close(char, suffix)) end--;
      }
      const next = end === start ? beforeReplyUrlPunctuation(token, start) : start;
      outer = next < start ? { start: outerStart, width } : undefined;
      literalSuffix = token.slice(next, end) + literalSuffix;
      end = next;
    }
    for (const [marker, start] of suffix) preserveUnpaired(marker, start);
    output.push(keep(token.slice(0, end) + literalSuffix));
    textStart = index + suffixStart;
  }
  if (context !== 'line' || literalOpeners.size || escapedMarkers.size || line.includes('~~', textStart)) {
    appendText(line.length);
  } else output.push(line.slice(textStart));
  for (const position of literalOpeners) {
    const marker = output[position];
    if (/^[*_]{1,2}$/.test(marker)) output[position] = keep(marker);
  }
  const unclosedStrike = open.get('~~')?.[0];
  if (unclosedStrike !== undefined) preserveUnpaired('~~', unclosedStrike);
  return output.join('');
}

export function botGroupLiveTaskReplyLine(reply: string): string {
  for (const raw of reply.split(/\r?\n/)) {
    const line = plainReplyLine(stripMarkdownBlockPrefixes(raw));
    const text = clip(line, LINE_MAX);
    if (text) return text;
  }
  return '';
}

export function buildBotGroupLiveTaskCard(view: BotGroupLiveTaskView, labels: BotGroupLiveTaskCardLabels) {
  const title = clip(view.title, TITLE_MAX) || clip(labels.untitled, TITLE_MAX);
  const summary = view.summary ? clip(view.summary, LINE_MAX) : '';
  return {
    type: 'card' as const,
    namespace: BOT_GROUP_TASK_NAMESPACE,
    schemaRevision: BOT_GROUP_LIVE_TASK_SCHEMA_REVISION,
    fallback: `[${labels.task}] ${title} · ${labels.states[view.state]}${summary ? ` · ${summary}` : ''}${view.prUrl ? ` · ${view.prUrl}` : ''}`,
    data: { taskId: view.taskId, deviceId: view.deviceId, title, state: view.state,
      requesterName: clip(view.requesterName, NAME_MAX), botName: clip(view.botName, NAME_MAX),
      ...(view.prUrl && PR_URL.test(view.prUrl) ? { prUrl: view.prUrl } : {}), ...(summary ? { summary } : {}) },
  };
}

export function readBotGroupLiveTaskCard(block: unknown): BotGroupLiveTaskView | null {
  if (!block || typeof block !== 'object') return null;
  const value = block as { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown };
  if (value.type !== 'card' || value.namespace !== BOT_GROUP_TASK_NAMESPACE
    || value.schemaRevision !== BOT_GROUP_LIVE_TASK_SCHEMA_REVISION) return null;
  return parseBotGroupLiveTaskView(value.data);
}

export function readBotGroupLiveTaskCards(blocks: readonly unknown[]): BotGroupLiveTaskView[] {
  const seen = new Set<string>();
  const cards: BotGroupLiveTaskView[] = [];
  for (const block of blocks) {
    const card = readBotGroupLiveTaskCard(block);
    if (!card || seen.has(card.taskId)) continue;
    seen.add(card.taskId);
    cards.push(card);
  }
  return cards;
}

export function parseBotGroupLiveTaskView(value: unknown): BotGroupLiveTaskView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (typeof data.taskId !== 'string' || !/^[\w-]{1,128}$/.test(data.taskId)) return null;
  if (data.deviceId !== null && (typeof data.deviceId !== 'string' || !/^[\w.:-]{1,128}$/.test(data.deviceId))) return null;
  const state = data.state;
  if (typeof state !== 'string' || !LIVE_STATES.includes(state as BotGroupLiveTaskState)) return null;
  if (typeof data.title !== 'string' || typeof data.requesterName !== 'string' || typeof data.botName !== 'string') return null;
  if (data.prUrl !== undefined && (typeof data.prUrl !== 'string' || !PR_URL.test(data.prUrl))) return null;
  if (data.summary !== undefined && typeof data.summary !== 'string') return null;
  const summary = typeof data.summary === 'string' ? clip(data.summary, LINE_MAX) : '';
  return { taskId: data.taskId, deviceId: data.deviceId as string | null, title: clip(data.title, TITLE_MAX),
    state: state as BotGroupLiveTaskState, requesterName: clip(data.requesterName, NAME_MAX), botName: clip(data.botName, NAME_MAX),
    ...(data.prUrl ? { prUrl: data.prUrl as string } : {}), ...(summary ? { summary } : {}) };
}
