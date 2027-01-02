const Bonus = {
  WORD_BOUNDARY: 15,
  CONSECUTIVE: 20,
  EXACT_CASE: 1,
  TRUE_PREFIX: 2,
} as const;

const NON_LETTER_NUMBER_RE = /[^\p{L}\p{N}]/u;

function isWordBoundary(title: string, i: number): boolean {
  if (i === 0) return true;
  const prev = title.charCodeAt(i - 1);
  const before = prev >= 0xdc00 && prev <= 0xdfff ? title.slice(i - 2, i) : title[i - 1];
  if (NON_LETTER_NUMBER_RE.test(before)) return true;
  const curr = title.charCodeAt(i);
  return prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90;
}

function lowercasePreservingOffsets(value: string): string {
  const lower = value.toLowerCase().replace(/\u03c2/g, '\u03c3');
  if (lower.length === value.length) return lower;
  return value.replaceAll('İ', 'i').toLowerCase().replace(/\u03c2/g, '\u03c3');
}

export interface FuzzyMatchResult {
  score: number;
  indices: number[];
}

export function fuzzyMatch(title: string, query: string): FuzzyMatchResult | null {
  if (!query) return { score: 0, indices: [] };
  if (query.length > title.length || !query.isWellFormed()) return null;

  const tLower = lowercasePreservingOffsets(title);
  const qLower = lowercasePreservingOffsets(query);
  const indices: number[] = [];
  let score = 0;
  let from = 0;
  let qi = 0;

  for (const needle of qLower) {
    const ti = tLower.indexOf(needle, from);
    if (ti < 0) return null;

    indices.push(ti);
    if (needle.length === 2) indices.push(ti + 1);
    let chScore = 1;
    if (qi > 0 && ti === from) chScore += Bonus.CONSECUTIVE;
    else if (isWordBoundary(title, ti)) chScore += Bonus.WORD_BOUNDARY;
    if (title.codePointAt(ti) === query.codePointAt(qi)) chScore += Bonus.EXACT_CASE;
    if (qi === 0) {
      chScore *= 2;
      if (ti === 0) chScore += Bonus.TRUE_PREFIX;
    }
    score += chScore;
    from = ti + needle.length;
    qi += needle.length;
  }

  score += 16 / (title.length + 16);
  return { score, indices };
}
