import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { authErrorMessages, loginMessages } from "@/auth/loginMessages";
import { newSessionMessages } from "@/session/newSessionMessages";
import { FULL_ACCESS_CONFIRMATION_COPY } from "@/session/fullAccessConfirmationCopy";
import {
  ELLIPSIS_LOCALES,
  HALFWIDTH_PUNCT_LOCALES,
  auditEnglishCopy,
  findCaseMismatch,
  findHalfWidthPunct,
  hasAsciiEllipsis,
  makeEnglishCopyExemptChecker,
  makeExemptChecker,
  occursIn,
  normalizeForPunctuation,
  stripNonProse,
  caseStandardFor,
  sourceMentions,
} from "../../../../scripts/shared/glossary-rules.mjs";

const REPO_ROOT = resolve(__dirname, "../../../..");

interface GlossaryTerm {
  id: string;
  status: "decided" | "proposed";
  en: string;
  translations?: Record<string, string>;
  forbidden?: Record<string, (string | { text: string; whenEn: string })[]>;
  exempt?: string[];
  checkCase?: boolean;
}

const glossary = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "i18n/glossary.json"), "utf8"),
) as {
  locales: string[];
  sourceLocale: string;
  punctuationExempt?: string[];
  englishCopyExempt?: Record<string, string[]>;
  terms: GlossaryTerm[];
};

const KNOWN_ENGLISH_COPY_ISSUES: readonly string[] = [
  "mobile/authErrorMessages:CAPTCHA_INVALID\ten-please\tplease×1\t2239888f2752",
  "mobile/authErrorMessages:CAPTCHA_REQUIRED\ten-please\tplease×1\te13f3f7e2c9d",
  "mobile/authErrorMessages:CAPTCHA_UNAVAILABLE\ten-please\tplease×1\t4001474bda5c",
  "mobile/authErrorMessages:INVALID_AUTH_CODE\ten-please\tplease×1\t07176ea9e991",
  "mobile/authErrorMessages:INVALID_BIND_TICKET\ten-please\tplease×1\t096990e5a167",
  "mobile/authErrorMessages:INVALID_LOGIN_TICKET\ten-please\tplease×1\tafefe4a80055",
  "mobile/authErrorMessages:INVALID_PARAMS\ten-please\tplease×1\t933aea06f050",
  "mobile/authErrorMessages:RATE_LIMITED\ten-please\tplease×1\td1de3635fd27",
  "mobile/authErrorMessages:REQUEST_TIMEOUT\ten-please\tplease×1\t0cd6b7ea0693",
  "mobile/authErrorMessages:STATE_MISMATCH\ten-please\tplease×1\t0912b0fa87d3",
  "mobile/loginMessages:errorFallback\ten-please\tplease×1\t451642148e0a",
  "mobile/loginMessages:invalidEmail\ten-please\tplease×1\tb00f7e3ae5e8",
  "mobile/loginMessages:invalidPhone\ten-please\tplease×1\td5d64643417d",
  "mobile/loginMessages:orgDetected\ten-straight-quote\t\"×2\t41e7b1ffaa6b",
  "mobile/loginMessages:ssoOrgDetected\ten-straight-quote\t\"×2\t8ada013c7603",
];

function collectEntries(): { locale: string; key: string; value: string }[] {
  const out: { locale: string; key: string; value: string }[] = [];

  for (const [locale, table] of Object.entries(loginMessages)) {
    for (const [key, value] of Object.entries(table)) {
      out.push({ locale, key: `mobile/loginMessages:${key}`, value });
    }
  }

  for (const [code, table] of Object.entries(authErrorMessages)) {
    for (const [locale, value] of Object.entries(table)) {
      out.push({ locale, key: `mobile/authErrorMessages:${code}`, value });
    }
  }

  for (const [locale, table] of Object.entries(newSessionMessages)) {
    for (const [key, value] of Object.entries(table)) {
      out.push({ locale, key: `mobile/newSessionMessages:${key}`, value });
    }
  }

  for (const [locale, table] of Object.entries(FULL_ACCESS_CONFIRMATION_COPY)) {
    for (const [key, value] of Object.entries(table)) {
      out.push({
        locale,
        key: `mobile/fullAccessConfirmation:${key}`,
        value,
      });
    }
  }

  const credentials = JSON.parse(readFileSync(resolve(REPO_ROOT,
    "packages/remote-credentials-native/Sources/CindyRemoteCredentials/Resources/credentials.json"), "utf8")) as Record<string, Record<string, string>>;
  for (const [locale, table] of Object.entries(credentials)) {
    for (const [key, value] of Object.entries(table)) {
      out.push({ locale, key: `mobile/remoteCredentials:${key}`, value });
    }
  }

  const shareStrings = JSON.parse(readFileSync(resolve(REPO_ROOT,
    "apps/mobile/plugins/incoming-share-strings.json"), "utf8")) as Record<string, Record<string, string>>;
  const iosLocale = (locale: string) => ({ "zh-Hans": "zh-CN", "zh-Hant": "zh-TW" })[locale] ?? locale;
  const macPermissions = JSON.parse(readFileSync(resolve(REPO_ROOT,
    "apps/desktop/resources/mac-permission-locales.json"), "utf8")) as Record<string, Record<string, string>>;
  for (const [locale, table] of Object.entries(macPermissions)) {
    for (const [key, value] of Object.entries(table)) {
      out.push({ locale: iosLocale(locale), key: `desktop/systemPermissions:${key}`, value });
    }
  }
  for (const [locale, table] of Object.entries(shareStrings)) {
    for (const [key, value] of Object.entries(table)) {
      out.push({ locale: iosLocale(locale), key: `mobile/incomingShare:${key}`, value });
    }
  }
  for (const locale of Object.keys(shareStrings)) {
    const { ios } = JSON.parse(readFileSync(resolve(REPO_ROOT,
      `apps/mobile/locales/${locale}.json`), "utf8")) as { ios: Record<string, string> };
    for (const [key, value] of Object.entries(ios)) {
      out.push({ locale: iosLocale(locale), key: `mobile/systemPermissions:${key}`, value });
    }
  }

  return out;
}

