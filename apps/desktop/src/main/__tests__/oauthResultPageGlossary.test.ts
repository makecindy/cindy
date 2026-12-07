import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ELLIPSIS_LOCALES,
  HALFWIDTH_PUNCT_LOCALES,
  auditEnglishCopy,
  countOccurrences,
  findCaseMismatch,
  findHalfWidthPunct,
  hasAsciiEllipsis,
  makeEnglishCopyExemptChecker,
  makeExemptChecker,
  normalizeForPunctuation,
  stripNonProse,
  caseStandardFor,
  sourceMentions,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore -- 共享规则是 .mjs,没有类型声明;这里只用它做断言
} from '../../../../../scripts/shared/glossary-rules.mjs';

import {
  buildOAuthReturnAction,
  getGhostOAuthResultCopy,
  getRemoteOAuthCallbackCopy,
  getOAuthNeutralResultCopy,
  getProviderOAuthResultCopy,
  type OAuthResultPageLang,
} from '../oauthResultPage';

const REPO_ROOT = resolve(__dirname, '../../../../..');

interface GlossaryTerm {
  id: string;
  status: 'decided' | 'proposed';
  en: string;
  translations?: Record<string, string>;
  forbidden?: Record<string, (string | { text: string; whenEn: string })[]>;
  exempt?: string[];
  checkCase?: boolean;
}

const glossary = JSON.parse(readFileSync(resolve(REPO_ROOT, 'i18n/glossary.json'), 'utf8')) as {
  locales: string[];
  sourceLocale: string;
  punctuationExempt?: string[];
  englishCopyExempt?: Record<string, string[]>;
  terms: GlossaryTerm[];
};

const KNOWN_ENGLISH_COPY_ISSUES: readonly string[] = [
  'desktop:oauthResultPage.ghost.errors.internal\ten-please\tplease×1\t31aaff145ea8',
  'desktop:oauthResultPage.ghost.errors.invalid-callback\ten-please\tplease×1\td53f3921b575',
];

