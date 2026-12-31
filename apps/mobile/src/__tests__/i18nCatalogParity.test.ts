import { describe, expect, it, vi } from "vitest";
import { createInstance } from "i18next";

import esCommon from "@/i18n/locales/es";
import frCommon from "@/i18n/locales/fr";
import deCommon from "@/i18n/locales/de";
import ptPTCommon from "@/i18n/locales/pt-PT";
import ptBRCommon from "@/i18n/locales/pt-BR";
import idCommon from "@/i18n/locales/id";
import enCommon from "@/i18n/locales/en";
import zhCNCommon from "@/i18n/locales/zh-CN";
import jaCommon from "@/i18n/locales/ja";
import koCommon from "@/i18n/locales/ko";
import zhTWCommon from "@/i18n/locales/zh-TW";
import lzhHantCommon from "@/i18n/locales/zh-Hant-x-lzh";
import lzhHansCommon from "@/i18n/locales/zh-Hans-x-lzh";
import { SUPPORTED_LOCALES } from "@/i18n/locale";
import {
  KNOWN_BOT_GROUP_ALL_BOTS_LABELS,
  KNOWN_BOT_GROUP_ALL_LABELS,
} from "@/session/botGroupMentions";

const CATALOGS: Record<string, unknown> = {
  en: enCommon,
  es: esCommon,
  fr: frCommon,
  de: deCommon,
  "pt-PT": ptPTCommon,
  "pt-BR": ptBRCommon,
  "id": idCommon,
  "zh-CN": zhCNCommon,
  ja: jaCommon,
  ko: koCommon,
  "zh-TW": zhTWCommon,
  "zh-Hant-x-lzh": lzhHantCommon,
  "zh-Hans-x-lzh": lzhHansCommon,
};

function flatten(
  node: unknown,
  prefix: string,
  out: Map<string, string>,
): void {
  expect(node, `${prefix || "<root>"} 必须是对象或字符串`).toBeTruthy();
  if (typeof node === "string") {
    out.set(prefix, node);
    return;
  }
  expect(typeof node, `${prefix || "<root>"} 类型异常`).toBe("object");
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    flatten(value, prefix ? `${prefix}.${key}` : key, out);
  }
}

function flatCatalog(locale: string): Map<string, string> {
  const out = new Map<string, string>();
  flatten(CATALOGS[locale], "", out);
  return out;
}

function placeholdersOf(value: string): string[] {
  return [...value.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]).sort();
}

