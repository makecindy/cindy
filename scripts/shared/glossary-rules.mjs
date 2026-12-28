import { createHash } from 'node:crypto';

export const WORD_BOUNDARY = 'A-Za-z0-9_-';

const CJK_PUNCT = '，。；：！？、（）「」【】《》“”‘’…';
const CJK_CHAR = '\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af';

const TOKEN_TAIL = `(?:(?![${CJK_PUNCT}${CJK_CHAR}])(?!\\.\\.\\.)(?![,;:!?](?=\\s*[${CJK_CHAR}]))\\S)+`;

const URL_TOKEN = new RegExp(`\\b[a-z][\\w-]*://${TOKEN_TAIL}`, 'gi');

const EMAIL_TOKEN = new RegExp(`[A-Za-z0-9._%+-]+@${TOKEN_TAIL}`, 'g');

const FILENAME_TOKEN = /\b[A-Za-z0-9_-]*[A-Za-z][A-Za-z0-9_-]*\.[a-z]+\b/g;

const SLASH_COMMAND_TOKEN = /(?:^|(?<=[\s(,，、`'"]))\/[a-z][a-z0-9-]*(?![A-Za-z0-9_/-])/g;

export function stripNonProse(text) {
  return text
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/<\/?\d+>/g, ' ')
    .replace(/\$t\([^)]*\)/g, ' ')
    .replace(URL_TOKEN, ' ')
    .replace(EMAIL_TOKEN, ' ')
    .replace(FILENAME_TOKEN, ' ')
    .replace(SLASH_COMMAND_TOKEN, ' ');
}

export function normalizeApostrophes(text) {
  return text.replace(/\u2019/g, "'");
}

export function occursIn(text, term) {
  if (!term) return false;
  const normalizedText = normalizeApostrophes(text);
  const normalizedTerm = normalizeApostrophes(term);
  if (/^[\x20-\x7e]+$/.test(normalizedTerm)) {
    const escaped = normalizedTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![${WORD_BOUNDARY}])${escaped}s?(?![${WORD_BOUNDARY}])`).test(normalizedText);
  }
  return normalizedText.includes(normalizedTerm);
}

export function makeSourceTermMatcher(word) {
  if (!word) return null;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let forms;
  if (/[^aeiou]y$/i.test(word)) {
    forms = `(?:${escaped}|${escaped.replace(/y$/i, '')}ies)`;
  } else if (/(?:s|x|z|ch|sh)$/i.test(word)) {
    forms = `(?:${escaped}(?:es)?)`;
  } else {
    forms = `(?:${escaped}s?)`;
  }
  return new RegExp(`(?<![${WORD_BOUNDARY}])${forms}(?![${WORD_BOUNDARY}])`, 'i');
}

export function sourceMentions(source, word) {
  const re = makeSourceTermMatcher(word);
  return re ? re.test(source) : false;
}

export function caseStandardFor(term, locale) {
  if (term.checkCase === false) return null;
  if (term.translations?.[locale] === term.en) return term.en;
  const also = term.alsoAllowed?.[locale] ?? [];
  return also.some((e) => e?.text === term.en) ? term.en : null;
}

export function countOccurrences(text, term, { caseInsensitive = false } = {}) {
  if (!term) return 0;
  const normalizedText = normalizeApostrophes(text);
  const normalizedTerm = normalizeApostrophes(term);
  if (/^[\x20-\x7e]+$/.test(normalizedTerm)) {
    const escaped = normalizedTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `(?<![${WORD_BOUNDARY}])${escaped}s?(?![${WORD_BOUNDARY}])`,
      caseInsensitive ? 'gi' : 'g',
    );
    return [...normalizedText.matchAll(re)].length;
  }
  let n = 0;
  let from = 0;
  for (;;) {
    const i = normalizedText.indexOf(normalizedTerm, from);
    if (i < 0) return n;
    n += 1;
    from = i + normalizedTerm.length;
  }
}

export function countHalfWidthPunct(text) {
  let n = [...text.matchAll(new RegExp(HALF_WIDTH_AFTER_HAN.source, 'g'))].length;
  if (HAS_CJK.test(text)) {
    n += [...text.matchAll(new RegExp(HALF_WIDTH_IN_CJK_PROSE.source, 'g'))].length;
  }
  return n;
}

function stripPluralSuffix(match, standard) {
  return match.length > standard.length ? match.replace(/s$/, '') : match;
}

