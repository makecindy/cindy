import {
  hasUnquotedComma,
  isCssFontExpression,
  quoteFontFamily,
  unquoteFontFamily,
} from './fontFamilyValue';

interface LocalFontRecord {
  readonly family?: string;
}

type QueryLocalFonts = () => Promise<ReadonlyArray<LocalFontRecord>>;

export type LocalFontAvailability =
  | { readonly status: 'ready'; readonly families: readonly string[] }
  | { readonly status: 'unavailable' };

export interface LocalFontMatch {
  readonly family: string;
  readonly alias?: string;
  readonly matchedByAlias: boolean;
}

interface CjkAliasEntry {
  readonly label: string;
  readonly keywords: readonly string[];
}

const EXACT_CJK_FONT_ALIASES: ReadonlyMap<string, CjkAliasEntry> = new Map([
  ['pingfang sc', { label: '苹方-简', keywords: ['苹方', '苹方-简', '苹方简'] }],
  ['pingfang tc', { label: '苹方-繁', keywords: ['苹方', '苹方-繁', '苹方繁'] }],
  ['pingfang hk', { label: '苹方-港', keywords: ['苹方', '苹方-港', '苹方港'] }],
  ['pingfang mo', { label: '苹方-澳', keywords: ['苹方', '苹方-澳', '苹方澳'] }],
  ['heiti sc', { label: '黑体-简', keywords: ['黑体', '黑体-简'] }],
  ['heiti tc', { label: '黑体-繁', keywords: ['黑体', '黑体-繁'] }],
  ['stheiti', { label: '华文黑体', keywords: ['华文黑体', '黑体'] }],
  ['songti sc', { label: '宋体-简', keywords: ['宋体', '宋体-简'] }],
  ['songti tc', { label: '宋体-繁', keywords: ['宋体', '宋体-繁'] }],
  ['stsong', { label: '华文宋体', keywords: ['华文宋体', '宋体'] }],
  ['stzhongsong', { label: '华文中宋', keywords: ['华文中宋', '中宋', '宋体'] }],
  ['kaiti sc', { label: '楷体-简', keywords: ['楷体', '楷体-简'] }],
  ['kaiti tc', { label: '楷体-繁', keywords: ['楷体', '楷体-繁'] }],
  ['stkaiti', { label: '华文楷体', keywords: ['华文楷体', '楷体'] }],
  ['stfangsong', { label: '华文仿宋', keywords: ['华文仿宋', '仿宋'] }],
  ['hiragino sans gb', { label: '冬青黑体', keywords: ['冬青黑体', '冬青'] }],
  ['yuanti sc', { label: '圆体-简', keywords: ['圆体', '圆体-简'] }],
  ['yuanti tc', { label: '圆体-繁', keywords: ['圆体', '圆体-繁'] }],
  ['lantinghei sc', { label: '兰亭黑-简', keywords: ['兰亭黑', '方正兰亭黑'] }],
  ['lantinghei tc', { label: '兰亭黑-繁', keywords: ['兰亭黑', '方正兰亭黑'] }],
  ['baoli sc', { label: '报隶-简', keywords: ['报隶', '隶书'] }],
  ['libian sc', { label: '隶变-简', keywords: ['隶变', '隶书'] }],
  ['stliti', { label: '华文隶书', keywords: ['华文隶书', '隶书'] }],
  ['wawati sc', { label: '娃娃体-简', keywords: ['娃娃体'] }],
  ['weibei sc', { label: '魏碑-简', keywords: ['魏碑'] }],
  ['xingkai sc', { label: '行楷-简', keywords: ['行楷'] }],
  ['stxingkai', { label: '华文行楷', keywords: ['华文行楷', '行楷'] }],
  ['yuppy sc', { label: '雅痞-简', keywords: ['雅痞'] }],
  ['hannotate sc', { label: '手札体-简', keywords: ['手札体'] }],
  ['hanzipen sc', { label: '翩翩体-简', keywords: ['翩翩体'] }],
  ['microsoft yahei', { label: '微软雅黑', keywords: ['微软雅黑', '雅黑'] }],
  ['microsoft yahei ui', { label: '微软雅黑 UI', keywords: ['微软雅黑', '雅黑'] }],
  ['microsoft jhenghei', { label: '微软正黑体', keywords: ['微软正黑体', '正黑体'] }],
  ['microsoft jhenghei ui', { label: '微软正黑体 UI', keywords: ['微软正黑体', '正黑体'] }],
  ['simsun', { label: '宋体', keywords: ['宋体', '中易宋体'] }],
  ['nsimsun', { label: '新宋体', keywords: ['新宋体', '宋体'] }],
  ['simhei', { label: '黑体', keywords: ['黑体', '中易黑体'] }],
  ['kaiti', { label: '楷体', keywords: ['楷体'] }],
  ['fangsong', { label: '仿宋', keywords: ['仿宋'] }],
  ['dengxian', { label: '等线', keywords: ['等线'] }],
  ['youyuan', { label: '幼圆', keywords: ['幼圆', '圆体'] }],
  ['lisu', { label: '隶书', keywords: ['隶书'] }],
  ['misans', { label: '小米 MiSans', keywords: ['小米', '小米兰亭', '小米字体'] }],
]);