describe("mobile i18n catalog parity", () => {
  it("checks every supported locale", () => {
    expect(Object.keys(CATALOGS).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });

  const locales = Object.keys(CATALOGS);
  const flat = new Map(locales.map((locale) => [locale, flatCatalog(locale)]));
  const enKeys = [...flat.get("en")!.keys()].sort();

  it.each(locales)(
    "%s resolves browser action labels at their UI paths",
    async (locale) => {
      const instance = createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: false,
        resources: { [locale]: { translation: CATALOGS[locale] as object } },
      });
      for (const action of [
        "browserBack",
        "browserForward",
        "browserMore",
        "browserShowSource",
        "browserShowPage",
        "browserAddToTask",
        "browserFileInfo",
      ]) {
        const key = `files.preview.${action}`;
        expect(instance.exists(key), `${locale}:${key}`).toBe(true);
        expect(instance.t(key)).not.toBe(key);
      }
    },
  );

  const phoneRuntimeCategories = ["one", "other"];
  const pluralSuffix = /_(zero|one|two|few|many|other)$/;
  const families = new Set(enKeys.filter((key) => key.endsWith("_one") && flat.get("en")!.has(key.replace(/_one$/, "_other"))).map((key) => key.replace(/_one$/, "")));
  const canonicalKey = (key: string) => families.has(key.replace(pluralSuffix, "")) ? key.replace(pluralSuffix, "") : key;
  it.each(locales)("%s 与 en 的 key 全集一致，复数类别覆盖本语言与手机运行时", (locale) => {
    const keys = flat.get(locale)!;
    expect([...new Set([...keys.keys()].map(canonicalKey))].sort()).toEqual([...new Set(enKeys.map(canonicalKey))].sort());
    const categories = new Set([...new Intl.PluralRules(locale).resolvedOptions().pluralCategories, ...phoneRuntimeCategories]);
    for (const family of families) {
      for (const category of categories) {
        expect(keys.has(`${family}_${category}`), `${locale}:${family}_${category}`).toBe(true);
      }
    }
  });

  it.each(locales)("%s 所有叶子非空且不是待翻译占位", (locale) => {
    for (const [key, value] of flat.get(locale)!) {
      expect(value.trim(), `${locale}:${key} 不能为空`).not.toBe("");
      expect(value, `${locale}:${key} 不能残留 TODO 占位`).not.toMatch(
        /TODO|待翻译|待校对/,
      );
    }
  });

  it.each(locales)("%s 的 {{占位符}} 集合与 en 逐 key 一致", (locale) => {
    const en = flat.get("en")!;
    for (const [key, value] of flat.get(locale)!) {
      expect(placeholdersOf(value), `${locale}:${key} 占位符不一致`).toEqual(
        placeholdersOf(en.get(key) ?? en.get(`${canonicalKey(key)}_other`)!),
      );
    }
  });

  it.each(locales)(
    "%s resolves peerUpdate.windowHours for count=1 and count=2 without English fallback under Hermes plural rules",
    async (locale) => {
      vi.stubGlobal("Intl", { ...Intl, PluralRules: undefined });
      try {
        const instance = createInstance();
        await instance.init({
          lng: locale,
          fallbackLng: "en",
          resources: {
            en: { translation: CATALOGS.en as object },
            [locale]: { translation: CATALOGS[locale] as object },
          },
        });
        const one = instance.t("devices.management.peerUpdate.windowHours", { count: 1 });
        const two = instance.t("devices.management.peerUpdate.windowHours", { count: 2 });
        const expectedOne = flat.get(locale)!.get("devices.management.peerUpdate.windowHours_one")!.replace("{{count}}", "1");
        const expectedTwo = flat.get(locale)!.get("devices.management.peerUpdate.windowHours_other")!.replace("{{count}}", "2");
        expect(one).toBe(expectedOne);
        expect(two).toBe(expectedTwo);
        if (locale !== "en") {
          expect(one).not.toBe("1 hour");
          expect(two).not.toBe("2 hours");
        }
        if (locale === "zh-CN") {
          expect(one).toBe("1 小时");
          expect(two).toBe("2 小时");
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["zh-CN", "若电脑已锁屏", "锁屏控制", /当前已锁屏|未开启|需重新授权/],
    ["en", "If the computer is locked", "Lock screen control", /computer is locked and|not enabled|needs to be re-authorized/i],
  ] as const)("%s gives conditional advice when Windows lock state is unknown", (locale, condition, setting, diagnosis) => {
    const message = flat.get(locale)!.get("remoteDesktop.lockScreenServiceRequired")!;
    expect(message).toContain(condition);
    expect(message).toContain(setting);
    expect(message).not.toMatch(diagnosis);
  });

  it("keeps static broadcast mention label tables in sync with every locale catalog", () => {
    const allLabels = new Set<string>(KNOWN_BOT_GROUP_ALL_LABELS);
    const allBotsLabels = new Set<string>(KNOWN_BOT_GROUP_ALL_BOTS_LABELS);
    for (const locale of locales) {
      const catalog = flat.get(locale)!;
      expect(allLabels.has(catalog.get("groupChat.mention.all")!), locale).toBe(true);
      expect(allBotsLabels.has(catalog.get("groupChat.mention.allBots")!), locale).toBe(true);
    }
  });

  it.each([
    ["en", "Silent run"],
    ["es", "Ejecución silenciosa"],
    ["fr", "Exécution silencieuse"],
    ["de", "Stille Ausführung"],
    ["pt-PT", "Execução silenciosa"],
    ["pt-BR", "Execução silenciosa"],
    ["id", "Jalankan senyap"],
    ["zh-CN", "静默运行"],
    ["ja", "サイレント実行"],
    ["ko", "조용히 실행"],
    ["zh-TW", "靜默執行"],
    ["zh-Hant-x-lzh", "默行"],
    ["zh-Hans-x-lzh", "默行"],
  ])("%s names silent runs without promising change detection", (locale, label) => {
    const catalog = flat.get(locale)!;
    expect(catalog.get("automations.form.silentWhenIdle")).toBe(label);
    expect(catalog.get("automations.form.optionsHint")).toMatch(/AI|IA|KI/);
  });

  it.each([
    ["zh-CN", "持续复用会在同一个任务中累计上下文。静默运行时，默认不提醒或转发成功结果。AI 可请求通知。"],
    ["en", "Reusing a session keeps history across runs. Silent runs don’t notify or forward successful results by default. AI can request a notification."],
  ])("%s scopes the silent default to successful results", (locale, hint) => {
    expect(flat.get(locale)!.get("automations.form.optionsHint")).toBe(hint);
  });
});
