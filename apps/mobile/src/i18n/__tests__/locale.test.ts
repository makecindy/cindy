import { describe, expect, it } from "vitest";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES, resolveSystemLocale } from "../locale";
import { ensureLocaleResources, i18n, requiredLocalesFor } from "../index";
import { chatRoomRow, resolveChatRowPreview } from "@/chat/chatServerClient";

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

describe("mobile i18n lazy resource loading", () => {
  it("computes minimal startup fallback chains per locale", () => {
    expect(requiredLocalesFor("en")).toEqual(["en"]);
    expect(requiredLocalesFor("zh-CN")).toEqual(["zh-CN", "en"]);
    expect(requiredLocalesFor("it")).toEqual(["it", "en"]);
    expect(requiredLocalesFor("zh-Hant-x-lzh")).toEqual(["zh-Hant-x-lzh", "zh-TW", "en"]);
    expect(requiredLocalesFor("zh-Hans-x-lzh")).toEqual(["zh-Hans-x-lzh", "zh-CN", "en"]);
  });

  it("loads only the initial locale and its fallback chain at startup, then loads switched locales on demand", async () => {
    expect(i18n.language).toBe(DEFAULT_LOCALE);
    expect(i18n.hasResourceBundle("en", "common")).toBe(true);
    for (const locale of SUPPORTED_LOCALES) {
      if (locale === "en") continue;
      expect(i18n.hasResourceBundle(locale, "common"), locale).toBe(false);
    }

    const room = {
      id: "room-ext",
      kind: "group",
      name: "External group",
      archived: false,
      external: true,
      created_at: "2026-10-10T00:00:00Z",
      updated_at: "2026-10-10T00:00:00Z",
      revision: 1,
      response_mode: "mentioned" as const,
      speaking_mode: "auto" as const,
    };
    const row = chatRoomRow(
      room,
      {
        room,
        cursor: "1",
        members: [
          {
            id: "member-other",
            kind: "human",
            name: "Other member",
            state: "joined",
            ownerActorId: "member-other",
            ownerName: "Other member",
            avatar: null,
            role: "member",
          },
        ],
        messages: [
          {
            id: "msg-1",
            seq: "1",
            authorId: "member-other",
            author: { kind: "human", name: "Other member" },
            createdAt: "2026-10-10T00:01:00Z",
            deleted: false,
            threadRootId: null,
            origin: "human",
            content: [{ type: "text", text: "Hello from group" }],
          },
        ],
      },
      "member-self",
    );
    expect(row.item.display.badges?.[0]?.tone).toBe("external");
    expect(resolveChatRowPreview(row, i18n.language)).toBe("Other member: Hello from group");
    const cachedRow = JSON.parse(JSON.stringify(row)) as typeof row;
    for (const locale of SUPPORTED_LOCALES) {
      if (locale === "en") continue;
      expect(i18n.hasResourceBundle(locale, "common"), locale).toBe(false);
    }

    const original = i18n.language;
    try {
      await i18n.changeLanguage("ja");
      expect(i18n.hasResourceBundle("ja", "common")).toBe(true);
      expect(i18n.hasResourceBundle("ko", "common")).toBe(false);
      expect(i18n.t("session.tail.replyFailed")).not.toBe("session.tail.replyFailed");

      await i18n.changeLanguage("zh-Hant-x-lzh");
      expect(i18n.hasResourceBundle("zh-Hant-x-lzh", "common")).toBe(true);
      expect(i18n.hasResourceBundle("zh-TW", "common")).toBe(true);
      expect(i18n.hasResourceBundle("zh-Hans-x-lzh", "common")).toBe(false);
      expect(i18n.hasResourceBundle("zh-CN", "common")).toBe(false);
      expect(resolveChatRowPreview(cachedRow, i18n.language)).toBe("Other member：Hello from group");
      expect(i18n.t("session.tail.replyFailed")).not.toBe("session.tail.replyFailed");

      ensureLocaleResources("zh-Hans-x-lzh");
      expect(i18n.hasResourceBundle("zh-Hans-x-lzh", "common")).toBe(true);
      expect(i18n.hasResourceBundle("zh-CN", "common")).toBe(true);
      expect(resolveChatRowPreview(cachedRow, "zh-CN")).toBe("Other member：Hello from group");
      expect(i18n.getFixedT("fr")("session.tail.replyFailed")).not.toBe("session.tail.replyFailed");
      expect(i18n.hasResourceBundle("fr", "common")).toBe(true);
      expect(i18n.hasResourceBundle("de", "common")).toBe(false);
      expect(i18n.t("session.tail.replyFailed", { lng: "de" })).not.toBe("session.tail.replyFailed");
      expect(i18n.hasResourceBundle("de", "common")).toBe(true);
      expect(i18n.hasResourceBundle("es", "common")).toBe(false);
      expect(i18n.hasResourceBundle("pt-PT", "common")).toBe(false);
      expect(i18n.hasResourceBundle("pt-BR", "common")).toBe(false);
      expect(i18n.hasResourceBundle("id", "common")).toBe(false);
      expect(i18n.hasResourceBundle("it", "common")).toBe(false);
      await i18n.changeLanguage("it");
      expect(i18n.hasResourceBundle("it", "common")).toBe(true);
      expect(i18n.t("session.tail.replyFailed")).toBe("Impossibile completare la risposta");
    } finally {
      await i18n.changeLanguage(original);
    }
  });
});
