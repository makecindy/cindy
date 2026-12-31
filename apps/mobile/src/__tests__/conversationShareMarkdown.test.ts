import { describe, expect, it, vi } from "vitest";
import { marked, type Token, type Tokens } from "marked";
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

  it("preserves rich table, steps, repeat, badge, annotate, and user-edited richValues", () => {
    const richBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "env",
        kind: "select",
        parent: "root",
        props: {
          label: "Environment",
          bind: "env",
          default: "dev",
          options: [
            { value: "dev", label: "Development" },
            { value: "prod", label: "Production" },
          ],
        },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "tbl",
        kind: "table",
        parent: "root",
        props: {
          label: "Results",
          columns: [
            { key: "metric", label: "Metric" },
            { key: "value", label: "Value" },
          ],
          rows: {
            op: "filter",
            args: [
              [
                { env: "dev", metric: "Latency", value: "99ms" },
                { env: "prod", metric: "Latency", value: "12ms" },
              ],
              "env",
              { ref: "env" },
            ],
          },
        },
      }),
      JSON.stringify({
        seq: 4,
        op: "create",
        id: "stp",
        kind: "steps",
        parent: "root",
        props: {
          label: "Rollout",
          items: [
            { label: "Build", status: "done", detail: "2m" },
            { label: "Verify", status: "current", detail: "Canary" },
            { label: "Release", status: "pending" },
          ],
        },
      }),
      JSON.stringify({
        seq: 5,
        op: "create",
        id: "rep",
        kind: "repeat",
        parent: "root",
        props: {
          label: "Regions",
          items: ["us-east", "ap-tokyo"],
          as: "region",
        },
      }),
      JSON.stringify({
        seq: 6,
        op: "create",
        id: "rep-item",
        kind: "text",
        parent: "rep",
        props: { value: { ref: "region" } },
      }),
      JSON.stringify({
        seq: 7,
        op: "create",
        id: "bdg",
        kind: "badge",
        parent: "root",
        props: { label: "Status", value: { ref: "env" } },
      }),
      JSON.stringify({
        seq: 8,
        op: "create",
        id: "ann",
        kind: "annotate",
        parent: "root",
        props: { label: "Wireframe", bind: "marks" },
      }),
      JSON.stringify({
        seq: 9,
        op: "create",
        id: "chk",
        kind: "check",
        parent: "root",
        props: { label: "Approved", bind: "approved", default: false },
      }),
      JSON.stringify({
        seq: 10,
        op: "create",
        id: "btn",
        kind: "button",
        parent: "root",
        props: { label: "Docs", open: "https://example.com/docs" },
      }),
      JSON.stringify({
        seq: 11,
        op: "create",
        id: "img",
        kind: "image",
        parent: "root",
        props: { src: "cindy-media://blobs/rich-preview.png", alt: "RichPreview" },
      }),
      JSON.stringify({
        seq: 12,
        op: "create",
        id: "hid",
        kind: "text",
        parent: "root",
        props: { text: "ShouldStayHidden", hidden: true },
      }),
      "```",
    ].join("\n");

    const messages: ConversationShareMessage[] = [
      {
        clientId: "rich-full",
        kind: "assistant",
        body: richBody,
        richValues: {
          0: {
            env: "prod",
            approved: true,
            marks: [
              { id: "A1", type: "point", x: 0.2, y: 0.4, note: "Align header" },
            ],
          },
        },
      },
    ];

    const markdown = formatConversationShareMarkdown(messages, {
      title: "Release",
      userLabel: "You",
      assistantLabel: "Cindy",
    });

    expect(markdown).toContain("Environment: Production");
    expect(markdown).toContain("| Metric | Value |");
    expect(markdown).toContain("| Latency | 12ms |");
    expect(markdown).not.toContain("99ms");
    expect(markdown).toContain("Rollout");
    expect(markdown).toContain("✓ Build · 2m");
    expect(markdown).toContain("● Verify · Canary");
    expect(markdown).toContain("○ Release");
    expect(markdown).toContain("Regions");
    expect(markdown).toContain("us-east");
    expect(markdown).toContain("ap-tokyo");
    expect(markdown).toContain("Status: prod");
    expect(markdown).toContain("Wireframe");
    expect(markdown).toContain("A1 Align header");
    expect(markdown).toContain("☑ Approved");
    expect(markdown).toContain("[Docs](https://example.com/docs)");
    expect(markdown).toContain("[RichPreview]");
    expect(markdown).not.toContain("cindy-media://blobs/rich-preview.png");
    expect(markdown).not.toContain("ShouldStayHidden");
  });

  it("allowlists only portable http(s) images across inline, reference-style, and HTML img tags", () => {
    const body = [
      "Inline managed: ![diagram](cindy-media://blobs/diag-1.png) and ![](xdt-image://frame-2.png)",
      "Inline relative: ![rel](assets/chart.png) and ![proto](//cdn.example.com/a.png)",
      "Inline creds: ![creds](https://user:pass@example.com/a.png)",
      "Inline public: ![ok](https://example.com/ok.png)",
      "Ref managed: ![ref-diag][r1] and ![ref-img][] and ![ref-short]",
      "Ref signed: ![ref-sig][r2]",
      "Ref public: ![ref-pub][r3]",
      'HTML managed: <img src="cindy-media://blobs/h1.png" alt="HtmlDiag" />',
      "<img src='xdt-image://h2.png'>",
      '<img src="https://cdn.example.com/h3.png?X-Amz-Signature=placeholder-sig" alt="HtmlSigned">',
      '<img src="https://example.com/h-ok.png" alt="HtmlOk">',
      "Inline code: `![keep](cindy-media://blobs/in-inline-code.png)` `<img src=\"xdt-image://in-inline-code.png\">`",
      "```html",
      '<img src="cindy-media://blobs/in-fence.png" alt="Fence">',
      "```",
      "",
      "[r1]: cindy-media://blobs/ref-1.png",
      "[ref-img]: xdt-image://ref-2.png",
      "[ref-short]: cindy-media://blobs/ref-3.png",
      "[r2]: https://cdn.example.com/ref.png?token=placeholder-token",
      "[r3]: https://example.com/ref-ok.png",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "imgs", kind: "assistant", body }],
      { title: "Images", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Inline managed: [diagram] and [frame-2.png]");
    expect(markdown).toContain("Inline relative: [rel] and [proto]");
    expect(markdown).toContain("Inline creds: [creds]");
    expect(markdown).toContain("Inline public: ![ok](https://example.com/ok.png)");

    expect(markdown).toContain("Ref managed: [ref-diag] and [ref-img] and [ref-short]");
    expect(markdown).toContain("Ref signed: [ref-sig]");
    expect(markdown).toContain("https://example.com/ref-ok.png");
    const parsedImages: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(markdown), (token: Token) => {
      if (token.type === "image") {
        const img = token as Tokens.Image;
        parsedImages.push({ text: img.text, href: img.href });
      }
    });
    expect(parsedImages).toContainEqual({
      text: "ref-pub",
      href: "https://example.com/ref-ok.png",
    });
    expect(markdown).not.toContain("cindy-media://blobs/ref-1.png");
    expect(markdown).not.toContain("xdt-image://ref-2.png");
    expect(markdown).not.toContain("cindy-media://blobs/ref-3.png");
    expect(markdown).not.toContain("placeholder-token");

    expect(markdown).toContain("HTML managed: [HtmlDiag]");
    expect(markdown).toContain("[h2.png]");
    expect(markdown).toContain("[HtmlSigned]");
    expect(markdown).toContain('<img src="https://example.com/h-ok.png" alt="HtmlOk">');
    expect(markdown).not.toContain("cindy-media://blobs/h1.png");
    expect(markdown).not.toContain("xdt-image://h2.png");
    expect(markdown).not.toContain("placeholder-sig");

    expect(markdown).toContain("`![keep](cindy-media://blobs/in-inline-code.png)`");
    expect(markdown).toContain('`<img src="xdt-image://in-inline-code.png">`');
    expect(markdown).toContain('<img src="cindy-media://blobs/in-fence.png" alt="Fence">');
  });

  it("injects layout width before resolving indirect rich-answer expressions and respects explicit width", () => {
    const richBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "wStat",
        kind: "stat",
        parent: "root",
        props: { label: "Width", value: { ref: "$width" } },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "derived",
        kind: "text",
        parent: "root",
        props: { value: { op: "concat", args: ["Derived=", { ref: "wStat" }] } },
      }),
      "```",
    ].join("\n");

    const defaultMd = formatConversationShareMarkdown(
      [{ clientId: "w-default", kind: "assistant", body: richBody }],
      { title: "Layout", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(defaultMd).toContain("Width: 720");
    expect(defaultMd).toContain("Derived=720");
    expect(defaultMd).not.toContain("Derived=—");

    const customMd = formatConversationShareMarkdown(
      [
        {
          clientId: "w-custom",
          kind: "assistant",
          body: richBody,
          richValues: { 0: { $width: 480 } },
        },
      ],
      { title: "Layout", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(customMd).toContain("Width: 480");
    expect(customMd).toContain("Derived=480");
  });

  it("isolates duplicate reference labels across messages, secondary bodies, and quote segments", () => {
    const messages: ConversationShareMessage[] = [
      {
        clientId: "m-ref-1",
        kind: "user",
        body: "",
        bodyParts: [
          {
            kind: "quote",
            label: "Quoted [Report][1]\n\n[1]: https://quote.example/report",
          },
          {
            kind: "text",
            text: "First [Report][1] [`api`][1] [Docs][] [Guide] ![Pic][IMG] [![Pic][IMG]](https://wrap.example) [missing] [^fn1] `[Report][1]`\n```md\n[Report][1]\n[1]: https://code.example/keep\n```\n\n[1]: https://first.example/report\n[docs]: https://first.example/docs\n[GUIDE]: https://first.example/guide\n[img]: https://first.example/pic.png\n[only-in-msg1]: https://first.example/only\n[^fn1]: First footnote",
          },
        ],
        secondaryBody: "Secondary [Report][1]\n\n[1]: https://secondary.example/report",
      },
      {
        clientId: "m-ref-2",
        kind: "assistant",
        body: "Second [Report][1] [Docs][] [Guide] ![Pic][img] ![Pic2][] ![Pic3] [only-in-msg1]\n\n[1]: https://second.example/report\n[DOCS]: https://second.example/docs\n[guide]: https://second.example/guide\n[IMG]: https://second.example/pic.png\n[pic2]: https://second.example/pic2.png\n[pic3]: https://second.example/pic3.png",
      },
    ];

    const markdown = formatConversationShareMarkdown(messages, {
      title: "Refs",
      userLabel: "You",
      assistantLabel: "Cindy",
    });

    const tokens = marked.lexer(markdown);
    const links: Array<{ text: string; href: string }> = [];
    const images: Array<{ text: string; href: string }> = [];
    marked.walkTokens(tokens, (token: Token) => {
      if (token.type === "link") {
        const link = token as Tokens.Link;
        links.push({ text: link.text, href: link.href });
      } else if (token.type === "image") {
        const img = token as Tokens.Image;
        images.push({ text: img.text, href: img.href });
      }
    });

    expect(links).toEqual([
      { text: "Report", href: "https://quote.example/report" },
      { text: "Report", href: "https://first.example/report" },
      { text: "`api`", href: "https://first.example/report" },
      { text: "Docs", href: "https://first.example/docs" },
      { text: "Guide", href: "https://first.example/guide" },
      { text: "![Pic][cindy-ref-2-4]", href: "https://wrap.example" },
      { text: "Report", href: "https://secondary.example/report" },
      { text: "Report", href: "https://second.example/report" },
      { text: "Docs", href: "https://second.example/docs" },
      { text: "Guide", href: "https://second.example/guide" },
    ]);
    expect(images).toEqual([
      { text: "Pic", href: "https://first.example/pic.png" },
      { text: "Pic", href: "https://first.example/pic.png" },
      { text: "Pic", href: "https://second.example/pic.png" },
      { text: "Pic2", href: "https://second.example/pic2.png" },
      { text: "Pic3", href: "https://second.example/pic3.png" },
    ]);
    expect(markdown).toContain("[missing]");
    expect(markdown).toContain("[only-in-msg1]");
    expect(links.some((link) => link.href === "https://first.example/only")).toBe(false);
    expect(markdown).toContain("[^fn1]");
    expect(markdown).toContain("[^fn1]: First footnote");
    expect(markdown).toContain("`[Report][1]`");
    expect(markdown).toContain("[1]: https://code.example/keep");
  });

  it("closes unclosed code fences inside lists and blockquotes with matching container indentation", () => {
    const cases: Array<{ name: string; body: string }> = [
      {
        name: "unordered list next-line fence",
        body: "- Example:\n  ```ts\n  const x = 1;",
      },
      {
        name: "unordered list same-line fence",
        body: "- ```ts\n  const x = 1;",
      },
      {
        name: "ordered list fence",
        body: "10. Example:\n    ```js\n    const y = 2;",
      },
      {
        name: "nested list fence",
        body: "- outer\n  1. inner\n     ```py\n     pass",
      },
      {
        name: "blockquote fence",
        body: "> ```ts\n> const z = 3;",
      },
    ];

    for (const testCase of cases) {
      const markdown = formatConversationShareMarkdown(
        [
          { clientId: "m-1", kind: "assistant", body: testCase.body },
          { clientId: "m-2", kind: "user", body: "Follow up question" },
        ],
        { title: "Fences", userLabel: "You", assistantLabel: "Cindy" },
      );
      const tokens = marked.lexer(markdown);
      const h2Texts = tokens
        .filter((token): token is Tokens.Heading => token.type === "heading" && token.depth === 2)
        .map((heading) => heading.text);
      expect(h2Texts, testCase.name).toEqual(["Cindy", "You"]);
      const paragraphs = tokens
        .filter((token): token is Tokens.Paragraph => token.type === "paragraph")
        .map((paragraph) => paragraph.text);
      expect(paragraphs, testCase.name).toContain("Follow up question");
    }

    const endedList = "- Example:\n  ```ts\n  const x = 1;\n\nOutside paragraph";
    expect(closeUnclosedCodeFences(endedList)).toBe(endedList);

    const endedQuote = "> ```ts\n> const x = 1;\n\nOutside quote";
    expect(closeUnclosedCodeFences(endedQuote)).toBe(endedQuote);
  });
});
