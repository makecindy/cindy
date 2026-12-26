import { HANZI_PINYIN_GROUPS, HANZI_POLYPHONE_ALTERNATES } from './hanziPinyinTable';
import type { DictationRefinementContext } from './types';

export type DictionaryAliasHint = NonNullable<DictationRefinementContext['dictionaryAliasHints']>[number];

export type DictionaryMatchOptions = {
  maxHintsScanned?: number;
  maxAliasesScanned?: number;
  maxMatches?: number;
  maxChars?: number;
};

type NormalizedAlias = {
  text: string;
  matchText: string;
  count: number;
};

type NormalizedCandidate = {
  term: string;
  termKey: string;
  frequency: number;
  aliases: NormalizedAlias[];
  topAliasCount: number;
};

type IndexedLatinSpan = {
  index: number;
  raw: string;
  normalizedRaw: string;
  compact: string;
  alphaMask: number;
  digitMask: number;
};

type LatinSpanIndex = {
  byCompact: Map<string, IndexedLatinSpan[]>;
  byLengthBigram: Map<number, IndexedLatinSpan[]>;
  visitedStamp: Uint32Array;
  stamp: number;
};

type CjkIndex = {
  runs: readonly string[];
  maxRunLength: number;
  charCodes: Uint16Array;
  runIndexByPos: Uint32Array;
  offsetByPos: Uint32Array;
  remainingByPos: Uint32Array;
  exactIds: Array<readonly number[]>;
  fuzzyIds: Array<readonly number[]>;
  fuzzyBigramIndex: Map<number, number[]>;
  fuzzyStride: number;
  visitedStamp: Uint32Array;
  stamp: number;
};

type HanziPinyinIndex = {
  syllablesByChar: Map<string, readonly string[]>;
  exactIdsByChar: Map<string, readonly number[]>;
  fuzzyIdsByChar: Map<string, readonly number[]>;
  fuzzyStride: number;
};

type MatchCandidate = {
  surface: string;
  term: string;
  termKey: string;
  pairKey: string;
  tier: 1 | 2 | 3 | 4;
  score: number;
  frequency: number;
};

const DEFAULT_MAX_HINTS_SCANNED = 1_000;
const DEFAULT_MAX_ALIASES_SCANNED = 8;
const DEFAULT_MAX_MATCHES = 12;
const DEFAULT_MAX_CHARS = 1_800;

const MIN_CJK_FUZZY_LENGTH = 2;
const MAX_CJK_FUZZY_LENGTH = 12;
const MIN_COMPOUND_COMPACT_LENGTH = 4;
const MIN_EDIT_DISTANCE_1_LENGTH = 6;
const MIN_EDIT_DISTANCE_2_LENGTH = 9;
const DL_SCRATCH_CAPACITY = 256;