const PREFIX_CJK_FONT_ALIASES: ReadonlyArray<readonly [prefix: string, entry: CjkAliasEntry]> = [
  ['harmonyos sans', { label: '鸿蒙黑体', keywords: ['鸿蒙', '鸿蒙字体', '鸿蒙黑体'] }],
  ['alibaba puhuiti', { label: '阿里巴巴普惠体', keywords: ['阿里巴巴普惠体', '阿里普惠体', '普惠体'] }],
  ['source han sans', { label: '思源黑体', keywords: ['思源黑体', '思源'] }],
  ['source han serif', { label: '思源宋体', keywords: ['思源宋体', '思源'] }],
  ['noto sans cjk', { label: '思源黑体 (Noto)', keywords: ['思源黑体', '思源'] }],
  ['noto serif cjk', { label: '思源宋体 (Noto)', keywords: ['思源宋体', '思源'] }],
  ['lxgw wenkai mono', { label: '霞鹜文楷等宽', keywords: ['霞鹜文楷', '霞鹜文楷等宽', '文楷', '霞鹜'] }],
  ['lxgw wenkai', { label: '霞鹜文楷', keywords: ['霞鹜文楷', '文楷', '霞鹜'] }],
  ['sarasa mono', { label: '更纱黑体等宽', keywords: ['更纱黑体', '更纱等宽', '更纱'] }],
  ['sarasa term', { label: '更纱黑体终端', keywords: ['更纱黑体', '更纱终端', '更纱'] }],
  ['sarasa ', { label: '更纱黑体', keywords: ['更纱黑体', '更纱'] }],
  ['maple mono', { label: '枫叶等宽', keywords: ['枫叶等宽'] }],
];

const BLOCKED_SYMBOL_FONT_RE =
  /^(?:lastresort|wingdings(?:\s*[23])?|webdings|zapf dingbats|symbol|apple braille|apple symbols|apple color emoji|segoe ui emoji|segoe ui symbol|segoe color emoji|noto color emoji|noto emoji|twemoji mozilla|marlett|segoe mdl2 assets|segoe fluent icons|hololens mdl2 assets|bookshelf symbol(?:\s*\d+)?|ms reference specialty|ms outlook|mt extra)$/i;
const BLOCKED_ORNAMENTS_RE = /\bornaments$/i;

export function isBlockedFontFamilyName(value: string): boolean {
  const raw = value.trim();
  if (!raw || isCssFontExpression(raw)) {
    return false;
  }
  const cleaned = unquoteFontFamily(raw);
  if (!cleaned) return false;
  if (cleaned.startsWith('.')) return true;
  return BLOCKED_SYMBOL_FONT_RE.test(cleaned) || BLOCKED_ORNAMENTS_RE.test(cleaned);
}

