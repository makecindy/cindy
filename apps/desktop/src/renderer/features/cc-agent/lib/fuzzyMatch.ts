const Bonus = {
  WORD_BOUNDARY: 15,
  CONSECUTIVE: 20,
  EXACT_CASE: 1,
  TRUE_PREFIX: 2,
} as const;

const NON_LETTER_NUMBER_RE = /[^\p{L}\p{N}]/u;

function isWordBoundary(title: string, i: number): boolean {
  if (i === 0) return true;
  if (NON_LETTER_NUMBER_RE.test(title[i - 1])) return true;
  const prev = title.charCodeAt(i - 1);
  const curr = title.charCodeAt(i);
  if (prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90) return true;
  return false;
}

export interface FuzzyMatchResult {
  score: number;
  indices: number[];
}

export function fuzzyMatch(title: string, query: string): FuzzyMatchResult | null {
  if (!query) return { score: 0, indices: [] };
  if (!title) return null;

  const tLower = title.toLowerCase();
  const qLower = query.toLowerCase();
  const tLen = title.length;
  const qLen = query.length;
  if (qLen > tLen) return null;

  const indices: number[] = [];
  let score = 0;
  let lastMatchIdx = -2;
  let ti = 0;

  for (let qi = 0; qi < qLen; qi += 1) {
    const qc = qLower.charCodeAt(qi);
    while (ti < tLen && tLower.charCodeAt(ti) !== qc) {
      ti += 1;
    }
    if (ti >= tLen) return null;
    indices.push(ti);

    let chScore = 1;
    const consecutive = ti === lastMatchIdx + 1;
    if (consecutive) {
      chScore += Bonus.CONSECUTIVE;
    } else if (isWordBoundary(title, ti)) {
      chScore += Bonus.WORD_BOUNDARY;
    }
    if (title.charCodeAt(ti) === query.charCodeAt(qi)) chScore += Bonus.EXACT_CASE;
    if (qi === 0) {
      chScore *= 2;
      if (ti === 0) chScore += Bonus.TRUE_PREFIX;
    }
    score += chScore;

    lastMatchIdx = ti;
    ti += 1;
  }

  score += 16 / (tLen + 16);

  return { score, indices };
}

export interface FuzzyRanked<T> {
  item: T;
  score: number;
  indices: number[];
}

export function fuzzyFilterAndRank<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
): FuzzyRanked<T>[] {
  if (!query) {
    return items.map((item) => ({ item, score: 0, indices: [] }));
  }
  const out: FuzzyRanked<T>[] = [];
  for (const item of items) {
    const r = fuzzyMatch(getText(item), query);
    if (r) out.push({ item, score: r.score, indices: r.indices });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}
