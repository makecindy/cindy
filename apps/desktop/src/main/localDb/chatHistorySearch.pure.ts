import { foldConversationSearchCase } from '@cindy/maker-shared/conversation-search';
import {
  extractCompoundSearchTokens,
  hasCompoundSearchConnector,
} from '../../shared/conversationSearch.js';
import { cjkSeg, cjkSegAligned } from './cjkSeg';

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
const FTS_TOKEN_START_RE = /[\p{L}\p{N}]/u;
const FTS_TOKEN_PART_RE = /[\p{L}\p{N}\p{M}\u{E0100}-\u{E01EF}]/u;
const HAS_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const HAN_CHAR_RE = /\p{Script=Han}/u;
const ATTACH_TO_PREV_RE = /[\p{M}\u{E0100}-\u{E01EF}]/u;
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

function extractRawFtsSubTokens(text: string): { subTokens: string[]; truncated: boolean } {
  const tokens = text.match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return { subTokens: [], truncated: false };
  return {
    subTokens: tokens
      .slice(0, FTS_TOKEN_CAP)
      .map(capSingleTokenChars)
      .filter((token) => token.length > 0),
    truncated: tokens.length > FTS_TOKEN_CAP,
  };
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

export interface MessagesFtsCompoundPartition {
  queryTokens: string[];
  compoundLiteralRawTokens: string[];
  compoundLiterals: string[];
  otherTokens: string[];
  allCompoundTokens: string[];
}

export function partitionMessagesFtsCompoundTokens(query: string): MessagesFtsCompoundPartition {
  const queryTokens = extractMessagesFtsTokens(query);
  const compoundLiteralRawTokens: string[] = [];
  const compoundLiterals: string[] = [];
  const otherTokens: string[] = [];
  const allCompoundTokens: string[] = [];
  for (const token of queryTokens) {
    if (hasCompoundSearchConnector(token)) {
      allCompoundTokens.push(token);
      if (isSqlLowerSafeLiteral(token)) {
        compoundLiteralRawTokens.push(token);
        compoundLiterals.push(token.toLowerCase());
        continue;
      }
    }
    otherTokens.push(token);
  }
  return {
    queryTokens,
    compoundLiteralRawTokens,
    compoundLiterals,
    otherTokens,
    allCompoundTokens,
  };
}

export function queryHasNonHanToken(tokens: readonly string[]): boolean {
  for (const token of tokens) {
    for (const ch of token) {
      if (HAS_LETTER_OR_NUMBER_RE.test(ch) && !HAN_CHAR_RE.test(ch)) {
        return true;
      }
    }
  }
  return false;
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
  return tokens.map(foldConversationSearchCase);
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
    return lowerVisibleText.includes(foldConversationSearchCase(token));
  }
  const needle = tokenizeVisibleMessagesFtsText(token);
  if (needle.length === 0) return false;
  return indexOfTokenSequence(haystack, needle) >= 0;
}

export function visibleTextMatchesMessagesFtsQuery(
  visibleText: string,
  query: string,
  join: 'AND' | 'OR' = 'OR',
): boolean {
  if (!visibleText) return false;
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length === 0) return false;
  const lowerVisibleText = foldConversationSearchCase(visibleText);
  const haystack = tokenizeVisibleMessagesFtsText(visibleText);
  if (haystack.length === 0) return false;
  const matches = (token: string) => visibleTextMatchesToken(lowerVisibleText, haystack, token);
  return join === 'AND' ? tokens.every(matches) : tokens.some(matches);
}

