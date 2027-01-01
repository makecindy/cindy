import { forwardedRequestDisplayText } from '@cindy/maker-shared/message-source';
import {
  foldConversationSearchCase,
  parseConversationSearchQuery,
} from '@cindy/maker-shared/conversation-search';
import {
  extractCompoundSearchTokens,
  type ConversationSearchContentHit,
  type ConversationSearchResultItem,
  type ConversationSearchSessionSummary,
  type ConversationSearchSortBy,
} from '../../shared/conversationSearch.js';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { fuzzyMatch, type FuzzyMatchResult } from '../../shared/fuzzyMatch.js';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn.js';
import {
  isOrcaCommunicationObject,
  isSingleKeyTextObject,
  isSingleTextBlockObject,
  isStructuredAssistantContentObject,
  isStructuredContentBlockArray,
  isStructuredUserContentObject,
} from '../../shared/messageContentShape.js';

export type FuzzyTitleMatch = FuzzyMatchResult;

export function fuzzyTitleMatch(title: string, query: string): FuzzyTitleMatch | null {
  return fuzzyMatch(title, query.trim());
}

export interface MergeConversationSearchArgs {
  titleMatches: Array<{
    session: ConversationSearchSessionSummary;
    score: number;
    indices: number[];
  }>;
  contentHits: Array<{
    session: ConversationSearchSessionSummary;
    hit: ConversationSearchContentHit;
  }>;
  limit: number;
  sortBy?: ConversationSearchSortBy;
}

export interface ContentSearchPage<THit extends { sessionId: string }> {
  hits: THit[];
  vectorUsed: boolean;
  vectorSkipReason: string | null;
  poolCapped: boolean;
  nextOffset: number | null;
}

export interface CollectContentHitsArgs<THit extends { sessionId: string }> {
  maxPages: number;
  pageLimit: number;
  targetUniqueSessions: number;
  fetchPage: (args: { limit: number; offset: number }) => Promise<ContentSearchPage<THit>>;
}

export async function collectContentHitsUntilUniqueSessions<THit extends { sessionId: string }>({
  maxPages,
  pageLimit,
  targetUniqueSessions,
  fetchPage,
}: CollectContentHitsArgs<THit>): Promise<Omit<ContentSearchPage<THit>, 'nextOffset'>> {
  const hits: THit[] = [];
  const uniqueSessionIds = new Set<string>();
  let offset = 0;
  let vectorUsed = false;
  let vectorSkipReason: string | null = null;
  let poolCapped = false;

  for (let page = 0; page < maxPages; page += 1) {
    const content = await fetchPage({ limit: pageLimit, offset });
    hits.push(...content.hits);
    for (const hit of content.hits) uniqueSessionIds.add(hit.sessionId);
    vectorUsed ||= content.vectorUsed;
    vectorSkipReason = vectorSkipReason ?? content.vectorSkipReason;
    poolCapped ||= content.poolCapped;

    if (uniqueSessionIds.size >= targetUniqueSessions || content.nextOffset === null) {
      break;
    }
    offset = content.nextOffset;
  }

  return { hits, vectorUsed, vectorSkipReason, poolCapped };
}

export function mergeConversationSearchResults({
  titleMatches,
  contentHits,
  limit,
  sortBy = 'relevance',
}: MergeConversationSearchArgs): ConversationSearchResultItem[] {
  const bySessionId = new Map<string, ConversationSearchResultItem>();

  for (let i = 0; i < titleMatches.length; i += 1) {
    const match = titleMatches[i];
    bySessionId.set(match.session.id, {
      session: match.session,
      matchKind: 'title',
      titleMatchIndices: match.indices,
      titleScore: match.score,
      contentHit: null,
      contentHits: [],
      rankScore: 2_000_000 + match.score * 100 - i,
    });
  }

  for (let i = 0; i < contentHits.length; i += 1) {
    const { session, hit } = contentHits[i];
    const existing = bySessionId.get(session.id);
    if (existing) {
      existing.contentHits = insertContentHit(existing.contentHits, hit);
      existing.contentHit = existing.contentHits[0] ?? null;
      if (existing.titleScore !== null) {
        existing.matchKind = 'both';
        existing.rankScore += 50_000 + hit.score * 10;
      } else {
        const candidateRankScore = 1_000_000 + hit.score * 10 - i;
        if (candidateRankScore > existing.rankScore) {
          existing.rankScore = candidateRankScore;
        }
      }
      continue;
    }
    bySessionId.set(session.id, {
      session,
      matchKind: 'content',
      titleMatchIndices: [],
      titleScore: null,
      contentHit: hit,
      contentHits: [hit],
      rankScore: 1_000_000 + hit.score * 10 - i,
    });
  }

  return sortConversationSearchResults([...bySessionId.values()], sortBy).slice(0, limit);
}

