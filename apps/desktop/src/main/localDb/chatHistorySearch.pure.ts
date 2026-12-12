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

export function extractMessagesFtsTokens(query: string): string[] {
  const tokens = query.match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return [];
  const capped = tokens
    .map((token) => {
      const chars = [...token];
      if (chars.length <= FTS_TOKEN_CHAR_CAP) {
        return token;
      }
      return chars.slice(0, FTS_TOKEN_CHAR_CAP).join('');
    })
    .filter((token) => token.length > 0);
  return [...new Set(capped)].slice(0, FTS_TOKEN_CAP);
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

export function visibleTextMatchesMessagesFtsQuery(visibleText: string, query: string): boolean {
  if (!visibleText) return false;
  const haystack = tokenizeVisibleMessagesFtsText(visibleText);
  if (haystack.length === 0) return false;
  for (const token of extractMessagesFtsTokens(query)) {
    const needle = tokenizeVisibleMessagesFtsText(token);
    if (needle.length === 0) continue;
    if (indexOfTokenSequence(haystack, needle) >= 0) return true;
  }
  return false;
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

export function buildFtsMatch(query: string): string | null {
  const uniq = extractMessagesFtsTokens(query);
  if (uniq.length === 0) return null;
  return joinQuotedTokens(uniq.map(quoteFtsToken), 'OR');
}

export function buildMessagesFtsMatch(
  query: string,
  join: 'AND' | 'OR' = 'OR',
): string | null {
  const tokens = extractMessagesFtsTokens(query);
  if (tokens.length === 0) return null;
  return joinQuotedTokens(
    tokens.map((token) => quoteFtsToken(cjkSeg(token) ?? token)),
    join,
  );
}

function joinQuotedTokens(quoted: readonly string[], join: 'AND' | 'OR'): string | null {
  const sep = ` ${join} `;
  let out = '';
  for (const part of quoted) {
    const next = out ? `${out}${sep}${part}` : part;
    if (next.length > FTS_MATCH_CHAR_CAP) break;
    out = next;
  }
  return out.length > 0 ? out : null;
}
