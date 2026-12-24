import {
  extractCompoundSearchTokens,
  hasCompoundSearchConnector,
} from '../../shared/conversationSearch.js';
import { cjkSeg } from './cjkSeg';

export const RRF_K = 60;

export interface FusedEntry {
  messageId: string;
  score: number;
  ftsRank: number | null;
  vectorRank: number | null;
}

export function fuseRRF(
  ftsRanked: readonly string[],
  vecRanked: readonly string[],
  k: number = RRF_K,
): FusedEntry[] {
  const map = new Map<string, FusedEntry>();
  const accum = (id: string, rank0: number, arm: 'fts' | 'vec') => {
    let e = map.get(id);
    if (!e) {
      e = { messageId: id, score: 0, ftsRank: null, vectorRank: null };
      map.set(id, e);
    }
    e.score += 1 / (k + rank0 + 1);
    if (arm === 'fts') e.ftsRank = rank0 + 1;
    else e.vectorRank = rank0 + 1;
  };
  ftsRanked.forEach((id, i) => accum(id, i, 'fts'));
  vecRanked.forEach((id, i) => accum(id, i, 'vec'));
  return [...map.values()].sort(
    (a, b) => b.score - a.score || a.messageId.localeCompare(b.messageId),
  );
}

const FTS_TOKEN_CAP = 32;
const FTS_TOKEN_CHAR_CAP = 256;
const FTS_MATCH_CHAR_CAP = 2_048;
const FTS_TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}\u{E0100}-\u{E01EF}]*/gu;
const HAS_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const TRAILING_PREFIX_CHAR_RE = /[\p{L}\p{N}]$/u;
const TRAILING_HAN_CHAR_RE = /\p{Script=Han}$/u;

function isCompoundConnectorChar(ch: string): boolean {
  return ch === '_' || ch === '.' || ch === ':' || ch === '-';
}

function lastCompoundConnectorIndex(text: string): number {
  return Math.max(
    text.lastIndexOf('_'),
    text.lastIndexOf('.'),
    text.lastIndexOf(':'),
    text.lastIndexOf('-'),
  );
}

function capSingleTokenChars(token: string): string {
  const chars = [...token];
  if (chars.length <= FTS_TOKEN_CHAR_CAP) {
    return token;
  }
  return chars.slice(0, FTS_TOKEN_CHAR_CAP).join('');
}

function capCompoundTokenChars(token: string): string {
  const chars = [...token];
  if (chars.length <= FTS_TOKEN_CHAR_CAP) {
    return token;
  }
  const sliced = chars.slice(0, FTS_TOKEN_CHAR_CAP).join('');
  if (hasCompoundSearchConnector(token)) {
    const lastConnector = lastCompoundConnectorIndex(sliced);
    if (lastConnector > 0) {
      let end = lastConnector;
      while (end > 0 && isCompoundConnectorChar(sliced[end - 1]!)) {
        end -= 1;
      }
      const prefix = sliced.slice(0, end);
      if (prefix.length > 0 && prefix.match(FTS_TOKEN_RE)) {
        return prefix;
      }
    }
  }
  return sliced;
}

function extractRawFtsSubTokens(text: string): string[] {
  const tokens = text.match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return [];
  return tokens
    .slice(0, FTS_TOKEN_CAP)
    .map(capSingleTokenChars)
    .filter((token) => token.length > 0);
}

function extractDistinctRawFtsSubTokens(text: string): string[] {
  const tokens = text.match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tokens) {
    const token = capSingleTokenChars(raw);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= FTS_TOKEN_CAP) break;
  }
  return out;
}

export function extractMessagesFtsTokens(query: string): string[] {
  const tokens = extractCompoundSearchTokens(query);
  if (tokens.length === 0) return [];
  const capped = tokens
    .map(capCompoundTokenChars)
    .filter((token) => token.length > 0 && HAS_LETTER_OR_NUMBER_RE.test(token));
  return [...new Set(capped)].slice(0, FTS_TOKEN_CAP);
}