function insertContentHit(
  hits: ConversationSearchContentHit[],
  hit: ConversationSearchContentHit,
): ConversationSearchContentHit[] {
  if (hits.some((item) => item.messageId === hit.messageId)) return hits;
  return [...hits, hit].sort((a, b) =>
    b.score - a.score ||
    Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    a.messageId.localeCompare(b.messageId),
  );
}

export function sortConversationSearchResults(
  results: ConversationSearchResultItem[],
  sortBy: ConversationSearchSortBy = 'relevance',
): ConversationSearchResultItem[] {
  return results.sort((a, b) => {
    if (sortBy === 'activityDesc') {
      return (
        activityMs(b.session) - activityMs(a.session) ||
        relevanceCompare(a, b)
      );
    }
    if (sortBy === 'activityAsc') {
      return (
        activityMs(a.session) - activityMs(b.session) ||
        relevanceCompare(a, b)
      );
    }
    return relevanceCompare(a, b);
  });
}

function relevanceCompare(a: ConversationSearchResultItem, b: ConversationSearchResultItem): number {
  const groupA = a.matchKind === 'title' || a.matchKind === 'both' ? 1 : 0;
  const groupB = b.matchKind === 'title' || b.matchKind === 'both' ? 1 : 0;
  return (
    groupB - groupA ||
    b.rankScore - a.rankScore ||
    activityMs(b.session) - activityMs(a.session) ||
    a.session.id.localeCompare(b.session.id)
  );
}