export function findVisibleMessagesFtsMatchAnchor(visibleText: string, query: string): number {
  if (!visibleText) return -1;
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length === 0) return -1;
  const aligned = cjkSegAligned(visibleText);
  if (!aligned || aligned.segChars.length === 0) return -1;
  const { segChars, segToOrig } = aligned;
  const haystack: Array<{ token: string; start: number }> = [];
  let i = 0;
  while (i < segChars.length) {
    const ch = segChars[i]!;
    if (!FTS_TOKEN_START_RE.test(ch)) {
      i += 1;
      continue;
    }
    let part = '';
    let firstOrig = -1;
    let lastOrig = -1;
    while (i < segChars.length && FTS_TOKEN_PART_RE.test(segChars[i]!)) {
      part += segChars[i];
      const orig = segToOrig[i]!;
      if (orig >= 0) {
        if (firstOrig < 0) firstOrig = orig;
        lastOrig = orig;
      }
      i += 1;
    }
    if (part && firstOrig >= 0) {
      haystack.push({ token: foldConversationSearchCase(part), start: Math.min(firstOrig, lastOrig) });
    }
  }
  const haystackTokens = haystack.map(entry => entry.token);
  const lowerVisibleChars = [...foldConversationSearchCase(visibleText)];
  let anchor = Number.POSITIVE_INFINITY;
  for (const token of tokens) {
    if (hasCompoundSearchConnector(token)) {
      const needle = [...foldConversationSearchCase(token)];
      let at = -1;
      for (let pos = 0; pos <= lowerVisibleChars.length - needle.length; pos += 1) {
        if (needle.every((ch, j) => lowerVisibleChars[pos + j] === ch)) {
          at = pos;
          break;
        }
      }
      if (at < 0) return -1;
      anchor = Math.min(anchor, at);
      continue;
    }
    const needle = tokenizeVisibleMessagesFtsText(token);
    if (needle.length === 0) return -1;
    const start = indexOfTokenSequence(haystackTokens, needle);
    if (start < 0) return -1;
    anchor = Math.min(anchor, haystack[start]!.start);
  }
  return Number.isFinite(anchor) ? anchor : -1;
}

export function visibleTextMatchesAllMessagesFtsTokens(visibleText: string, query: string): boolean {
  if (!visibleText) return false;
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length <= 1) return false;
  const lowerVisibleText = foldConversationSearchCase(visibleText);
  const haystack = tokenizeVisibleMessagesFtsText(visibleText);
  if (haystack.length === 0) return false;
  return tokens.every((token) => visibleTextMatchesToken(lowerVisibleText, haystack, token));
}

export function visibleTextContainsLiteralQuery(visibleText: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || !visibleText) return false;
  return foldConversationSearchCase(visibleText).includes(foldConversationSearchCase(trimmed));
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
  const { subTokens, truncated: tokenCapTruncated } = extractRawFtsSubTokens(text);
  if (subTokens.length === 0) return null;
  const allowPrefix =
    options?.prefix === true &&
    TRAILING_PREFIX_CHAR_RE.test(text) &&
    !TRAILING_HAN_CHAR_RE.test(text);
  const maxBodyLength = FTS_MATCH_CHAR_CAP - 2 - (allowPrefix ? 1 : 0);
  let body = '';
  let totalSegmentedTokens = 0;
  let truncated = tokenCapTruncated;
  for (const subToken of subTokens) {
    const part = cjkSeg(subToken) ?? subToken;
    const next = body ? `${body} ${part}` : part;
    if (next.length > maxBodyLength) {
      truncated = true;
      break;
    }
    body = next;
    totalSegmentedTokens += part.split(' ').filter((piece) => piece.length > 0).length;
  }
  if (!body) return null;
  const suffix = allowPrefix && !truncated && totalSegmentedTokens > 1 ? '*' : '';
  return `${quoteFtsToken(body)}${suffix}`;
}

export function buildFtsMatch(query: string): string | null {
  const uniq = extractMessagesFtsTokens(query.replace(/[.:-]+/gu, ' '));
  if (uniq.length === 0) return null;
  return joinQuotedTokens(uniq.map(quoteFtsToken), 'OR');
}

export function buildMessagesFtsMatchForTokens(
  tokens: readonly string[],
  join: 'AND' | 'OR' = 'OR',
): string | null {
  if (tokens.length === 0) return null;
  const phrases = tokens
    .map((token) => buildMessagesFtsPhrase(token))
    .filter((phrase): phrase is string => phrase !== null);
  return joinQuotedTokens(phrases, join);
}

export function buildMessagesFtsMatch(
  query: string,
  join: 'AND' | 'OR' = 'OR',
): string | null {
  return buildMessagesFtsMatchForTokens(extractMessagesFtsTokens(query), join);
}

