import { describe, expect, it, vi } from "vitest";

const mockLanguageTag = { current: "en-US" };
const localeChangeListeners: Array<() => void> = [];
const mockManualLocaleOverride = { current: null as string | null };
vi.mock("expo-localization", () => ({
  getLocales: vi.fn(() => [{ languageTag: mockLanguageTag.current }]),
}));
vi.mock("expo-localization/build/ExpoLocalization", () => ({
  addLocaleListener: (listener: () => void) => {
    localeChangeListeners.push(listener);
    return {
      remove: () => {
        const index = localeChangeListeners.indexOf(listener);
        if (index >= 0) localeChangeListeners.splice(index, 1);
      },
    };
  },
}));
vi.mock("@/i18n/appLanguage", () => ({
  getManualLocaleOverride: () => mockManualLocaleOverride.current,
}));

function setMockSystemLanguageTag(languageTag: string) {
  mockLanguageTag.current = languageTag;
  for (const listener of [...localeChangeListeners]) listener();
}

import { getLocales } from "expo-localization";
import {
  authErrorMessages,
  authErrorText,
  getAuthLocale,
  loginMessages,
  loginText,
  resolveLoginLocale,
  type LoginLocale,
} from "@/auth/loginMessages";
import { LOGIN_CONSENT_DIALOG, LOGIN_ERROR_TEXT, LOGIN_TEXT_LINK } from "@/auth/loginSkinLayout";

const LOCALES: LoginLocale[] = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR", "id", "th", "zh-Hant-x-lzh", "zh-Hans-x-lzh"];

describe("loginMessages 5 语 catalog", () => {
  it("catalog 覆盖全部 5 个 locale", () => {
    expect(Object.keys(loginMessages).sort()).toEqual([...LOCALES].sort());
  });

  it("5 语 key 全集一致且值非空", () => {
    const baseKeys = Object.keys(loginMessages["zh-CN"]).sort();
    expect(baseKeys.length).toBeGreaterThan(0);
    for (const locale of LOCALES) {
      const catalog = loginMessages[locale];
      expect(Object.keys(catalog).sort(), `locale=${locale} key 集`).toEqual(
        baseKeys,
      );
      for (const [key, value] of Object.entries(catalog)) {
        expect(value.trim(), `locale=${locale} key=${key} 不得为空`).not.toBe(
          "",
        );
      }
    }
  });

  it("placeholder 逐语一致({email}/{org}/{reason})", () => {
    for (const locale of LOCALES) {
      const catalog = loginMessages[locale];
      expect(catalog.orgDetected, `locale=${locale}`).toContain("{email}");
      expect(catalog.orgDetected, `locale=${locale}`).toContain("{org}");
      expect(catalog.ssoOrgDetected, `locale=${locale}`).toContain("{org}");
      expect(catalog.endpointGateSubtitle, `locale=${locale}`).toContain(
        "{reason}",
      );
    }
  });

  it("首屏扫码提示逐语只含一个 {action},拼上扫码登录后单行放得下", () => {
    const estimate = (text: string) =>
      [...text].reduce((sum, character) => sum + (/\p{M}/u.test(character) ? 0 : (character.codePointAt(0) ?? 0) <= 0xff ? 0.5 : /\p{Script=Thai}/u.test(character) ? 0.6 : 1) * LOGIN_TEXT_LINK.font, 0);
    for (const locale of LOCALES) {
      const catalog = loginMessages[locale];
      expect(catalog.scanPrompt.split("{action}"), `locale=${locale}`).toHaveLength(2);
      const line = catalog.scanPrompt.replace("{action}", catalog.signupScan);
      expect(estimate(line), `locale=${locale} ${line}`).toBeLessThanOrEqual(LOGIN_ERROR_TEXT.width * 0.9);
    }
  });

  it("手机号 placeholder 与固定 +86 前缀语义一致,不再提示输入国码", () => {
    expect(loginMessages["zh-CN"].phonePlaceholder).toBe("输入手机号");
    expect(loginMessages.en.phonePlaceholder).toBe("Phone number");
    expect(loginMessages.ja.phonePlaceholder).toBe("携帯電話番号");
    expect(loginMessages.ko.phonePlaceholder).toBe("휴대전화 번호");
  });

  it("繁中帳號刪除文案明确表达刪除而非登出", () => {
    const catalog = loginMessages["zh-TW"];
    expect(catalog.accountDeletionSettingsAction).toBe("刪除帳號");
    expect(catalog.accountDeletionScreenTitle).toBe("刪除帳號");
    expect(catalog.accountDeletionPendingTitle).toContain("等待刪除");
    expect(catalog.accountDeletionProcessingTitle).toContain("正在刪除");
    expect(catalog.accountDeletionCompletedTitle).toBe("帳號已刪除");
    expect(catalog.accountDeletionConfirm).toBe("確認刪除帳號");
    expect(catalog.accountDeletionPendingCopy).not.toContain("登出");
  });

  it("区域确认正文按标准 26/40 固定两行，5 语每行均无需二次折行", () => {
    const maxEstimatedUnits =
      (LOGIN_CONSENT_DIALOG.body.width * 0.95 * 3) /
      LOGIN_CONSENT_DIALOG.body.font;
    const estimatedUnits = (value: string) =>
      [...value].reduce(
        (sum, character) =>
          sum + (/\p{M}/u.test(character) ? 0 : (character.codePointAt(0) ?? 0) <= 0xff ? 0.5 : /\p{Script=Thai}/u.test(character) ? 0.6 : 1),
        0,
      );
    for (const locale of LOCALES) {
      const messages = loginMessages[locale];
      for (const body of [
        messages.realmConsentBodyCn,
        messages.realmConsentBodyGlobal,
        messages.realmConsentPersonalBodyCn,
        messages.realmConsentPersonalBodyGlobal,
      ]) {
        const lines = body.split("\n");
        expect(lines, `locale=${locale}: ${body}`).toHaveLength(2);
        for (const line of lines) {
          expect(
            estimatedUnits(line),
            `locale=${locale}: ${line}`,
          ).toBeLessThanOrEqual(maxEstimatedUnits / 3);
        }
      }
    }
  });

  it("登录错误码 5 语齐全且非空", () => {
    const codes = Object.keys(authErrorMessages);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) {
      const perLocale = authErrorMessages[code];
      expect(Object.keys(perLocale).sort(), `code=${code}`).toEqual(
        [...LOCALES].sort(),
      );
      for (const locale of LOCALES) {
        expect(
          perLocale[locale].trim(),
          `code=${code} locale=${locale} 不得为空`,
        ).not.toBe("");
      }
    }
  });
});