const entries = collectEntries();

const isHalfWidthExempt = makeExemptChecker(glossary.punctuationExempt);

const sourceByKey = new Map(
  entries
    .filter((e) => e.locale === glossary.sourceLocale)
    .map((e) => [e.key, e.value]),
);

describe("影子 catalog 术语一致性", () => {
  it("catalog 非空且覆盖全部支持语言（防止 import 失效后测试静默通过）", () => {
    expect(entries.length).toBeGreaterThan(0);
    const seen = new Set(entries.map((e) => e.locale));
    for (const locale of glossary.locales) {
      expect(seen.has(locale), `影子 catalog 缺 ${locale}`).toBe(true);
    }
  });

  it("不使用术语表的禁用译法", () => {
    const violations: string[] = [];
    const notes: string[] = [];
    for (const term of glossary.terms) {
      const isExempt = makeExemptChecker(term.exempt);
      for (const { locale, key, value } of entries) {
        if (isExempt(key)) continue;
        for (const entry of term.forbidden?.[locale] ?? []) {
          const bad = typeof entry === "string" ? entry : entry.text;
          const whenEn = typeof entry === "string" ? null : entry.whenEn;
          if (!occursIn(stripNonProse(value), bad)) continue;
          if (whenEn) {
            const source = sourceByKey.get(key);
            if (!source || !sourceMentions(stripNonProse(source), whenEn))
              continue;
          }
          const source = sourceByKey.get(key);
          const line =
            `${locale} ${key}: 「${bad}」是 ${term.en} 条目下的禁用译法` +
            `\n    译文: ${value.slice(0, 60)}` +
            (source ? `\n    英文源: ${source.slice(0, 60)}` : "");
          if (term.status === "decided") violations.push(line);
          else notes.push(line);
        }
      }
    }
    if (notes.length > 0) {
      console.warn(`[shadow-glossary] 待裁决术语命中:\n${notes.join("\n")}`);
    }
    expect(
      violations,
      `影子 catalog 命中禁用译法:\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("保留英文的术语大小写形态统一", () => {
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
        if (term.status === "decided") violations.push(line);
        else notes.push(line);
      }
    }
    if (notes.length > 0) {
      console.warn(`[shadow-glossary] 待裁决术语大小写:\n${notes.join("\n")}`);
    }
    expect(
      violations,
      `影子 catalog 大小写不统一:\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("标点风格符合各语言规则", () => {
    const violations: string[] = [];
    for (const { locale, key, value } of entries) {
      const prose = normalizeForPunctuation(value);
      if (HALFWIDTH_PUNCT_LOCALES.has(locale) && !isHalfWidthExempt(key)) {
        const mark = findHalfWidthPunct(prose);
        if (mark)
          violations.push(
            `${locale} ${key}: 中文后半角「${mark}」— ${value.slice(0, 40)}`,
          );
      }
      if (ELLIPSIS_LOCALES.has(locale) && hasAsciiEllipsis(prose)) {
        violations.push(
          `${locale} ${key}: 省略号应为「…」— ${value.slice(0, 40)}`,
        );
      }
    }
    expect(
      violations,
      `影子 catalog 标点不规范:\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("英文写法符合 DESIGN.md §11.1 / §11.2", () => {
    const { added, stale } = auditEnglishCopy(
      entries.filter((e) => e.locale === glossary.sourceLocale),
      {
        isExempt: makeEnglishCopyExemptChecker(glossary.englishCopyExempt),
        known: KNOWN_ENGLISH_COPY_ISSUES,
      },
    );
    expect(added, `影子 catalog 英文写法违规:\n${added.join("\n")}`).toEqual([]);
    expect(stale, "已修好的英文写法存量请从清单删除").toEqual([]);
  });
});
