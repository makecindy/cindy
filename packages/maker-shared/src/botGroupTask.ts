import type { BotGroupMessageView } from './botGroupChat';
import { readBotCollaborationMeta, type BotCollaborationMeta } from './botCollaboration';
import { stripBotGroupAttachmentLinks } from './botGroupAttachmentLinks';
import { botGroupOwnWords } from './botGroupSelectionQuote.js';
import { createDisplayMathChecker } from './mathMarkdown';
import { isMarkdownWrapOpenBoundary } from './urlTextBoundary';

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

function isPriceBeforeUrl(token: string): boolean {
  return /^\$\d/.test(token) && /https?:\/\//i.test(token) && !/\\[a-zA-Z\\]/.test(token);
}

function replyDollarMathClose(input: string, index: number, delimiter: string): number | undefined {
  const body = /((?:\\[^`]|[^\\`$])+)(\$+)/y;
  body.lastIndex = index + delimiter.length;
  const match = body.exec(input);
  if (!match || match[2] !== delimiter || !/\S/.test(match[1])) return undefined;
  if (delimiter === '$' && (/^\s|\s$/.test(match[1]) || /\d/.test(input.charAt(body.lastIndex)))) return undefined;
  if (isPriceBeforeUrl(input.slice(index, body.lastIndex))) return undefined;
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

function replyDelimiterEnds(input: string, tokens: RegExp) {
  const ends = new Map<number, number>();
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
  const delimiters = /\\[\\$()\[\]`]|`+|\$+|[()\[\]]|[ \t]["']|<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/g;
  const indexedDollars = input.includes('$') && input.includes('](')
    ? indexReplyDollarMath(input, tokens, ends)
    : undefined;
  if (input.includes('\\(') || input.includes('\\[')) {
    const targets = input.includes('](') ? new Map(ends) : undefined;
    if (targets) indexReplyLinks(input, delimiters, targets, 'targets');
    type MathStart = { index: number; bracketDepth: number };
    const beforeLabels: Map<string, MathStart>[] = [];
    let mathStarts = new Map<string, MathStart>();
    let bracketDepth = 0;
    const isDisplayMath = createDisplayMathChecker(input);
    for (let match; (match = delimiters.exec(input)); ) {
      const { 0: token, index } = match;
      if (token.startsWith('`')) {
        const close = ends.get(index);
        if (close === undefined) continue;
        beforeLabels.length = 0;
        mathStarts.clear();
        delimiters.lastIndex = close + token.length;
      } else if (token.startsWith('$') && !mathStarts.size) {
        const close = (targets ?? ends).get(index);
        if (close !== undefined) delimiters.lastIndex = close + 1;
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
        if (close !== undefined) delimiters.lastIndex = close + 1;
      } else if (token === '\\(' || token === '\\[') {
        const closer = token === '\\(' ? '\\)' : '\\]';
        if (!mathStarts.has(closer)) mathStarts.set(closer, { index, bracketDepth });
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
  for (let match; (match = delimiters.exec(input)); ) {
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
    return '`' + (literals.length - 1) + '`';
  };
  const linkBoundary = ' `link` ';
  const restore = (line: string) => line.replaceAll(linkBoundary, '')
    .replace(/`(\d+)`/g, (_, index) => literals[Number(index)]);
  const parts: string[] = [];
  const labels: number[] = [];
  const scanWithMaskedUrlDollars = input.includes('$')
    ? input.replace(/\{\s*https?:\/\/[^\s{}]*\s*\}/gi, url => url.replace(/\$/g, 'x'))
    : input;
  let hasUrlLabel = false;
  let cursor = 0;
  let afterUrl = -1;
  const tokens =
    /https?:\/\/(?:(?!\]\(|https?:\/\/)[^\s`<>"'，。！？；：、）】》」』”’—–…])+|\\(?:[\\!`(\[\]$]|\*+|_+|~+)|<|\$+|!?\[|\]|`+/gi;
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
      for (const { 0: opener, index: offset } of token.matchAll(/\\[\\!]|!?\[/g)) {
        if (!opener.endsWith('[') || !ends.has(index + offset + opener.length - 1)) continue;
        cursor = index + offset;
        break;
      }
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
      parts.push(keep(token));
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
        const plainLabel = protectReplyUrls(labelText, keep, true);
        parts[label] = keep(restore(plainLabel));
        cursor = close + 1;
        if (touchesUrl) afterUrl = cursor;
        continue;
      }
    }
    parts.push(token);
  }
  parts.push(input.slice(cursor));
  const plain = protectReplyUrls(parts.join(''), keep, hasUrlLabel)
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/(^|[\s(（【《「『“‘—–…])[*_]([^*_\s][^*_]*)[*_](?=$|[\s.,;:!?)，。！？；：、）】》」』”’—–…\u3040-\u30ff\u3400-\u9fff])/g, '$1$2');
  return restore(plain);
}

function protectReplyUrls(line: string, keep: (text: string) => string, scanTrailingText: boolean): string {
  const output: string[] = [];
  const open = new Map<string, number[]>();
  const cjk = /^[\u3040-\u30ff\u3400-\u9fff]+$/;
  const close = (marker: string): boolean => {
    const positions = open.get(marker);
    if (!positions?.length) return false;
    output[positions.pop()!] = '';
    if (!positions.length) open.delete(marker);
    return true;
  };
  let openedUntil = -1;
  let textStart = 0;
  const appendText = (index: number) => {
    const start = textStart;
    for (const { 0: run, index: offset } of line.slice(start, index).matchAll(/\*+|_+|~~/g)) {
      const at = start + offset;
      const prefix = line.slice(textStart, at);
      output.push(prefix);
      textStart = at + run.length;
      const before = line.charAt(at - 1);
      const after = textStart < line.length ? String.fromCodePoint(line.codePointAt(textStart)!) : '';
      const underscore = run[0] === '_';
      const joinsUrls = start > 0 && textStart === index && cjk.test(line.slice(start, at));
      const boundary = run === '~~'
        ? isMarkdownWrapOpenBoundary(before)
        : joinsUrls || !/[\p{L}\p{N}]\p{M}*$/u.test(prefix);
      const followedByText = /[^\s\p{P}\p{S}]/u.test(after);
      const canOpen = boundary ? /\S/.test(after) : run[0] === '*' && followedByText;
      const insideWord = underscore && !boundary && /[\p{L}\p{N}\p{M}]/u.test(after);
      const afterPunctuation = /[\p{P}\p{S}]$/u.test(prefix || before);
      const canClose = /\S/.test(before) && !insideWord && (!afterPunctuation || !followedByText);
      for (let i = 0; i < run.length; i += 2) {
        const marker = run.slice(i, i + 2);
        if (canClose && at + i !== openedUntil && close(marker)) continue;
        if (canOpen) {
          const positions = open.get(marker) ?? [];
          positions.push(output.length);
          open.set(marker, positions);
          output.push(marker);
          openedUntil = at + i + marker.length;
        } else {
          output.push(marker === '~~' ? marker : keep(marker));
        }
      }
    }
    output.push(line.slice(textStart, index));
  };
  for (const { 0: token, index } of line.matchAll(/https?:\/\/(?:(?!https?:\/\/)[^\s`<>"'，。！？；：、）】》」』”’—–…])+/gi)) {
    appendText(index);
    let end = token.length;
    while (end > 0 && '.,;:!?)]'.includes(token.charAt(end - 1))) end--;
    if (open.size) {
      const markers = [...open.keys()];
      const wrappedAtEnd = markers.some(marker => token.endsWith(marker, end));
      const nextIsUrl = /^https?:\/\//i.test(line.slice(index + token.length));
      for (const { 0: run, index: offset } of token.matchAll(/[*_~]+/g)) {
        const next = offset + run.length;
        if (!cjk.test(token.charAt(next)) || !markers.some(marker => run.endsWith(marker))) continue;
        if (!run.endsWith('_')) {
          end = next;
          break;
        }
        if (!wrappedAtEnd || nextIsUrl) end = next;
      }
    }
    const suffixStart = end;
    let literalSuffix = '';
    while (open.size && end > 0) {
      if (close(token.slice(end - 2, end))) end -= 2;
      else if (close(token.charAt(end - 1))) end--;
      else if (/[*_~]/.test(token.charAt(end - 1))) {
        end--;
        literalSuffix = token.charAt(end) + literalSuffix;
      } else break;
    }
    output.push(keep(token.slice(0, end) + literalSuffix));
    textStart = index + suffixStart;
  }
  if (scanTrailingText) appendText(line.length);
  else output.push(line.slice(textStart));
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
