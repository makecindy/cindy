import { describe, expect, it } from "vitest";

import { resolveSystemLocale } from "../locale";

describe("mobile locale resolution", () => {
  it("prioritizes explicit Chinese scripts over conflicting regions", () => {
    expect(resolveSystemLocale("zh-Hans-HK")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-Hant-CN")).toBe("zh-TW");
  });

  it("routes Chinese regions and scripts to the matching UI catalog", () => {
    expect(resolveSystemLocale("zh-CN")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-SG")).toBe("zh-CN");
    expect(resolveSystemLocale("zh-TW")).toBe("zh-TW");
    expect(resolveSystemLocale("zh-HK")).toBe("zh-TW");
    expect(resolveSystemLocale("zh-Hant")).toBe("zh-TW");
  });

  it("keeps a chosen classical edition instead of folding it into modern Chinese", () => {
    expect(resolveSystemLocale("zh-Hant-x-lzh")).toBe("zh-Hant-x-lzh");
    expect(resolveSystemLocale("zh-Hans-x-lzh")).toBe("zh-Hans-x-lzh");
  });

  it.each([
    ["es-MX", "es"], ["es-419", "es"], ["fr-CA", "fr"], ["de-AT", "de"],
    ["pt-PT", "pt-PT"], ["pt-BR", "pt-BR"], ["PT_br", "pt-BR"],
    ["pt-Latn-BR", "pt-BR"], ["pt-AO", "pt-PT"], ["pt", "pt-PT"],
  ])("resolves %s to %s", (tag, expected) => {
    expect(resolveSystemLocale(tag)).toBe(expected);
  });
});