function isSqlLowerSafeLiteral(token: string): boolean {
  for (const ch of token) {
    if ((ch.codePointAt(0) ?? 0) <= 0x7f) continue;
    if (ch.toLowerCase() !== ch.toUpperCase()) return false;
  }
  return true;
}

export function extractSqlLowerLiteralCompoundTokens(query: string): string[] {
  return extractMessagesFtsTokens(query)
    .filter((token) => hasCompoundSearchConnector(token) && isSqlLowerSafeLiteral(token))
    .map((token) => token.toLowerCase());
}

export function isSingleCompoundIdentifier(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || !hasCompoundSearchConnector(trimmed) || /\s/.test(trimmed)) return false;
  const tokens = extractMessagesFtsTokens(trimmed);
  return tokens.length === 1 && tokens[0] === trimmed;
}

export function tokenizeVisibleMessagesFtsText(text: string): string[] {
  const segmented = cjkSeg(text) ?? text;
  const tokens = segmented.match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return [];
  return tokens.map((token) => token.toLowerCase());
}

function indexOfTokenSequence(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0 || needle.length > haystack.length) return -1;
  outer: for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function visibleTextMatchesToken(
  lowerVisibleText: string,
  haystack: readonly string[],
  token: string,
): boolean {
  if (hasCompoundSearchConnector(token)) {
    return lowerVisibleText.includes(token.toLowerCase());
  }
  const needle = tokenizeVisibleMessagesFtsText(token);
  if (needle.length === 0) return false;
  return indexOfTokenSequence(haystack, needle) >= 0;
}

export function visibleTextMatchesMessagesFtsQuery(visibleText: string, query: string): boolean {
  if (!visibleText) return false;
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length === 0) return false;
  const lowerVisibleText = visibleText.toLowerCase();
  const haystack = tokenizeVisibleMessagesFtsText(visibleText);
  if (haystack.length === 0) return false;
  for (const token of tokens) {
    if (visibleTextMatchesToken(lowerVisibleText, haystack, token)) return true;
  }
  return false;
}

export function visibleTextMatchesAllMessagesFtsTokens(visibleText: string, query: string): boolean {
  if (!visibleText) return false;
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length <= 1) return false;
  const lowerVisibleText = visibleText.toLowerCase();
  const haystack = tokenizeVisibleMessagesFtsText(visibleText);
  if (haystack.length === 0) return false;
  return tokens.every((token) => visibleTextMatchesToken(lowerVisibleText, haystack, token));
}

export function visibleTextContainsLiteralQuery(visibleText: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || !visibleText) return false;
  return visibleText.toLowerCase().includes(trimmed.toLowerCase());
}

export type VisibleFtsMatchTier = 0 | 1 | 2 | 3;

export function classifyVisibleFtsMatchTier(
  visibleText: string,
  query: string,
  keywordMatchedVisibleText = false,
): VisibleFtsMatchTier {
  if (visibleTextContainsLiteralQuery(visibleText, query)) return 3;
  if (visibleTextMatchesAllMessagesFtsTokens(visibleText, query)) return 2;
  if (keywordMatchedVisibleText || visibleTextMatchesMessagesFtsQuery(visibleText, query)) return 1;
  return 0;
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

export function buildMessagesFtsPhrase(
  text: string,
  options?: { prefix?: boolean },
): string | null {
  const subTokens = extractRawFtsSubTokens(text);
  if (subTokens.length === 0) return null;
  const suffix =
    options?.prefix === true &&
    TRAILING_PREFIX_CHAR_RE.test(text) &&
    !TRAILING_HAN_CHAR_RE.test(text) &&
    subTokens.length > 1
      ? '*'
      : '';
  const maxBodyLength = FTS_MATCH_CHAR_CAP - 2 - suffix.length;
  let body = '';
  for (const subToken of subTokens) {
    const part = cjkSeg(subToken) ?? subToken;
    const next = body ? `${body} ${part}` : part;
    if (next.length > maxBodyLength) break;
    body = next;
  }
  if (!body) return null;
  return `${quoteFtsToken(body)}${suffix}`;
}

export function buildFtsMatch(query: string): string | null {
  const uniq = extractDistinctRawFtsSubTokens(query);
  if (uniq.length === 0) return null;
  return joinQuotedTokens(uniq.map(quoteFtsToken), 'OR');
}

export function buildMessagesFtsMatch(
  query: string,
  join: 'AND' | 'OR' = 'OR',
): string | null {
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length === 0) return null;
  const phrases = tokens
    .map((token) => buildMessagesFtsPhrase(token))
    .filter((phrase): phrase is string => phrase !== null);
  return joinQuotedTokens(phrases, join);
}

