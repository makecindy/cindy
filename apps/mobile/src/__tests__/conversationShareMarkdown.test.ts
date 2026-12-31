import { describe, expect, it, vi } from "vitest";
import { expandGhostCommand } from "@cindy/maker-shared/ghost-command";
import { formatQuoteForSend } from "@cindy/maker-shared/chat-quotes";

vi.mock("@/i18n", () => ({
  i18n: { t: (key: string) => key },
}));

import { collectConversationShareMessages } from "@/session/conversationShareMessages";
import {
  buildConversationShareMarkdownFilename,
  closeUnclosedCodeFences,
  formatConversationShareMarkdown,
} from "@/session/conversationShareMarkdown";
import type { ConversationShareMessage } from "@/session/conversationShareWebViewHtml";
import type { NormalizedRemoteMessage } from "@/session/messageNormalize";
import type {
  MobileMessageItem,
  MobileMessageRenderItem,
  MobileWorkGroupItem,
} from "@/session/messageRenderModel";

function messageItem(
  clientId: string,
  kind: "assistant" | "user",
  options: Partial<NormalizedRemoteMessage> = {},
): MobileMessageItem {
  const message = {
    align: kind === "user" ? "user" : "agent",
    body: clientId,
    key: clientId,
    kind,
    source: { clientId, id: clientId },
    ...options,
  } as NormalizedRemoteMessage;
  return { key: `message-${clientId}`, message, type: "message" };
}

function workGroup(
  key: string,
  children: MobileWorkGroupItem["children"],
): MobileWorkGroupItem {
  return { children, key, type: "work_group" };
}

describe("buildConversationShareMarkdownFilename", () => {
  it("sanitizes forbidden filename characters and strips duplicate .md suffix", () => {
    expect(
      buildConversationShareMarkdownFilename(
        '设计方案: A/B\\测试*?"<>|\n记录.md',
        "未命名任务",
      ),
    ).toBe("设计方案 A B 测试 记录.md");
  });

  it("falls back to unnamed title when title is empty or only disallowed characters", () => {
    expect(buildConversationShareMarkdownFilename("", "未命名任务")).toBe("未命名任务.md");
    expect(buildConversationShareMarkdownFilename("   ", "Untitled session")).toBe(
      "Untitled session.md",
    );
    expect(buildConversationShareMarkdownFilename(null, "未命名任务")).toBe("未命名任务.md");
    expect(buildConversationShareMarkdownFilename("///...***", "未命名任务")).toBe(
      "未命名任务.md",
    );
    expect(buildConversationShareMarkdownFilename("...", "...")).toBe("conversation.md");
  });

  it("caps long ASCII, CJK, and emoji titles without splitting surrogate pairs", () => {
    const ascii = buildConversationShareMarkdownFilename("a".repeat(200), "fallback");
    expect(ascii).toBe(`${"a".repeat(60)}.md`);

    const emojis = buildConversationShareMarkdownFilename("🔥".repeat(80), "fallback");
    expect(emojis.endsWith(".md")).toBe(true);
    expect(new TextEncoder().encode(emojis).byteLength).toBeLessThanOrEqual(183);
    expect(() => encodeURIComponent(emojis)).not.toThrow();
    expect(Array.from(emojis.slice(0, -3)).every((ch) => ch === "🔥")).toBe(true);
  });
});

describe("closeUnclosedCodeFences", () => {
  it("closes unclosed backtick and tilde fences with matching length", () => {
    expect(closeUnclosedCodeFences("```ts\nconst x = 1;")).toBe(
      "```ts\nconst x = 1;\n```",
    );
    expect(closeUnclosedCodeFences("````md\n```ts\nx\n```")).toBe(
      "````md\n```ts\nx\n```\n````",
    );
    expect(closeUnclosedCodeFences("~~~~\nhello")).toBe("~~~~\nhello\n~~~~");
  });

  it("leaves balanced fences and inline code untouched", () => {
    const balanced = "```ts\nconst a = 1;\n```\ntrailing";
    expect(closeUnclosedCodeFences(balanced)).toBe(balanced);
    const inline = "```inline``` text";
    expect(closeUnclosedCodeFences(inline)).toBe(inline);
  });
});