export function findCaseMismatch(text, standard) {
  if (!/^[A-Za-z][A-Za-z0-9 ]*$/.test(standard)) return null;
  const escaped = standard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![${WORD_BOUNDARY}])${escaped}s?(?![${WORD_BOUNDARY}])`, 'gi');
  for (const m of text.matchAll(re)) {
    const hit = stripPluralSuffix(m[0], standard);
    if (hit !== standard) return hit;
  }
  return null;
}

export function countCaseMismatches(text, standard) {
  if (!/^[A-Za-z][A-Za-z0-9 ]*$/.test(standard)) return 0;
  const escaped = standard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![${WORD_BOUNDARY}])${escaped}s?(?![${WORD_BOUNDARY}])`, 'gi');
  let n = 0;
  for (const m of text.matchAll(re)) {
    if (stripPluralSuffix(m[0], standard) !== standard) n += 1;
  }
  return n;
}

export function makeExemptChecker(list) {
  const exact = new Set();
  const prefixes = [];
  for (const item of list ?? []) {
    if (item.endsWith('.')) prefixes.push(item);
    else exact.add(item);
  }
  return (key) => exact.has(key) || prefixes.some((p) => key.startsWith(p));
}

export const HALFWIDTH_PUNCT_LOCALES = new Set(['zh-CN', 'zh-TW', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh']);
export const ELLIPSIS_LOCALES = new Set(['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'id', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh']);

const HALF_WIDTH_AFTER_HAN = new RegExp(
  `[一-鿿）)」』】》〉”’][,:;!?]|["'\`][,:;!?](?=\\s*[${CJK_CHAR}])|[A-Za-z0-9_-][,:;!?](?=\\s*[${CJK_CHAR}])`,
);

const HAS_CJK = new RegExp(`[${CJK_CHAR}]`);

const HALF_WIDTH_IN_CJK_PROSE = new RegExp(`[A-Za-z0-9_-][!?]\\s*$`);
const ASCII_ELLIPSIS = /\.\.\./;

const PROSE_PLACEHOLDER = '中';

export const FULL_WIDTH_PUNCT = Object.freeze({
  ',': '，',
  ':': '：',
  ';': '；',
  '!': '！',
  '?': '？',
});

export function normalizeForPunctuation(text) {
  return text
    .replace(/\}\}\s*[,:;!?]\s*\{\{/g, '}} {{')
    .replace(/\{\{[^}]*\}\}/g, PROSE_PLACEHOLDER)
    .replace(/<\/?\d+>/g, PROSE_PLACEHOLDER)
    .replace(/\$t\([^)]*\)/g, PROSE_PLACEHOLDER)
    .replace(new RegExp(`${URL_TOKEN.source}(?=[,;:!?]\\s*[${CJK_CHAR}])`, 'gi'), PROSE_PLACEHOLDER)
    .replace(new RegExp(`${EMAIL_TOKEN.source}(?=[,;:!?]\\s*[${CJK_CHAR}])`, 'g'), PROSE_PLACEHOLDER)
    .replace(
      new RegExp(`${FILENAME_TOKEN.source}(?=[,;:!?]\\s*[${CJK_CHAR}])`, 'g'),
      PROSE_PLACEHOLDER,
    )
    .replace(URL_TOKEN, ' ')
    .replace(EMAIL_TOKEN, ' ')
    .replace(FILENAME_TOKEN, ' ');
}

export function findHalfWidthPunct(text) {
  const m = text.match(HALF_WIDTH_AFTER_HAN);
  if (m) return m[0].slice(-1);
  if (!HAS_CJK.test(text)) return null;
  const m2 = text.match(HALF_WIDTH_IN_CJK_PROSE);
  return m2 ? m2[0].trimEnd().slice(-1) : null;
}

export function hasAsciiEllipsis(text) {
  return ASCII_ELLIPSIS.test(text);
}

export const ENGLISH_COPY_RULES = Object.freeze(['en-please', 'en-successfully', 'en-straight-quote', 'en-bare-action']);

const EN_PLEASE = /(?<![A-Za-z])please(?![A-Za-z])/gi;
const EN_SUCCESSFULLY = /(?<![A-Za-z])successfully(?![A-Za-z])/gi;
const EN_BARE_ACTION = /^(?:confirm|ok|okay|submit)$/i;