export function buildRawSubTokenOrMessagesFtsMatch(query: string): string | null {
  const subTokens = extractDistinctRawFtsSubTokens(query);
  if (subTokens.length === 0) return null;
  const quoted = subTokens.map((token) => quoteFtsToken(cjkSeg(token) ?? token));
  return joinQuotedTokens(quoted, 'OR');
}

export function buildExplicitMessagesFtsMatch(
  terms: readonly { text: string }[],
  join: 'AND' | 'OR',
): string | null {
  if (terms.length === 0) return null;
  const phrases: string[] = [];
  for (const term of terms) {
    const phrase = buildMessagesFtsPhrase(term.text, { prefix: true });
    if (phrase === null) {
      if (join === 'OR') return null;
      continue;
    }
    phrases.push(phrase);
  }
  if (phrases.length === 0) return null;
  return joinQuotedTokens(phrases, join);
}

export function buildExplicitAllTokensMessagesFtsMatch(
  terms: readonly { text: string }[],
  join: 'AND' | 'OR',
): string | null {
  if (terms.length === 0) return null;
  const termClauses: string[] = [];
  for (const term of terms) {
    const subTokens = extractDistinctRawFtsSubTokens(term.text);
    if (subTokens.length === 0) {
      if (join === 'OR') return null;
      continue;
    }
    const quoted = subTokens.map((token) => quoteFtsToken(cjkSeg(token) ?? token));
    const wrap = join === 'OR' && terms.length > 1 && quoted.length > 1;
    const clause = joinQuotedTokens(quoted, 'AND', wrap ? FTS_MATCH_CHAR_CAP - 2 : FTS_MATCH_CHAR_CAP);
    if (!clause) continue;
    termClauses.push(wrap ? `(${clause})` : clause);
  }
  if (termClauses.length === 0) return null;
  return joinQuotedTokens(termClauses, join);
}

export function buildExplicitFallbackMessagesFtsMatch(
  terms: readonly { text: string }[],
  join: 'AND' | 'OR',
): string | null {
  if (terms.length === 0) return null;
  const termClauses: string[] = [];
  for (const term of terms) {
    const subTokens = extractDistinctRawFtsSubTokens(term.text);
    if (subTokens.length === 0) {
      if (join === 'OR') return null;
      continue;
    }
    const quoted = subTokens.map((token) => quoteFtsToken(cjkSeg(token) ?? token));
    const wrap = join === 'AND' && quoted.length > 1;
    const clause = joinQuotedTokens(quoted, 'OR', wrap ? FTS_MATCH_CHAR_CAP - 2 : FTS_MATCH_CHAR_CAP);
    if (!clause) continue;
    termClauses.push(wrap ? `(${clause})` : clause);
  }
  if (termClauses.length === 0) return null;
  return joinQuotedTokens(termClauses, join);
}

function joinQuotedTokens(
  quoted: readonly string[],
  join: 'AND' | 'OR',
  maxChars: number = FTS_MATCH_CHAR_CAP,
): string | null {
  const sep = ` ${join} `;
  let out = '';
  for (const part of quoted) {
    const next = out ? `${out}${sep}${part}` : part;
    if (next.length > maxChars) break;
    out = next;
  }
  return out.length > 0 ? out : null;
}