function resolveCjkAliasEntry(lowerFamily: string): CjkAliasEntry | undefined {
  const exact = EXACT_CJK_FONT_ALIASES.get(lowerFamily);
  if (exact) return exact;
  for (const [prefix, entry] of PREFIX_CJK_FONT_ALIASES) {
    if (lowerFamily.startsWith(prefix)) return entry;
  }
  return undefined;
}

export function getFontFamilyAlias(family: string): string | undefined {
  const lower = family.trim().toLowerCase();
  if (!lower) return undefined;
  return resolveCjkAliasEntry(lower)?.label;
}

export function searchFontFamilies(
  families: readonly string[],
  query: string,
): LocalFontMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return families.map((family) => ({
      family,
      alias: getFontFamilyAlias(family),
      matchedByAlias: false,
    }));
  }

  const compactNeedle = needle.replace(/[\s-]+/g, '');
  const scored: Array<{
    match: LocalFontMatch;
    rank: number;
    index: number;
  }> = [];

  families.forEach((family, index) => {
    const lower = family.toLowerCase();
    const compactFamily = lower.replace(/[\s-]+/g, '');
    const aliasEntry = resolveCjkAliasEntry(lower);

    let familyRank = Number.POSITIVE_INFINITY;
    if (lower === needle || (compactNeedle.length >= 2 && compactFamily === compactNeedle)) {
      familyRank = 0;
    } else if (
      lower.startsWith(needle) ||
      (compactNeedle.length >= 2 && compactFamily.startsWith(compactNeedle))
    ) {
      familyRank = 1;
    } else if (lower.includes(` ${needle}`) || lower.includes(`-${needle}`)) {
      familyRank = 3;
    } else if (
      lower.includes(needle) ||
      (compactNeedle.length >= 2 && compactFamily.includes(compactNeedle))
    ) {
      familyRank = 4;
    }

    let aliasRank = Number.POSITIVE_INFINITY;
    if (aliasEntry) {
      const allTerms = [
        aliasEntry.label.toLowerCase(),
        ...aliasEntry.keywords.map((k) => k.toLowerCase()),
      ];
      const isRegionalNonSc = /\b(hk|mo|tc)\b/.test(lower);
      const regionalPenalty = isRegionalNonSc ? 0.5 : 0;
      if (aliasEntry.label.toLowerCase() === needle) {
        aliasRank = 0;
      } else if (allTerms.some((term) => term === needle)) {
        aliasRank = 1 + regionalPenalty;
      } else if (allTerms.some((term) => term.startsWith(needle))) {
        aliasRank = 2 + regionalPenalty;
      } else if (allTerms.some((term) => term.includes(needle))) {
        aliasRank = 5 + regionalPenalty;
      }
    }

    const bestRank = Math.min(familyRank, aliasRank);
    if (!Number.isFinite(bestRank)) return;

    scored.push({
      match: {
        family,
        alias: aliasEntry?.label,
        matchedByAlias: aliasRank < familyRank,
      },
      rank: bestRank,
      index,
    });
  });

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return scored.map((item) => item.match);
}

let cache: Promise<LocalFontAvailability> | null = null;
const glyphUsabilityCache = new Map<string, boolean>();
const fallbackProbeSupportCache = new Map<string, boolean>();

function getQueryLocalFonts(): QueryLocalFonts | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { queryLocalFonts?: unknown };
  const candidate = win.queryLocalFonts;
  if (typeof candidate !== 'function') return null;
  return () => (candidate as QueryLocalFonts).call(win);
}