export function findEnglishCopyIssues(text) {
  const prose = stripNonProse(text);
  const issues = [];
  const please = prose.match(EN_PLEASE)?.length ?? 0;
  if (please > 0) issues.push({ rule: 'en-please', detail: `please×${please}` });
  const successfully = prose.match(EN_SUCCESSFULLY)?.length ?? 0;
  if (successfully > 0) issues.push({ rule: 'en-successfully', detail: `successfully×${successfully}` });
  const quotes = prose.match(/"/g)?.length ?? 0;
  if (quotes > 0) issues.push({ rule: 'en-straight-quote', detail: `"×${quotes}` });
  if (EN_BARE_ACTION.test(text.trim())) issues.push({ rule: 'en-bare-action', detail: text.trim() });
  return issues;
}

/**
 * 英文写法规则的豁免判定:按规则、按**精确 key**。
 *
 * 用途只有一种——整条文案必须原样展示格式字面量,例如插件市场说明里的
 * `{"source": "local", "path": "…"}`:换成弯引号示例就失效,静态扫描又分不出它与正文
 * 引号。登记进 baseline 不行:baseline 指纹带文案摘要,说明文字一改就失配,新内容
 * 只能再登记成「存量违规」。
 *
 * 刻意不接受子树前缀(以 `.` 结尾):一个前缀会把整段未来新增的文案一起放过。
 * 未知规则名同样直接报错,免得拼错的规则名让豁免静默失效。
 *
 * @param {Readonly<Record<string, readonly string[]>> | undefined} exempt
 * @returns {(rule: string, key: string) => boolean}
 */
export function makeEnglishCopyExemptChecker(exempt) {
  const byRule = new Map();
  for (const [rule, keys] of Object.entries(exempt ?? {})) {
    if (!ENGLISH_COPY_RULES.includes(rule)) {
      throw new Error(`englishCopyExempt 的规则名未知:${rule}(可选 ${ENGLISH_COPY_RULES.join(' / ')})`);
    }
    for (const key of keys) {
      if (key.endsWith('.')) throw new Error(`englishCopyExempt 只接受精确 key,不接受前缀:${key}`);
    }
    byRule.set(rule, new Set(keys));
  }
  return (rule, key) => byRule.get(rule)?.has(key) ?? false;
}

/**
 * 文案摘要:整条文案 sha256 的前 12 位。根门禁 baseline 指纹与手写 catalog 的存量清单
 * 共用这一份,口径不能分叉。
 *
 * @param {string} text
 * @returns {string}
 */
export function countStraightProseQuotes(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('$ ') || trimmed.startsWith('`')) return 0;
  if (trimmed.includes('{"')) return 0;
  const prose = stripNonProse(raw);
  let count = 0;
  for (const match of prose.matchAll(/"([^"]*)"/g)) {
    if (!isCodeLiteral(match[1].trim())) count += 1;
  }
  return count;
}

const CODE_LITERALS = new Set([
  'custom',
  'codex',
  'pi',
  'providers',
  'include',
  'cindy',
  'local',
  'source',
  'default',
  'auto',
  'true',
  'false',
  'null',
  'none',
  'json',
  'yaml',
]);

function isCodeLiteral(inner) {
  if (!inner) return false;
  if (CODE_LITERALS.has(inner.toLowerCase())) return true;
  if (/[a-z][A-Z]/.test(inner)) return true;
  if (/^[A-Za-z][\w.+/@:-]*$/.test(inner) && /[-_.+/@:]/.test(inner)) return true;
  return false;
}
export function textDigest(text) {
  return createHash('sha256').update(text ?? '').digest('hex').slice(0, 12);
}

/**
 * 手写英文文案(原生菜单、OAuth 结果页、登录页等不走 locale JSON 的 catalog)的英文写法审计。
 *
 * 根门禁只读 locale JSON,这些 catalog 由各自的测试把关。它们的既有问题单独冻结在调用方
 * 的 `known` 清单里,指纹与根门禁 baseline 同口径:`key\trule\t命中次数\t文案摘要`。
 * 只按 key + rule 冻结的话,已冻结的文案再追加一处同类违规(please×1 → please×2)也会被当
 * 成存量放行;带上次数与摘要后,文案任何改动都会让旧条目失效,迫使重新确认——只减不增。
 * 新增违规报 added,已修好或文案已变而仍挂在清单上的报 stale。
 *
 * entries 只传 en 文案:[{ key, value }]。
 *
 * @param {readonly { key: string, value: string }[]} entries
 * @param {{ isExempt?: (rule: string, key: string) => boolean, known?: readonly string[] }} [options]
 * @returns {{ added: string[], stale: string[] }}
 */
export function auditEnglishCopy(entries, { isExempt = () => false, known = [] } = {}) {
  const knownSet = new Set(known);
  const hit = new Set();
  const added = [];
  for (const { key, value } of entries) {
    for (const issue of findEnglishCopyIssues(value)) {
      if (isExempt(issue.rule, key)) continue;
      const fingerprint = `${key}\t${issue.rule}\t${issue.detail}\t${textDigest(value)}`;
      if (knownSet.has(fingerprint)) hit.add(fingerprint);
      else added.push(`${key}: ${issue.rule}(${issue.detail})— ${value}`);
    }
  }
  const stale = [...knownSet].filter((fingerprint) => !hit.has(fingerprint)).sort();
  return { added, stale };
}