const PURE_CJK_PATTERN = /^[\u4e00-\u9fff]+$/;
const HAS_CJK_PATTERN = /[\u4e00-\u9fff]/;
const LATIN_TOKEN_PATTERN = /[a-z0-9]+(?:[._'/-][a-z0-9]+)*/gi;
const CJK_RUN_PATTERN = /[\u4e00-\u9fff]+/g;
const COMPACT_STRIP_PATTERN = /[\s._'/-]+/g;
const EMPTY_NUMBER_IDS: readonly number[] = [];

const dlScratchA = new Int32Array(DL_SCRATCH_CAPACITY + 1);
const dlScratchB = new Int32Array(DL_SCRATCH_CAPACITY + 1);
const dlScratchC = new Int32Array(DL_SCRATCH_CAPACITY + 1);

let cachedHanziIndex: HanziPinyinIndex | null = null;
let cachedFuzzySyllables: Map<string, string> | null = null;

function getHanziPinyinIndex(): HanziPinyinIndex {
  if (cachedHanziIndex) return cachedHanziIndex;
  const syllablesByChar = new Map<string, string[]>();
  for (const [syllable, chars] of Object.entries(HANZI_PINYIN_GROUPS)) {
    for (const ch of chars) {
      const existing = syllablesByChar.get(ch);
      if (existing) {
        if (!existing.includes(syllable)) existing.push(syllable);
      } else {
        syllablesByChar.set(ch, [syllable]);
      }
    }
  }
  for (const [ch, alternates] of Object.entries(HANZI_POLYPHONE_ALTERNATES)) {
    const existing = syllablesByChar.get(ch);
    if (existing) {
      for (const alt of alternates) {
        if (!existing.includes(alt)) existing.push(alt);
      }
    } else {
      syllablesByChar.set(ch, [...alternates]);
    }
  }

  const exactSyllableIdMap = new Map<string, number>();
  const fuzzySyllableIdMap = new Map<string, number>();
  const exactIdsByChar = new Map<string, readonly number[]>();
  const fuzzyIdsByChar = new Map<string, readonly number[]>();

  const internExactId = (syllable: string): number => {
    let id = exactSyllableIdMap.get(syllable);
    if (id === undefined) {
      id = exactSyllableIdMap.size;
      exactSyllableIdMap.set(syllable, id);
    }
    return id;
  };

  const internFuzzyId = (syllable: string): number => {
    const fuzzy = normalizeFuzzyMandarinSyllable(syllable);
    let id = fuzzySyllableIdMap.get(fuzzy);
    if (id === undefined) {
      id = fuzzySyllableIdMap.size;
      fuzzySyllableIdMap.set(fuzzy, id);
    }
    return id;
  };

  for (const [ch, syllables] of syllablesByChar) {
    const exactIds: number[] = [];
    const fuzzyIds: number[] = [];
    for (let i = 0; i < syllables.length; i += 1) {
      const syl = syllables[i];
      exactIds.push(internExactId(syl));
      const fId = internFuzzyId(syl);
      if (!fuzzyIds.includes(fId)) fuzzyIds.push(fId);
    }
    exactIdsByChar.set(ch, exactIds);
    fuzzyIdsByChar.set(ch, fuzzyIds);
  }

  cachedHanziIndex = {
    syllablesByChar,
    exactIdsByChar,
    fuzzyIdsByChar,
    fuzzyStride: Math.max(1, fuzzySyllableIdMap.size),
  };
  return cachedHanziIndex;
}

export function normalizeFuzzyMandarinSyllable(syllable: string): string {
  if (!cachedFuzzySyllables) cachedFuzzySyllables = new Map();
  const cached = cachedFuzzySyllables.get(syllable);
  if (cached !== undefined) return cached;

  let value = syllable;
  if (value.startsWith('zh')) value = `z${value.slice(2)}`;
  else if (value.startsWith('ch')) value = `c${value.slice(2)}`;
  else if (value.startsWith('sh')) value = `s${value.slice(2)}`;
  else if (value.startsWith('l')) value = `n${value.slice(1)}`;

  if (value.endsWith('iang')) value = `${value.slice(0, -4)}ian`;
  else if (value.endsWith('uang')) value = `${value.slice(0, -4)}uan`;
  else if (value.endsWith('ang')) value = `${value.slice(0, -3)}an`;
  else if (value.endsWith('eng')) value = `${value.slice(0, -3)}en`;
  else if (value.endsWith('ing')) value = `${value.slice(0, -3)}in`;

  cachedFuzzySyllables.set(syllable, value);
  return value;
}

export function lookupHanziPinyinSyllables(char: string): readonly string[] | undefined {
  return getHanziPinyinIndex().syllablesByChar.get(char);
}

export function boundedDamerauLevenshtein(
  source: string,
  target: string,
  maxDistance: number,
): number {
  const m = source.length;
  const n = target.length;
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1;
  if (source === target) return 0;
  if (maxDistance < 1) return maxDistance + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  let start = 0;
  const minLen = m < n ? m : n;
  while (start < minLen && source.charCodeAt(start) === target.charCodeAt(start)) {
    start += 1;
  }
  let endA = m;
  let endB = n;
  while (endA > start && endB > start && source.charCodeAt(endA - 1) === target.charCodeAt(endB - 1)) {
    endA -= 1;
    endB -= 1;
  }

  const lenA = endA - start;
  const lenB = endB - start;
  const band = Math.floor(maxDistance);
  if (lenA === 0) return lenB > band ? maxDistance + 1 : lenB;
  if (lenB === 0) return lenA > band ? maxDistance + 1 : lenA;

  let prevPrev = lenB <= DL_SCRATCH_CAPACITY ? dlScratchA : new Int32Array(lenB + 1);
  let prev = lenB <= DL_SCRATCH_CAPACITY ? dlScratchB : new Int32Array(lenB + 1);
  let curr = lenB <= DL_SCRATCH_CAPACITY ? dlScratchC : new Int32Array(lenB + 1);

  const inf = band + 1;
  const initEnd = lenB < band ? lenB : band;
  for (let j = 0; j <= initEnd; j += 1) prev[j] = j;
  if (initEnd < lenB) prev[initEnd + 1] = inf;

  for (let i = 1; i <= lenA; i += 1) {
    const colStart = i > band ? i - band : 1;
    const colEnd = i + band < lenB ? i + band : lenB;
    if (colStart === 1) {
      curr[0] = i;
    } else {
      curr[colStart - 1] = inf;
    }
    if (colEnd < lenB) {
      curr[colEnd + 1] = inf;
    }
    let rowMin = colStart === 1 ? i : inf;
    const sc = source.charCodeAt(start + i - 1);
    const prevSc = i > 1 ? source.charCodeAt(start + i - 2) : -1;
    for (let j = colStart; j <= colEnd; j += 1) {
      const tc = target.charCodeAt(start + j - 1);
      let val = prev[j] + 1;
      const insertCost = curr[j - 1] + 1;
      if (insertCost < val) val = insertCost;
      const subCost = prev[j - 1] + (sc === tc ? 0 : 1);
      if (subCost < val) val = subCost;
      if (
        i > 1
        && j > 1
        && sc === target.charCodeAt(start + j - 2)
        && prevSc === tc
      ) {
        const transCost = prevPrev[j - 2] + 1;
        if (transCost < val) val = transCost;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > band) return maxDistance + 1;
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }
  const distance = prev[lenB];
  return distance > band ? maxDistance + 1 : distance;
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeMatchText(text: string): string {
  return normalizeSpace(text).toLocaleLowerCase();
}

function normalizePositiveInteger(value: unknown): number {
  return Math.max(1, Math.floor(typeof value === 'number' && Number.isFinite(value) ? value : 1));
}

function computeAsciiCharMasks(compact: string): { alphaMask: number; digitMask: number } {
  let alphaMask = 0;
  let digitMask = 0;
  for (let i = 0; i < compact.length; i += 1) {
    const code = compact.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      alphaMask |= 1 << (code - 97);
    } else if (code >= 48 && code <= 57) {
      digitMask |= 1 << (code - 48);
    }
  }
  return { alphaMask, digitMask };
}

function popcount32(value: number): number {
  let v = value - ((value >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function extractTermsFromUserDictionary(userDictionary: string | undefined): string[] {
  if (!userDictionary) return [];
  const terms: string[] = [];
  for (const rawLine of userDictionary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/[:：]$/.test(line) && !line.startsWith('-')) continue;
    const stripped = line.startsWith('-') ? line.slice(1).trim() : line;
    const normalized = normalizeSpace(stripped);
    if (normalized) terms.push(normalized);
  }
  return terms;
}

function buildLatinSpanIndex(dictationText: string): LatinSpanIndex {
  const tokens: Array<{ raw: string; start: number; end: number }> = [];
  LATIN_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LATIN_TOKEN_PATTERN.exec(dictationText)) !== null) {
    tokens.push({ raw: match[0], start: match.index, end: match.index + match[0].length });
  }
  const byCompact = new Map<string, IndexedLatinSpan[]>();
  const byLengthBigram = new Map<number, IndexedLatinSpan[]>();
  const seenRaw = new Set<string>();
  const minFuzzySpanLength = MIN_EDIT_DISTANCE_1_LENGTH - 1;
  let spanIndex = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    for (let width = 1; width <= 3 && i + width <= tokens.length; width += 1) {
      if (width > 1) {
        const between = dictationText.slice(tokens[i + width - 2].end, tokens[i + width - 1].start);
        if (!/^[\s._/-]+$/.test(between)) break;
      }
      const raw = dictationText.slice(tokens[i].start, tokens[i + width - 1].end).trim();
      const key = raw.toLocaleLowerCase();
      const normalizedRaw = width === 1 ? key : normalizeSpace(key);
      const compact = normalizedRaw.replace(COMPACT_STRIP_PATTERN, '');
      if (!compact) continue;
      if (seenRaw.has(key)) continue;
      seenRaw.add(key);
      const { alphaMask, digitMask } = computeAsciiCharMasks(compact);
      const entry: IndexedLatinSpan = {
        index: spanIndex,
        raw,
        normalizedRaw,
        compact,
        alphaMask,
        digitMask,
      };
      spanIndex += 1;

      const compactBucket = byCompact.get(compact);
      if (compactBucket) compactBucket.push(entry);
      else byCompact.set(compact, [entry]);

      if (compact.length >= minFuzzySpanLength) {
        const lengthBase = compact.length * 16_384;
        for (let k = 0; k < compact.length - 1; k += 1) {
          const c0 = compact.charCodeAt(k);
          const c1 = compact.charCodeAt(k + 1);
          if (c0 >= 128 || c1 >= 128) continue;
          const bigramKey = lengthBase + ((c0 << 7) | c1);
          const bigramBucket = byLengthBigram.get(bigramKey);
          if (!bigramBucket) {
            byLengthBigram.set(bigramKey, [entry]);
          } else if (bigramBucket[bigramBucket.length - 1] !== entry) {
            bigramBucket.push(entry);
          }
        }
      }
    }
  }
  return {
    byCompact,
    byLengthBigram,
    visitedStamp: new Uint32Array(spanIndex),
    stamp: 0,
  };
}

function buildCjkIndex(dictationText: string): CjkIndex {
  const hanziIndex = getHanziPinyinIndex();
  const runs: string[] = [];
  let totalChars = 0;
  let maxRunLength = 0;
  CJK_RUN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CJK_RUN_PATTERN.exec(dictationText)) !== null) {
    const text = match[0];
    if (text.length < MIN_CJK_FUZZY_LENGTH) continue;
    runs.push(text);
    totalChars += text.length;
    if (text.length > maxRunLength) maxRunLength = text.length;
  }

  const charCodes = new Uint16Array(totalChars);
  const runIndexByPos = new Uint32Array(totalChars);
  const offsetByPos = new Uint32Array(totalChars);
  const remainingByPos = new Uint32Array(totalChars);
  const exactIds: Array<readonly number[]> = new Array(totalChars);
  const fuzzyIds: Array<readonly number[]> = new Array(totalChars);
  const fuzzyBigramIndex = new Map<number, number[]>();
  const { exactIdsByChar, fuzzyIdsByChar, fuzzyStride } = hanziIndex;

  let pos = 0;
  for (let runIdx = 0; runIdx < runs.length; runIdx += 1) {
    const text = runs[runIdx];
    const runLen = text.length;
    const basePos = pos;
    for (let offset = 0; offset < runLen; offset += 1) {
      const ch = text[offset];
      charCodes[pos] = text.charCodeAt(offset);
      runIndexByPos[pos] = runIdx;
      offsetByPos[pos] = offset;
      remainingByPos[pos] = runLen - offset;
      exactIds[pos] = exactIdsByChar.get(ch) ?? EMPTY_NUMBER_IDS;
      fuzzyIds[pos] = fuzzyIdsByChar.get(ch) ?? EMPTY_NUMBER_IDS;
      pos += 1;
    }
    for (let offset = 0; offset < runLen - 1; offset += 1) {
      const p = basePos + offset;
      const leftFuzzy = fuzzyIds[p];
      const rightFuzzy = fuzzyIds[p + 1];
      for (let a = 0; a < leftFuzzy.length; a += 1) {
        const prefix = leftFuzzy[a] * fuzzyStride;
        for (let b = 0; b < rightFuzzy.length; b += 1) {
          const key = prefix + rightFuzzy[b];
          const bucket = fuzzyBigramIndex.get(key);
          if (bucket) bucket.push(p);
          else fuzzyBigramIndex.set(key, [p]);
        }
      }
    }
  }

  return {
    runs,
    maxRunLength,
    charCodes,
    runIndexByPos,
    offsetByPos,
    remainingByPos,
    exactIds,
    fuzzyIds,
    fuzzyBigramIndex,
    fuzzyStride,
    visitedStamp: new Uint32Array(totalChars),
    stamp: 0,
  };
}

function sharesAnyId(left: readonly number[], right: readonly number[]): boolean {
  const leftLen = left.length;
  const rightLen = right.length;
  if (leftLen === 0 || rightLen === 0) return false;
  if (leftLen === 1 && rightLen === 1) return left[0] === right[0];
  for (let i = 0; i < leftLen; i += 1) {
    const value = left[i];
    for (let j = 0; j < rightLen; j += 1) {
      if (right[j] === value) return true;
    }
  }
  return false;
}

function findBestCjkMatch(
  targetText: string,
  termKey: string,
  cjkIndex: CjkIndex,
): { surface: string; tier: 2 | 3; score: number } | null {
  const len = targetText.length;
  if (len < MIN_CJK_FUZZY_LENGTH || len > MAX_CJK_FUZZY_LENGTH || cjkIndex.maxRunLength < len) {
    return null;
  }

  const { exactIdsByChar, fuzzyIdsByChar } = getHanziPinyinIndex();
  const targetCodes: number[] = new Array(len);
  const targetExact: Array<readonly number[]> = new Array(len);
  const targetFuzzy: Array<readonly number[]> = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const ch = targetText[i];
    const ex = exactIdsByChar.get(ch);
    if (!ex || ex.length === 0) return null;
    targetCodes[i] = targetText.charCodeAt(i);
    targetExact[i] = ex;
    targetFuzzy[i] = fuzzyIdsByChar.get(ch)!;
  }

  cjkIndex.stamp += 1;
  if (cjkIndex.stamp === 0xffffffff) {
    cjkIndex.visitedStamp.fill(0);
    cjkIndex.stamp = 1;
  }
  const stamp = cjkIndex.stamp;
  const {
    runs,
    charCodes,
    runIndexByPos,
    offsetByPos,
    remainingByPos,
    exactIds,
    fuzzyIds,
    fuzzyBigramIndex,
    fuzzyStride,
    visitedStamp,
  } = cjkIndex;
  const allowOneExactMiss = len >= 4;

  let bestSurface: string | null = null;
  let bestTier: 2 | 3 = 3;
  let bestScore = -1;
  let bestOrder = Number.POSITIVE_INFINITY;

  const evaluateWindow = (startPos: number): void => {
    if (remainingByPos[startPos] < len || visitedStamp[startPos] === stamp) return;
    visitedStamp[startPos] = stamp;

    let exactCharCount = 0;
    let exactPinyinCount = 0;
    let fuzzyPinyinCount = 0;
    for (let i = 0; i < len; i += 1) {
      const p = startPos + i;
      if (charCodes[p] === targetCodes[i]) {
        exactCharCount += 1;
        exactPinyinCount += 1;
        fuzzyPinyinCount += 1;
      } else if (sharesAnyId(exactIds[p], targetExact[i])) {
        exactPinyinCount += 1;
        fuzzyPinyinCount += 1;
      } else if (sharesAnyId(fuzzyIds[p], targetFuzzy[i])) {
        fuzzyPinyinCount += 1;
      }
      const fuzzyMisses = i + 1 - fuzzyPinyinCount;
      if (fuzzyMisses > 0 && (!allowOneExactMiss || i + 1 - exactPinyinCount > 1)) {
        return;
      }
    }

    let tier: 2 | 3;
    let score: number;
    if (exactPinyinCount === len) {
      tier = 2;
      score = 200 + exactCharCount * 10 + len;
    } else if (fuzzyPinyinCount === len) {
      if (len === 2 && exactPinyinCount < 1) return;
      tier = 3;
      score = 120 + exactPinyinCount * 15 + exactCharCount * 5 + len;
    } else if (allowOneExactMiss && exactPinyinCount >= len - 1) {
      tier = 3;
      score = 100 + exactCharCount * 10 + len;
    } else {
      return;
    }

    if (
      bestSurface !== null
      && (
        tier > bestTier
        || (tier === bestTier && (score < bestScore || (score === bestScore && startPos >= bestOrder)))
      )
    ) {
      return;
    }

    const runText = runs[runIndexByPos[startPos]];
    const offset = offsetByPos[startPos];
    const surface = runText.slice(offset, offset + len);
    if (surface === termKey) return;
    bestSurface = surface;
    bestTier = tier;
    bestScore = score;
    bestOrder = startPos;
  };

  const firstFuzzy = targetFuzzy[0];
  const secondFuzzy = targetFuzzy[1];
  for (let a = 0; a < firstFuzzy.length; a += 1) {
    const prefix = firstFuzzy[a] * fuzzyStride;
    for (let b = 0; b < secondFuzzy.length; b += 1) {
      const bucket = fuzzyBigramIndex.get(prefix + secondFuzzy[b]);
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k += 1) {
        evaluateWindow(bucket[k]);
      }
    }
  }

  if (allowOneExactMiss) {
    const thirdFuzzy = targetFuzzy[2];
    const fourthFuzzy = targetFuzzy[3];
    for (let a = 0; a < thirdFuzzy.length; a += 1) {
      const prefix = thirdFuzzy[a] * fuzzyStride;
      for (let b = 0; b < fourthFuzzy.length; b += 1) {
        const bucket = fuzzyBigramIndex.get(prefix + fourthFuzzy[b]);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const pos2 = bucket[k];
          if (offsetByPos[pos2] >= 2) {
            evaluateWindow(pos2 - 2);
          }
        }
      }
    }
  }

  return bestSurface !== null ? { surface: bestSurface, tier: bestTier, score: bestScore } : null;
}