describe("formatConversationShareMarkdown", () => {
  it("preserves order, speaker labels, full long messages, full quotes, and safe attachment names", () => {
    const longLines = Array.from({ length: 24 }, (_, idx) => `Line ${idx + 1} content`).join("\n");
    const quotedBody = [
      formatQuoteForSend({
        sourcePath: "/private/project/secret.ts",
        startLine: 10,
        endLine: 12,
        text: "first quoted line\nsecond quoted line",
      }),
      "",
      longLines,
    ].join("\n");

    const pastedSegment = "pasted full paragraph\nwith second line\nand third line";
    const pastedBody = `Intro ${pastedSegment} Outro`;
    const pastedStart = "Intro ".length;

    const items: MobileMessageRenderItem[] = [
      messageItem("m-1", "user", {
        body: quotedBody,
        quotesEncoded: true,
        attachments: [
          {
            kind: "image",
            name: "photo.png",
            previewable: true,
            uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
          },
          {
            kind: "file",
            name: "/Users/alice/private/spec.pdf",
            path: "/Users/alice/private/spec.pdf",
            previewable: false,
          },
          {
            kind: "image",
            name: "remote.png",
            previewable: true,
            uri: "https://files.example.com/remote.png?X-Amz-Signature=placeholder-sig",
          },
        ],
      }),
      messageItem("m-2", "assistant", {
        body: [
          "Here is the snippet:",
          "```ts",
          "export const answer = 42;",
        ].join("\n"),
      }),
      messageItem("m-3", "user", {
        body: pastedBody,
        pastedTextRanges: [
          {
            start: pastedStart,
            end: pastedStart + pastedSegment.length,
            display: "[Pasted text #1 +3 lines]",
          },
        ],
        sharedAuthorName: "Lin",
      }),
    ];

    const collected = collectConversationShareMessages(
      items,
      () => false,
      undefined,
      false,
      {
        preserveFullContent: true,
        resolveAuthorName: (msg) => {
          if (msg.kind === "assistant") return "Cindy";
          return msg.sharedAuthorName || "你";
        },
      },
    );

    const markdown = formatConversationShareMarkdown(collected, {
      title: "重构计划",
      fallbackTitle: "未命名任务",
      userLabel: "你",
      assistantLabel: "Cindy",
      formatAttachments: (names) => `附件：${names.join("、")}`,
    });

    expect(markdown).toContain("# 重构计划");
    const firstIdx = markdown.indexOf("## 你");
    const secondIdx = markdown.indexOf("## Cindy");
    const thirdIdx = markdown.indexOf("## Lin");
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(thirdIdx).toBeGreaterThan(secondIdx);

    expect(markdown).toContain("> first quoted line\n> second quoted line");
    expect(markdown).toContain("Line 24 content");
    expect(markdown).toContain(pastedSegment);
    expect(markdown).not.toContain("[Pasted text #1 +3 lines]");
    expect(markdown).not.toContain("/private/project/secret.ts");
    expect(markdown).not.toContain("cindy-composer-quote");

    expect(markdown).toContain("附件：photo.png、remote.png、spec.pdf");
    expect(markdown).not.toContain("data:image/png");
    expect(markdown).not.toContain("/Users/alice/private");
    expect(markdown).not.toContain("X-Amz-Signature");
    expect(markdown).not.toContain("placeholder-sig");

    expect(markdown).toContain("```ts\nexport const answer = 42;\n```\n\n## Lin");
  });

  it("strips hidden plugin directives, synthetic triggers, system cards, and collapsed groups", () => {
    const pluginBody = expandGhostCommand("$art draw a cat", [
      { manifest: { id: "art", name: "Art", command: "art" }, enabled: true },
    ]);
    expect(pluginBody).toContain("ghost_call");

    const items: MobileMessageRenderItem[] = [
      messageItem("plugin", "user", { body: pluginBody }),
      messageItem("synthetic", "user", {
        body: "hidden synthetic trigger",
        isSyntheticTrigger: true,
      }),
      messageItem("system-card", "assistant", {
        body: "hidden system card",
        systemCardType: "agent-switch",
      }),
      workGroup("collapsed-work", [
        messageItem("hidden-in-group", "assistant", {
          body: "internal tool commentary",
        }),
      ]),
    ];

    const collected = collectConversationShareMessages(
      items,
      () => false,
      undefined,
      false,
      { preserveFullContent: true },
    );

    const markdown = formatConversationShareMarkdown(collected, {
      title: "",
      fallbackTitle: "未命名任务",
      userLabel: "你",
      assistantLabel: "Cindy",
    });

    expect(markdown).toContain("$art draw a cat");
    expect(markdown).not.toContain("ghost_call");
    expect(markdown).not.toContain("hidden synthetic trigger");
    expect(markdown).not.toContain("hidden system card");
    expect(markdown).not.toContain("internal tool commentary");
  });

  it("converts rich answer blocks to readable text and sanitizes unsafe inline media links", () => {
    const richBody = [
      "Summary before",
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "s1",
        kind: "stat",
        parent: "root",
        props: { label: "Latency", value: "12ms" },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "t1",
        kind: "text",
        parent: "root",
        props: { text: "All services healthy" },
      }),
      "```",
      "![chart](data:image/png;base64,AAAA)",
      "![local](/Users/me/secret.png)",
      "![signed](https://cdn.example.com/a.png?token=placeholder-value)",
      "![public](https://example.com/public.png)",
      "```md",
      "![in-code](data:image/png;base64,KEEP_IN_CODE)",
      "```",
    ].join("\n");

    const messages: ConversationShareMessage[] = [
      {
        clientId: "rich-1",
        kind: "assistant",
        body: richBody,
      },
    ];

    const markdown = formatConversationShareMarkdown(messages, {
      title: "Metrics",
      userLabel: "You",
      assistantLabel: "Cindy",
    });

    expect(markdown).toContain("Summary before");
    expect(markdown).toContain("Latency: 12ms");
    expect(markdown).toContain("All services healthy");
    expect(markdown).not.toContain("cindy-ui");
    expect(markdown).not.toContain('"kind":"stat"');

    expect(markdown).toContain("[chart]");
    expect(markdown).toContain("[local]");
    expect(markdown).toContain("[signed]");
    expect(markdown).toContain("![public](https://example.com/public.png)");
    expect(markdown).not.toContain("data:image/png;base64,AAAA");
    expect(markdown).not.toContain("/Users/me/secret.png");
    expect(markdown).not.toContain("placeholder-value");
    expect(markdown).toContain("![in-code](data:image/png;base64,KEEP_IN_CODE)");
  });
});