export function collectFontFamilies(fonts: ReadonlyArray<LocalFontRecord>): string[] {
  const seen = new Set<string>();
  const families: string[] = [];
  for (const font of fonts) {
    const family = typeof font?.family === 'string' ? font.family.trim() : '';
    if (!family || isBlockedFontFamilyName(family)) continue;
    const key = family.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    families.push(family);
  }
  return families.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

export async function loadLocalFontFamilies(): Promise<LocalFontAvailability> {
  cache ??= (async (): Promise<LocalFontAvailability> => {
    const query = getQueryLocalFonts();
    if (!query) {
      console.warn('[local-fonts] queryLocalFonts is not available in this renderer');
      return { status: 'unavailable' };
    }
    try {
      const families = collectFontFamilies(await query());
      if (!families.length) console.warn('[local-fonts] queryLocalFonts returned no families');
      return families.length ? { status: 'ready', families } : { status: 'unavailable' };
    } catch (error) {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.warn('[local-fonts] queryLocalFonts rejected', reason);
      return { status: 'unavailable' };
    }
  })();
  return cache;
}

export function resetLocalFontFamiliesCache(): void {
  cache = null;
  glyphUsabilityCache.clear();
  fallbackProbeSupportCache.clear();
}

export function isFontFamilyStack(value: string): boolean {
  return hasUnquotedComma(value);
}

export function isFontFamilyInstalled(families: readonly string[], value: string): boolean {
  const needle = value.trim().toLowerCase();
  if (!needle) return true;
  return families.some((family) => family.toLowerCase() === needle);
}

export function familyHasUsableGlyphs(family: string): boolean {
  const raw = family.trim();
  if (!raw || isCssFontExpression(raw)) {
    return true;
  }
  if (isBlockedFontFamilyName(raw)) return false;
  if (typeof document === 'undefined') return true;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return true;
  const unquoted = unquoteFontFamily(raw);
  if (!unquoted) return true;

  const cacheKey = unquoted.toLowerCase();
  const cached = glyphUsabilityCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return true;
    const renderGlyph = (ch: string, fontSpec: string) => {
      ctx.clearRect(0, 0, 64, 64);
      ctx.font = fontSpec;
      ctx.textBaseline = 'middle';
      ctx.fillText(ch, 2, 32);
      return ctx.getImageData(0, 0, 64, 64).data;
    };
    const isBlank = (data: Uint8ClampedArray) => {
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 0) return false;
      }
      return true;
    };
    const identical = (left: Uint8ClampedArray, right: Uint8ClampedArray) => {
      if (left.length !== right.length) return false;
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false;
      }
      return true;
    };
    const isPairBroken = (left: Uint8ClampedArray, right: Uint8ClampedArray) =>
      isBlank(left) || isBlank(right) || identical(left, right);

    const quotedFamily = quoteFontFamily(unquoted);
    const probePairs: ReadonlyArray<readonly [string, string, string]> = [
      ['a', 'b', 'monospace'],
      ['1', '2', 'monospace'],
      ['中', '文', 'sans-serif'],
    ];

    for (const [firstChar, secondChar, fallback] of probePairs) {
      const probeKey = `${firstChar}:${secondChar}:${fallback}`;
      let fallbackSupportsPair = fallbackProbeSupportCache.get(probeKey);
      if (fallbackSupportsPair === undefined) {
        const fbFirst = renderGlyph(firstChar, `48px ${fallback}`);
        const fbSecond = renderGlyph(secondChar, `48px ${fallback}`);
        fallbackSupportsPair = !isPairBroken(fbFirst, fbSecond);
        fallbackProbeSupportCache.set(probeKey, fallbackSupportsPair);
      }
      if (!fallbackSupportsPair) continue;

      const candidateFirst = renderGlyph(firstChar, `48px ${quotedFamily}, ${fallback}`);
      const candidateSecond = renderGlyph(secondChar, `48px ${quotedFamily}, ${fallback}`);
      if (isPairBroken(candidateFirst, candidateSecond)) {
        glyphUsabilityCache.set(cacheKey, false);
        return false;
      }
    }

    glyphUsabilityCache.set(cacheKey, true);
    return true;
  } catch {
    return true;
  }
}