describe("resolveLoginLocale 系统 locale 解析", () => {
  it("繁体脚本与台港澳地区 → zh-TW", () => {
    for (const tag of [
      "zh-Hant",
      "zh-Hant-TW",
      "zh-Hant-HK",
      "zh-TW",
      "zh-HK",
      "zh-MO",
      "ZH-HANT-TW",
      "ZH-HANT-TW",
    ]) {
      expect(resolveLoginLocale(tag), tag).toBe("zh-TW");
    }
  });

  it("简体脚本与中国大陆/新加坡/裸 zh → zh-CN", () => {
    for (const tag of [
      "zh",
      "zh-CN",
      "zh-Hans",
      "zh-Hans-CN",
      "zh-SG",
      "zh-Hans-HK",
      "zh-Hans-MO",
    ]) {
      expect(resolveLoginLocale(tag), tag).toBe("zh-CN");
    }
  });

  it("ja / ko 前缀直取", () => {
    expect(resolveLoginLocale("ja")).toBe("ja");
    expect(resolveLoginLocale("ja-JP")).toBe("ja");
    expect(resolveLoginLocale("ko")).toBe("ko");
    expect(resolveLoginLocale("ko-KR")).toBe("ko");
  });

  it("其余与缺失 → 兜底 en", () => {
    for (const tag of ["en-US", "it-IT", "uk", "", undefined, null]) {
      expect(resolveLoginLocale(tag), String(tag)).toBe("en");
    }
  });
});

describe("loginText / authErrorText 按系统 locale 取文案", () => {
  it("繁中系统 locale 下取 zh-TW 文案", () => {
    setMockSystemLanguageTag("zh-Hant-TW");
    expect(loginText("title")).toBe(loginMessages["zh-TW"].title);
    expect(authErrorText("INVALID_CODE")).toBe(
      authErrorMessages.INVALID_CODE["zh-TW"],
    );
  });

  it("getAuthLocale 钳制在旧 wire 值域 zh-CN | en(server 5 语支持未验证前不外溢)", () => {
    const expectations: Array<[string, "zh-CN" | "en"]> = [
      ["zh-Hans-CN", "zh-CN"],
      ["zh-Hant-TW", "zh-CN"],
      ["ja-JP", "en"],
      ["ko-KR", "en"],
      ["en-US", "en"],
    ];
    for (const [tag, expected] of expectations) {
      setMockSystemLanguageTag(tag);
      expect(getAuthLocale(), tag).toBe(expected);
    }
  });

  it("未知错误码回退 errorFallback,null 返回 null", () => {
    setMockSystemLanguageTag("ko-KR");
    expect(authErrorText("SOME_UNKNOWN_CODE")).toBe(
      loginMessages.ko.errorFallback,
    );
    expect(authErrorText(null)).toBeNull();
  });
});

describe("loginText 系统 locale 缓存与失效", () => {
  it("重复取词只解析一次系统 locale,locale 变更事件触发重新解析", () => {
    setMockSystemLanguageTag("ko-KR");
    const localesMock = vi.mocked(getLocales);
    localesMock.mockClear();
    expect(loginText("title")).toBe(loginMessages.ko.title);
    const resolvedCalls = localesMock.mock.calls.length;
    expect(resolvedCalls).toBe(1);
    for (let index = 0; index < 50; index += 1) {
      expect(loginText("title")).toBe(loginMessages.ko.title);
    }
    expect(localesMock.mock.calls.length).toBe(resolvedCalls);
    setMockSystemLanguageTag("ja-JP");
    expect(loginText("title")).toBe(loginMessages.ja.title);
    expect(localesMock.mock.calls.length).toBe(resolvedCalls + 1);
  });

  it("手动语言覆盖每次调用都优先于缓存的系统 locale", () => {
    setMockSystemLanguageTag("en-US");
    const localesMock = vi.mocked(getLocales);
    localesMock.mockClear();
    expect(loginText("title")).toBe(loginMessages.en.title);
    mockManualLocaleOverride.current = "ja";
    expect(loginText("title")).toBe(loginMessages.ja.title);
    expect(localesMock.mock.calls.length).toBe(1);
    mockManualLocaleOverride.current = null;
    expect(loginText("title")).toBe(loginMessages.en.title);
    expect(localesMock.mock.calls.length).toBe(1);
  });
});