function findBestLatinOrMixedMatch(
  targetText: string,
  targetKey: string,
  termKey: string,
  dictationText: string,
  normalizedDictation: string,
  getCompactDictation: () => string,
  latinIndex: LatinSpanIndex,
): { surface: string; tier: 2 | 4; score: number } | null {
  const targetCompact = targetKey.replace(COMPACT_STRIP_PATTERN, '');
  const targetLen = targetCompact.length;
  if (targetLen < MIN_COMPOUND_COMPACT_LENGTH) return null;

  if (HAS_CJK_PATTERN.test(targetText)) {
    const compactDictation = getCompactDictation();
    if (!compactDictation.includes(targetCompact)) return null;
    if (normalizedDictation.includes(termKey)) return null;
    const escapedChars = Array.from(targetCompact).map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const surfaceMatch = new RegExp(escapedChars.join('[\\s._/-]*'), 'i').exec(dictationText);
    if (!surfaceMatch) return null;
    const surface = normalizeSpace(surfaceMatch[0]);
    if (!surface || normalizeMatchText(surface) === termKey) return null;
    return { surface, tier: 2, score: 180 + targetLen };
  }

  if (!/^[a-z0-9]+$/.test(targetCompact)) return null;

  const exactBucket = latinIndex.byCompact.get(targetCompact);
  if (exactBucket) {
    for (let i = 0; i < exactBucket.length; i += 1) {
      const span = exactBucket[i];
      if (span.normalizedRaw !== termKey) {
        return { surface: span.raw, tier: 2, score: 200 + targetLen };
      }
    }
  }

  const maxDist = targetLen >= MIN_EDIT_DISTANCE_2_LENGTH
    ? 2
    : targetLen >= MIN_EDIT_DISTANCE_1_LENGTH
      ? 1
      : 0;
  if (maxDist === 0) return null;

  latinIndex.stamp += 1;
  if (latinIndex.stamp === 0xffffffff) {
    latinIndex.visitedStamp.fill(0);
    latinIndex.stamp = 1;
  }
  const stamp = latinIndex.stamp;
  const { byLengthBigram, visitedStamp } = latinIndex;
  const { alphaMask: targetAlpha, digitMask: targetDigit } = computeAsciiCharMasks(targetCompact);
  const bigram0 = (targetCompact.charCodeAt(0) << 7) | targetCompact.charCodeAt(1);
  const bigram1 = (targetCompact.charCodeAt(3) << 7) | targetCompact.charCodeAt(4);
  const bigram2 = maxDist === 2
    ? ((targetCompact.charCodeAt(6) << 7) | targetCompact.charCodeAt(7))
    : -1;

  let bestDist = maxDist + 1;
  let bestIndex = Number.POSITIVE_INFINITY;
  let bestSurface: string | null = null;

  const scanBucket = (bucket: IndexedLatinSpan[] | undefined): void => {
    if (!bucket) return;
    for (let i = 0; i < bucket.length; i += 1) {
      const span = bucket[i];
      if (bestDist === 1 && span.index > bestIndex) break;
      if (visitedStamp[span.index] === stamp) continue;
      visitedStamp[span.index] = stamp;
      if (span.normalizedRaw === termKey) continue;
      const limit = bestDist === 1 ? 1 : maxDist;
      if (
        popcount32(targetAlpha & ~span.alphaMask) + popcount32(targetDigit & ~span.digitMask) > limit
        || popcount32(span.alphaMask & ~targetAlpha) + popcount32(span.digitMask & ~targetDigit) > limit
      ) {
        continue;
      }
      const dist = boundedDamerauLevenshtein(span.compact, targetCompact, limit);
      if (dist > 0 && dist <= limit && (dist < bestDist || (dist === bestDist && span.index < bestIndex))) {
        bestDist = dist;
        bestIndex = span.index;
        bestSurface = span.raw;
      }
    }
  };

  const scanLength = (bucketLength: number): void => {
    const lengthBase = bucketLength * 16_384;
    scanBucket(byLengthBigram.get(lengthBase + bigram0));
    scanBucket(byLengthBigram.get(lengthBase + bigram1));
    if (bigram2 >= 0) {
      scanBucket(byLengthBigram.get(lengthBase + bigram2));
    }
  };

  scanLength(targetLen);
  scanLength(targetLen - 1);
  scanLength(targetLen + 1);
  if (maxDist === 2 && bestDist > 1) {
    scanLength(targetLen - 2);
    scanLength(targetLen + 2);
  }

  return bestSurface !== null
    ? { surface: bestSurface, tier: 4, score: 100 - bestDist * 30 + targetLen }
    : null;
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiOnly(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 127) return false;
  }
  return true;
}