const LANGS: OAuthResultPageLang[] = ['zh', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'id', 'it', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh'];
const toLocale = (lang: OAuthResultPageLang) => (lang === 'zh' ? 'zh-CN' : lang);

const PROVIDER = 'Notion';
const BRAND = 'Cindy';

function collectEntries(): { locale: string; key: string; value: string }[] {
  const out: { locale: string; key: string; value: string }[] = [];
  const push = (lang: OAuthResultPageLang, key: string, value: string) => {
    out.push({ locale: toLocale(lang), key: `desktop:oauthResultPage.${key}`, value });
  };

  for (const lang of LANGS) {
    for (const [key, value] of Object.entries(getRemoteOAuthCallbackCopy(lang))) push(lang, `remote.${key}`, value);
    const provider = getProviderOAuthResultCopy(lang, PROVIDER, BRAND);
    for (const [k, v] of Object.entries(provider)) {
      if (typeof v === 'string') push(lang, `provider.${k}`, v);
    }

    const ghost = getGhostOAuthResultCopy(lang);
    for (const [kind, copy] of Object.entries(ghost)) {
      if (typeof copy === 'string') {
        push(lang, `ghost.${kind}`, copy);
      } else if (copy && typeof copy === 'object') {
        for (const [k, v] of Object.entries(copy as Record<string, unknown>)) {
          if (typeof v === 'string') push(lang, `ghost.${kind}.${k}`, v);
        }
      }
    }

    const neutral = getOAuthNeutralResultCopy(lang, BRAND);
    for (const [k, v] of Object.entries(neutral)) {
      if (typeof v === 'string') push(lang, `neutral.${k}`, v);
    }

    const action = buildOAuthReturnAction(lang, 'login', BRAND);
    push(lang, 'returnAction.label', action.label);
  }

  return out;
}

const entries = collectEntries();
const sourceByKey = new Map(
  entries.filter((e) => e.locale === glossary.sourceLocale).map((e) => [e.key, e.value]),
);
const isHalfWidthExempt = makeExemptChecker(glossary.punctuationExempt);

describe('OAuth 结果页文案符合术语表', () => {
  it('摊平后覆盖全部支持语言且非空（防止 import 失效后测试静默通过）', () => {
    expect(entries.length).toBeGreaterThan(0);
    const seen = new Set(entries.map((e) => e.locale));
    for (const locale of glossary.locales) {
      expect(seen.has(locale), `OAuth 文案缺 ${locale}`).toBe(true);
    }
  });

  it('不使用术语表的禁用译法', () => {
    const violations: string[] = [];
    const notes: string[] = [];
    for (const term of glossary.terms) {
      const isExempt = makeExemptChecker(term.exempt);
      for (const { locale, key, value } of entries) {
        if (isExempt(key)) continue;
        for (const entry of term.forbidden?.[locale] ?? []) {
          const bad = typeof entry === 'string' ? entry : entry.text;
          const whenEn = typeof entry === 'string' ? null : entry.whenEn;
          if (countOccurrences(stripNonProse(value), bad) === 0) continue;
          if (whenEn) {
            const source = sourceByKey.get(key);
            if (!source || !sourceMentions(stripNonProse(source), whenEn)) continue;
          }
          const source = sourceByKey.get(key);
          const line =
            `${locale} ${key}: 「${bad}」是 ${term.en} 条目下的禁用译法` +
            `\n    译文: ${value.slice(0, 60)}` +
            (source ? `\n    英文源: ${source.slice(0, 60)}` : '');
          if (term.status === 'decided') violations.push(line);
          else notes.push(line);
        }
      }
    }
    if (notes.length > 0) console.warn(`[oauth-glossary] 待裁决术语命中:\n${notes.join('\n')}`);
    expect(violations, `OAuth 文案命中禁用译法:\n${violations.join('\n')}`).toEqual([]);
  });

  it('保留英文的术语大小写形态统一', () => {
    const violations: string[] = [];
    const notes: string[] = [];
    for (const term of glossary.terms) {
      const isExempt = makeExemptChecker(term.exempt);
      for (const { locale, key, value } of entries) {
        if (isExempt(key)) continue;
        const standard = caseStandardFor(term, locale);
        if (!standard) continue;
        const hit = findCaseMismatch(stripNonProse(value), standard);
        if (!hit) continue;
        const line = `${locale} ${key}: 「${hit}」应为「${standard}」`;
        if (term.status === 'decided') violations.push(line);
        else notes.push(line);
      }
    }
    if (notes.length > 0) console.warn(`[oauth-glossary] 待裁决术语大小写:\n${notes.join('\n')}`);
    expect(violations, `OAuth 文案大小写不统一:\n${violations.join('\n')}`).toEqual([]);
  });

  it('标点风格符合各语言规则', () => {
    const violations: string[] = [];
    for (const { locale, key, value } of entries) {
      const prose = normalizeForPunctuation(value);
      if (HALFWIDTH_PUNCT_LOCALES.has(locale) && !isHalfWidthExempt(key)) {
        const mark = findHalfWidthPunct(prose);
        if (mark) violations.push(`${locale} ${key}: 中文后半角「${mark}」— ${value.slice(0, 60)}`);
      }
      if (ELLIPSIS_LOCALES.has(locale) && hasAsciiEllipsis(prose)) {
        violations.push(`${locale} ${key}: 应使用「…」而非三个半角点 — ${value.slice(0, 60)}`);
      }
    }
    expect(violations, `OAuth 文案标点不符:\n${violations.join('\n')}`).toEqual([]);
  });

  it('英文写法符合 DESIGN.md §11.1 / §11.2', () => {
    const { added, stale } = auditEnglishCopy(
      entries.filter((e) => e.locale === glossary.sourceLocale),
      { isExempt: makeEnglishCopyExemptChecker(glossary.englishCopyExempt), known: KNOWN_ENGLISH_COPY_ISSUES },
    );
    expect(added, `OAuth 文案英文写法违规:\n${added.join('\n')}`).toEqual([]);
    expect(stale, 'OAuth 文案已修好的英文写法存量请从清单删除').toEqual([]);
  });
});