export function buildRawSubTokenOrMessagesFtsMatchForTokens(
  tokens: readonly string[],
): string | null {
  if (tokens.length === 0) return null;
  const seen = new Set<string>();
  const subTokens: string[] = [];
  for (const token of tokens) {
    const matches = token.match(FTS_TOKEN_RE);
    if (!matches) continue;
    for (const raw of matches) {
      const capped = capSingleTokenChars(raw);
      if (!capped || seen.has(capped)) continue;
      seen.add(capped);
      subTokens.push(capped);
      if (subTokens.length >= FTS_TOKEN_CAP) break;
    }
    if (subTokens.length >= FTS_TOKEN_CAP) break;
  }
  if (subTokens.length === 0) return null;
  const quoted = subTokens.map((token) => quoteFtsToken(cjkSeg(token) ?? token));
  return joinQuotedTokens(quoted, 'OR');
}

export function buildRawSubTokenOrMessagesFtsMatch(query: string): string | null {
  const subTokens = extractDistinctRawFtsSubTokens(query);
  if (subTokens.length === 0) return null;
  const quoted = subTokens.map((token) => quoteFtsToken(cjkSeg(token) ?? token));
  return joinQuotedTokens(quoted, 'OR');
}

function extractSegmentedFtsPieces(text: string): string[] {
  const segmented = cjkSeg(text) ?? text;
  const matches = segmented.match(FTS_TOKEN_RE);
  if (!matches || matches.length === 0) return [];
  return matches.map(capSingleTokenChars).filter((piece) => piece.length > 0);
}

export const CLOUD_HISTORY_FTS_ROWIDS_SQL = `
         SELECT candidate_row.fts_rowid
           FROM sessions candidate_session
           CROSS JOIN messages candidate
           CROSS JOIN messages_fts_rows candidate_row
          WHERE candidate.session_id = candidate_session.id
            AND candidate.client_id >= 'cloud-history:'
            AND candidate.client_id < 'cloud-history;'
            AND candidate_row.message_id = candidate.id`;

export function buildCloudHistorySegmentedCjkFtsMatch(tokens: readonly string[]): string | null {
  if (tokens.length === 0) return null;
  const tokenClauses: Array<{ pieces: string[] }> = [];
  for (const token of tokens) {
    if (!HAN_CHAR_RE.test(token)) continue;
    const rawPieces = extractSegmentedFtsPieces(token);
    if (rawPieces.length <= 1) continue;
    const seen = new Set<string>();
    const uniquePieces: string[] = [];
    for (const piece of rawPieces) {
      if (seen.has(piece)) continue;
      seen.add(piece);
      uniquePieces.push(piece);
      if (uniquePieces.length >= FTS_TOKEN_CAP) break;
    }
    if (uniquePieces.length > 0) tokenClauses.push({ pieces: uniquePieces });
  }
  if (tokenClauses.length === 0) return null;
  const clauses: string[] = [];
  for (const entry of tokenClauses) {
    const quoted = entry.pieces.map(quoteFtsToken);
    const wrap = tokenClauses.length > 1 && quoted.length > 1;
    const clause = joinQuotedTokens(quoted, 'AND', wrap ? FTS_MATCH_CHAR_CAP - 2 : FTS_MATCH_CHAR_CAP);
    if (!clause) continue;
    clauses.push(wrap ? `(${clause})` : clause);
  }
  return joinQuotedTokens(clauses, 'OR');
}