function activityMs(session: ConversationSearchSessionSummary): number {
  const value = session.updatedAt;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function textPreview(value: unknown, max = 180): string {
  const text = extractText(value).replace(/\s+/g, ' ').trim();
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('').replace(/\s+$/u, '')}...`;
}

export interface NormalizedConversationContentPreview {
  preview: string;
  snippet: string | null;
  keywordMatchedVisibleText: boolean;
}

export function normalizeConversationContentPreview(
  role: string,
  content: unknown,
  query: string,
  max = 180,
  agentMeta?: string | null,
  options?: { alreadyProjected?: boolean },
): NormalizedConversationContentPreview {
  const visibleText = visibleMessageTextForConversationSearch(role, content, agentMeta, options);
  const anchor = primaryKeywordRange(visibleText, query);
  const snippet = anchor ? visibleSnippet(visibleText, anchor, max) : null;
  return {
    preview: textPreview(visibleText, max),
    snippet,
    keywordMatchedVisibleText: anchor !== null,
  };
}

export function visibleMessageTextForConversationSearch(
  role: string,
  content: unknown,
  agentMeta?: string | null,
  options?: { alreadyProjected?: boolean },
): string {
  const text = visibleMessageText(role, content, options);
  const meta = tryParseJsonLike(agentMeta ?? '') as { origin?: { kind?: unknown } } | null;
  const displayText = role === 'user' && meta?.origin?.kind === 'session'
    ? forwardedRequestDisplayText(text) : text;
  return displayText.replace(/\s+/g, ' ').trim();
}

function tryUnwrapSerializedJsonString(value: string): string | null {
  if (
    value.length < 2 ||
    value[0] !== '"' ||
    value[value.length - 1] !== '"' ||
    value !== value.trim()
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function roleVisibleTextFromParsedString(role: string, raw: string, parsed: unknown): string {
  if (role === 'user') {
    if (
      isStructuredUserContentObject(parsed) ||
      isOrcaCommunicationObject(parsed) ||
      isSingleTextBlockObject(parsed) ||
      isStructuredContentBlockArray(parsed)
    ) {
      return userVisibleText(parsed);
    }
    return isSyntheticTriggerText(raw) ? '' : raw;
  }
  if (role === 'assistant') {
    if (isStructuredContentBlockArray(parsed)) {
      return textBlocksText(parsed);
    }
    if (isSingleTextBlockObject(parsed) || isSingleKeyTextObject(parsed)) {
      return parsed.text;
    }
    if (isStructuredAssistantContentObject(parsed)) {
      return assistantVisibleText(parsed);
    }
    return raw;
  }
  return roleVisibleText(role, parsed);
}

export function visibleMessageText(
  role: string,
  content: unknown,
  options?: { preserveWhitespace?: boolean; alreadyProjected?: boolean },
): string {
  let rawText: string;
  if (typeof content === 'string') {
    if (options?.alreadyProjected) {
      rawText = roleVisibleText(role, content);
    } else {
      const unwrapped = tryUnwrapSerializedJsonString(content);
      if (unwrapped !== null) {
        rawText = role === 'user' && isSyntheticTriggerText(unwrapped) ? '' : unwrapped;
      } else {
        const parsed = tryParseJsonLike(content);
        rawText =
          parsed === content
            ? roleVisibleText(role, content)
            : roleVisibleTextFromParsedString(role, content, parsed);
      }
    }
  } else {
    rawText = roleVisibleText(role, content);
  }
  const text = role === 'assistant' ? stripInternalWebCitations(rawText) : rawText;
  return options?.preserveWhitespace ? text : text.trim();
}

function roleVisibleText(role: string, content: unknown): string {
  if (role === 'user') return userVisibleText(content);
  if (role === 'assistant') return assistantVisibleText(content);
  if (role === 'ask_user') return askUserVisibleText(content);
  if (role === 'plan_review') return planReviewVisibleText(content);
  return extractText(content);
}

function userVisibleText(content: unknown): string {
  const text = userVisibleTextRaw(content);
  return isSyntheticTriggerText(text) ? '' : text;
}

function userVisibleTextRaw(content: unknown): string {
  if (typeof content === 'string') return content;
  const blocksText = textBlocksText(content);
  if (blocksText) return blocksText;
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    return preferredObjectText(obj);
  }
  return '';
}

function assistantVisibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  const blocksText = textBlocksText(content);
  if (blocksText) return blocksText;
  if (
    content &&
    typeof content === 'object' &&
    (content as { type?: unknown }).type === 'text' &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text;
  }
  return extractText(content);
}

function askUserVisibleText(content: unknown): string {
  if (!content || typeof content !== 'object') return typeof content === 'string' ? content : '';
  const obj = content as Record<string, unknown>;
  const parts: string[] = [];
  const questions = obj.questions;
  if (Array.isArray(questions)) {
    for (const question of questions) {
      if (
        question &&
        typeof question === 'object' &&
        typeof (question as { question?: unknown }).question === 'string'
      ) {
        parts.push((question as { question: string }).question);
      }
    }
  }
  if (typeof obj.question === 'string') parts.push(obj.question);
  if (obj.answers && typeof obj.answers === 'object') {
    for (const answer of Object.values(obj.answers)) {
      if (typeof answer === 'string') parts.push(answer);
    }
  }
  if (typeof obj.reply === 'string') parts.push(obj.reply);
  return parts.join('\n');
}

function planReviewVisibleText(content: unknown): string {
  if (!content || typeof content !== 'object') return typeof content === 'string' ? content : '';
  const obj = content as Record<string, unknown>;
  return [obj.plan, obj.feedback].filter((value): value is string => typeof value === 'string').join('\n');
}

function textBlocksText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('\n\n');
}

function preferredObjectText(obj: Record<string, unknown>): string {
  return [obj.text, obj.content, obj.message, obj.question, obj.plan]
    .map(extractText)
    .filter(Boolean)
    .join(' ');
}

function origEndLen(text: string, pos: number): number {
  const ch = text.codePointAt(pos) ?? 0;
  return ch > 0xffff ? 2 : 1;
}

function foldWithOrigMap(text: string): { lowerText: string; foldOffsetToOrig16: number[] } {
  const foldOffsetToOrig16: number[] = [];
  let orig16 = 0;
  for (const ch of text) {
    const foldedLen = foldConversationSearchCase(ch).length;
    for (let k = 0; k < foldedLen; k += 1) {
      foldOffsetToOrig16.push(orig16);
    }
    orig16 += ch.length;
  }
  return { lowerText: foldConversationSearchCase(text), foldOffsetToOrig16 };
}

function firstRangeForToken(text: string, token: string): { start: number; end: number } | null {
  const foldedToken = foldConversationSearchCase(token);
  if (!foldedToken) return null;
  const matchStart = foldConversationSearchCase(text).indexOf(foldedToken);
  if (matchStart < 0) return null;
  const matchEnd = matchStart + foldedToken.length;

  let originalOffset = 0;
  let foldedOffset = 0;
  let start: number | undefined;
  for (const char of text) {
    foldedOffset += foldConversationSearchCase(char).length;
    if (foldedOffset > matchStart) start ??= originalOffset;
    originalOffset += char.length;
    if (foldedOffset >= matchEnd && start !== undefined) {
      return { start, end: originalOffset };
    }
  }
  return null;
}

function firstRangeForTokens(
  text: string,
  tokens: readonly string[],
): { start: number; end: number } | null {
  if (tokens.length === 0) return null;
  if (tokens.length === 1) return firstRangeForToken(text, tokens[0]!);
  const { lowerText, foldOffsetToOrig16 } = foldWithOrigMap(text);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const token of tokens) {
    const lowerToken = foldConversationSearchCase(token);
    if (!lowerToken) continue;
    let index = lowerText.indexOf(lowerToken);
    while (index >= 0) {
      const start = foldOffsetToOrig16[index];
      const endRaw = foldOffsetToOrig16[index + lowerToken.length - 1];
      if (start === undefined || endRaw === undefined) break;
      const end = endRaw + origEndLen(text, endRaw);
      const next = { start, end };
      if (next.end > next.start && !ranges.some((range) => rangesOverlap(range, next))) {
        ranges.push(next);
      }
      index = lowerText.indexOf(lowerToken, index + lowerToken.length);
    }
  }
  return ranges.sort((a, b) => a.start - b.start)[0] ?? null;
}

function primaryKeywordRange(text: string, query: string): { start: number; end: number } | null {
  if (!text) return null;
  const parsed = parseConversationSearchQuery(query);
  if (parsed.explicit) {
    const explicitTokens = [
      ...new Set(parsed.terms.map((term) => term.text).filter((termText) => termText.length > 0)),
    ].sort((a, b) => b.length - a.length);
    return firstRangeForTokens(text, explicitTokens);
  }
  const tokens = extractCompoundSearchTokens(query)
    .sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return null;
  const trimmed = query.trim();
  if (trimmed && !tokens.includes(trimmed)) {
    const exactHit = firstRangeForToken(text, trimmed);
    if (exactHit) return exactHit;
  }
  return firstRangeForTokens(text, tokens);
}

function visibleSnippet(text: string, range: { start: number; end: number }, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const hitStartCp = utf16ToCodePointIndex(text, range.start);
  const hitEndCp = utf16ToCodePointIndex(text, range.end);
  const hitLength = Math.max(1, hitEndCp - hitStartCp);
  const side = Math.max(0, Math.floor((max - hitLength) / 2));
  let start = Math.max(0, hitStartCp - side);
  let end = Math.min(chars.length, start + max);
  start = Math.max(0, end - max);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < chars.length ? '...' : '';
  return `${prefix}${chars.slice(start, end).join('').trim()}${suffix}`;
}

function utf16ToCodePointIndex(text: string, utf16: number): number {
  let i = 0;
  let cp = 0;
  while (i < text.length && i < utf16) {
    const code = text.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
    cp += 1;
  }
  return cp;
}

function rangesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(extractText).filter(Boolean).join(' ');
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const preferred = [obj.text, obj.content, obj.message, obj.question, obj.plan]
      .map(extractText)
      .filter(Boolean)
      .join(' ');
    if (preferred) return preferred;
    return Object.values(obj).map(extractText).filter(Boolean).join(' ');
  }
  return '';
}

function tryParseJsonLike(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}