function dictationContainsExactTerm(normalizedDictation: string, termKey: string): boolean {
  if (!termKey) return false;
  let pos = normalizedDictation.indexOf(termKey);
  if (pos === -1) return false;
  if (HAS_CJK_PATTERN.test(termKey)) return true;
  if (!isAsciiOnly(termKey)) {
    const escaped = termKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i').test(normalizedDictation);
  }
  const termLen = termKey.length;
  const dictLen = normalizedDictation.length;
  while (pos !== -1) {
    const beforeOk = pos === 0 || !isAsciiAlphaNum(normalizedDictation.charCodeAt(pos - 1));
    const end = pos + termLen;
    const afterOk = end === dictLen || !isAsciiAlphaNum(normalizedDictation.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    pos = normalizedDictation.indexOf(termKey, pos + 1);
  }
  return false;
}

export function buildFuzzyUserDictionaryMatches(
  dictationText: string,
  hints: DictationRefinementContext['dictionaryAliasHints'],
  userDictionary?: string,
  options: DictionaryMatchOptions = {},
): string | undefined {
  const normalizedDictation = normalizeMatchText(dictationText);
  if (!normalizedDictation) return undefined;

  const maxHintsScanned = options.maxHintsScanned ?? DEFAULT_MAX_HINTS_SCANNED;
  const maxAliasesScanned = options.maxAliasesScanned ?? DEFAULT_MAX_ALIASES_SCANNED;
  const maxMatches = options.maxMatches ?? DEFAULT_MAX_MATCHES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  const candidates: NormalizedCandidate[] = [];
  const seenCandidateTermKeys = new Set<string>();

  if (Array.isArray(hints)) {
    for (const hint of hints.slice(0, maxHintsScanned)) {
      const term = normalizeSpace(typeof hint?.term === 'string' ? hint.term : '');
      const termKey = term.toLocaleLowerCase();
      if (!term || !termKey || seenCandidateTermKeys.has(termKey)) continue;
      seenCandidateTermKeys.add(termKey);
      const aliases = Array.isArray(hint.aliases)
        ? hint.aliases
          .slice(0, maxAliasesScanned)
          .map((alias) => {
            const text = normalizeSpace(typeof alias?.text === 'string' ? alias.text : '');
            return {
              text,
              matchText: text.toLocaleLowerCase(),
              count: normalizePositiveInteger(alias?.count),
            };
          })
          .filter((alias) => alias.text && alias.matchText && alias.matchText !== termKey)
          .sort((a, b) => b.count - a.count || b.text.length - a.text.length)
        : [];
      candidates.push({
        term,
        termKey,
        frequency: normalizePositiveInteger(hint.frequency),
        aliases,
        topAliasCount: aliases[0]?.count ?? 0,
      });
    }
  }

  if (candidates.length < maxHintsScanned && userDictionary) {
    for (const term of extractTermsFromUserDictionary(userDictionary)) {
      if (candidates.length >= maxHintsScanned) break;
      const termKey = term.toLocaleLowerCase();
      if (!termKey || seenCandidateTermKeys.has(termKey)) continue;
      seenCandidateTermKeys.add(termKey);
      candidates.push({
        term,
        termKey,
        frequency: 1,
        aliases: [],
        topAliasCount: 0,
      });
    }
  }

  if (candidates.length === 0) return undefined;

  candidates.sort((a, b) => b.frequency - a.frequency || b.topAliasCount - a.topAliasCount);

  let latinIndex: LatinSpanIndex | null = null;
  let cjkIndex: CjkIndex | null = null;
  let compactDictation: string | null = null;
  const getLatinIndex = (): LatinSpanIndex => (latinIndex ??= buildLatinSpanIndex(dictationText));
  const getCjkIndex = (): CjkIndex => (cjkIndex ??= buildCjkIndex(dictationText));
  const getCompactDictation = (): string => (compactDictation ??= normalizedDictation.replace(COMPACT_STRIP_PATTERN, ''));

  const matches: MatchCandidate[] = [];
  for (const candidate of candidates) {
    const exactAlias = candidate.aliases.find((alias) => dictationContainsExactTerm(normalizedDictation, alias.matchText));
    if (exactAlias) {
      matches.push({
        surface: exactAlias.text,
        term: candidate.term,
        termKey: candidate.termKey,
        pairKey: `${exactAlias.matchText}=>${candidate.termKey}`,
        tier: 1,
        score: 1000 + exactAlias.count,
        frequency: candidate.frequency,
      });
      continue;
    }

    if (dictationContainsExactTerm(normalizedDictation, candidate.termKey)) {
      continue;
    }

    let bestFuzzy: { surface: string; tier: 2 | 3 | 4; score: number } | null = null;
    for (let probeIndex = -1; probeIndex < candidate.aliases.length; probeIndex += 1) {
      const probe = probeIndex < 0 ? candidate.term : candidate.aliases[probeIndex].text;
      const probeKey = probeIndex < 0 ? candidate.termKey : candidate.aliases[probeIndex].matchText;
      const match = PURE_CJK_PATTERN.test(probe)
        ? findBestCjkMatch(probe, candidate.termKey, getCjkIndex())
        : findBestLatinOrMixedMatch(
          probe,
          probeKey,
          candidate.termKey,
          dictationText,
          normalizedDictation,
          getCompactDictation,
          getLatinIndex(),
        );
      if (match && (!bestFuzzy || match.tier < bestFuzzy.tier || (match.tier === bestFuzzy.tier && match.score > bestFuzzy.score))) {
        bestFuzzy = match;
        if (match.tier === 2) break;
      }
    }

    if (bestFuzzy) {
      const surfaceKey = normalizeMatchText(bestFuzzy.surface);
      if (surfaceKey && surfaceKey !== candidate.termKey) {
        matches.push({
          surface: bestFuzzy.surface,
          term: candidate.term,
          termKey: candidate.termKey,
          pairKey: `${surfaceKey}=>${candidate.termKey}`,
          tier: bestFuzzy.tier,
          score: bestFuzzy.score,
          frequency: candidate.frequency,
        });
      }
    }
  }

  if (matches.length === 0) return undefined;

  matches.sort((a, b) => a.tier - b.tier || b.frequency - a.frequency || b.score - a.score);

  const lines: string[] = [];
  const seenTerms = new Set<string>();
  const seenPairs = new Set<string>();
  for (const match of matches) {
    if (lines.length >= maxMatches) break;
    if (seenTerms.has(match.termKey) || seenPairs.has(match.pairKey)) continue;
    seenTerms.add(match.termKey);
    seenPairs.add(match.pairKey);
    lines.push(`- “${match.surface}” 可能是 “${match.term}”`);
  }

  const block = lines.join('\n');
  return block.length > maxChars
    ? block.slice(0, maxChars).trim()
    : block || undefined;
}