export function buildExplicitCloudHistorySegmentedCjkFtsMatch(
  terms: readonly { text: string }[],
  join: 'AND' | 'OR',
): string | null {
  if (terms.length === 0) return null;
  const qualifying: Array<{
    uniquePieces: string[];
    trailingIndex: number;
  }> = [];
  for (const term of terms) {
    if (!HAN_CHAR_RE.test(term.text)) continue;
    const rawPieces = extractSegmentedFtsPieces(term.text);
    if (rawPieces.length <= 1) continue;
    const allowTrailingPrefix =
      TRAILING_PREFIX_CHAR_RE.test(term.text) && !TRAILING_HAN_CHAR_RE.test(term.text);
    const seen = new Map<string, number>();
    const uniquePieces: string[] = [];
    let droppedBeforeEnd = false;
    for (const piece of rawPieces) {
      if (seen.has(piece)) continue;
      if (uniquePieces.length >= FTS_TOKEN_CAP) {
        droppedBeforeEnd = true;
        break;
      }
      seen.set(piece, uniquePieces.length);
      uniquePieces.push(piece);
    }
    if (uniquePieces.length === 0) continue;
    const lastPiece = rawPieces[rawPieces.length - 1]!;
    const trailingIndex =
      allowTrailingPrefix && !droppedBeforeEnd ? (seen.get(lastPiece) ?? -1) : -1;
    qualifying.push({ uniquePieces, trailingIndex });
  }
  if (qualifying.length === 0) return null;
  const termClauses: string[] = [];
  for (const entry of qualifying) {
    const wrap = join === 'OR' && qualifying.length > 1 && entry.uniquePieces.length > 1;
    const maxChars = wrap ? FTS_MATCH_CHAR_CAP - 2 : FTS_MATCH_CHAR_CAP;
    const quoted = entry.uniquePieces.map((piece, index) =>
      index === entry.trailingIndex ? `${quoteFtsToken(piece)}*` : quoteFtsToken(piece),
    );
    const joined = joinQuotedTokensWithStatus(quoted, 'AND', maxChars);
    let clause = joined.match;
    if (joined.truncated && entry.trailingIndex >= 0) {
      clause = joinQuotedTokens(entry.uniquePieces.map(quoteFtsToken), 'AND', maxChars);
    }
    if (!clause) continue;
    termClauses.push(wrap ? `(${clause})` : clause);
  }
  if (termClauses.length === 0) return null;
  return joinQuotedTokens(termClauses, join);
}

function splitHanNonHanRuns(subToken: string): string[] {
  const runs: string[] = [];
  let current = '';
  let currentIsHan: boolean | null = null;
  for (const ch of subToken) {
    if (ATTACH_TO_PREV_RE.test(ch)) {
      if (current) current += ch;
      continue;
    }
    const isHan = HAN_CHAR_RE.test(ch);
    if (currentIsHan === null || currentIsHan === isHan) {
      current += ch;
      currentIsHan = isHan;
    } else {
      if (current && HAS_LETTER_OR_NUMBER_RE.test(current)) runs.push(current);
      current = ch;
      currentIsHan = isHan;
    }
  }
  if (current && HAS_LETTER_OR_NUMBER_RE.test(current)) runs.push(current);
  return runs;
}

function extractDistinctHanBoundaryFallbackRuns(text: string): string[] {
  const subTokens = extractDistinctRawFtsSubTokens(text);
  if (subTokens.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const subToken of subTokens) {
    for (const run of splitHanNonHanRuns(subToken)) {
      const capped = capSingleTokenChars(run);
      if (!capped || seen.has(capped)) continue;
      seen.add(capped);
      out.push(capped);
      if (out.length >= FTS_TOKEN_CAP) return out;
    }
  }
  return out;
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
    const runs = extractDistinctHanBoundaryFallbackRuns(term.text);
    if (runs.length === 0) {
      if (join === 'OR') return null;
      continue;
    }
    const quoted = runs.map((token) => quoteFtsToken(cjkSeg(token) ?? token));
    const wrap = join === 'AND' && quoted.length > 1;
    const clause = joinQuotedTokens(quoted, 'OR', wrap ? FTS_MATCH_CHAR_CAP - 2 : FTS_MATCH_CHAR_CAP);
    if (!clause) continue;
    termClauses.push(wrap ? `(${clause})` : clause);
  }
  if (termClauses.length === 0) return null;
  return joinQuotedTokens(termClauses, join);
}

function joinQuotedTokensWithStatus(
  quoted: readonly string[],
  join: 'AND' | 'OR',
  maxChars: number = FTS_MATCH_CHAR_CAP,
): { match: string | null; truncated: boolean } {
  const sep = ` ${join} `;
  let out = '';
  let truncated = false;
  for (const part of quoted) {
    const next = out ? `${out}${sep}${part}` : part;
    if (next.length > maxChars) {
      truncated = true;
      break;
    }
    out = next;
  }
  return { match: out.length > 0 ? out : null, truncated };
}

function joinQuotedTokens(
  quoted: readonly string[],
  join: 'AND' | 'OR',
  maxChars: number = FTS_MATCH_CHAR_CAP,
): string | null {
  return joinQuotedTokensWithStatus(quoted, join, maxChars).match;
}
