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
      "Inline managed: ![diagram](cindy-media://blobs/diag-1.png) and ![](xdt-image://cache/frame-2.png)",
      "Inline relative: ![rel](assets/chart.png) and ![proto](//cdn.example.com/a.png)",
      "Inline creds: ![creds](https://user:pass@example.com/a.png)",
      "Inline public: ![ok](https://example.com/ok.png)",
      "Ref managed: ![ref-diag][r1] and ![ref-img][] and ![ref-short]",
      "Ref signed: ![ref-sig][r2]",
      "Ref public: ![ref-pub][r3]",
      'HTML managed: <img src="cindy-media://blobs/h1.png" alt="HtmlDiag" />',
      "<img src='xdt-image://cache/h2.png'>",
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

  it("removes multi-line, titled, duplicate, and blockquoted unsafe reference definitions without deleting adjacent prose", () => {
    const body = [
      "Signed: ![signed-ml][ml-signed]",
      "Local: ![local-ml][ml-local]",
      "Titled: ![titled-ml][ml-title]",
      "Dup: ![dup-img][dup]",
      "Public: ![pub-img][pub-ml]",
      "",
      "[ml-signed]:",
      "  https://cdn.example.com/a.png?token=placeholder-token",
      "[ml-local]:",
      "  /private/chart.png",
      '  "Local chart"',
      "Keep immediate paragraph.",
      "",
      "[ml-title]: cindy-media://blobs/t.png",
      '  "Title line 1',
      '  Title line 2"',
      '"Quoted" prose stays.',
      "",
      "[dup]: cindy-media://blobs/d1.png",
      "[DUP]:",
      "  cindy-media://blobs/d2.png",
      "",
      "[pub-ml]:",
      "  https://example.com/pub-ml.png",
      '  "Public ML"',
      "",
      "> Quoted img: ![qpic][qref]",
      ">",
      "> [qref]:",
      ">   cindy-media://blobs/q.png",
      '>   "Q title"',
      "> Keep quoted prose.",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "ref-ml", kind: "assistant", body }],
      { title: "RefML", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Signed: [signed-ml]");
    expect(markdown).toContain("Local: [local-ml]");
    expect(markdown).toContain("Titled: [titled-ml]");
    expect(markdown).toContain("Dup: [dup-img]");
    expect(markdown).toContain("> Quoted img: [qpic]");

    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("/private/chart.png");
    expect(markdown).not.toContain("Local chart");
    expect(markdown).not.toContain("cindy-media://blobs/t.png");
    expect(markdown).not.toContain("Title line 1");
    expect(markdown).not.toContain("Title line 2");
    expect(markdown).not.toContain("cindy-media://blobs/d1.png");
    expect(markdown).not.toContain("cindy-media://blobs/d2.png");
    expect(markdown).not.toContain("cindy-media://blobs/q.png");
    expect(markdown).not.toContain("Q title");

    expect(markdown).toContain("Keep immediate paragraph.");
    expect(markdown).toContain('"Quoted" prose stays.');
    expect(markdown).toContain("> Keep quoted prose.");

    const parsedImages: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(markdown), (token: Token) => {
      if (token.type === "image") {
        const img = token as Tokens.Image;
        parsedImages.push({ text: img.text, href: img.href });
      }
    });
    expect(parsedImages).toEqual([
      { text: "pub-img", href: "https://example.com/pub-ml.png" },
    ]);
  });

  it("sanitizes images containing inline code in alt or backticks in HTML img attributes while preserving code examples", () => {
    const body = [
      "Inline code alt managed: ![`chart`](cindy-media://blobs/code-alt.png)",
      "Inline code alt signed: ![`sig`](https://cdn.example.com/code-alt.png?token=placeholder-token)",
      "Ref code alt: ![`ref-code`][rc1]",
      "Public code alt: ![`ok-code`](https://example.com/ok-code.png)",
      'HTML backtick alt unsafe: <img alt="show `chart`" src="cindy-media://blobs/html-tick.png">',
      'HTML unpaired tick public then unsafe: <img src="https://example.com/tick-ok.png" alt="a ` b"> ![leak](cindy-media://blobs/after-tick.png) `keep`',
      "Code example: `![keep](cindy-media://blobs/in-code.png)` `<img src=\"xdt-image://in-code.png\">`",
      "```md",
      "![`fence`](cindy-media://blobs/in-fence.png)",
      "```",
      "",
      "[rc1]: xdt-image://ref-code.png",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "code-alt", kind: "assistant", body }],
      { title: "CodeAlt", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Inline code alt managed: [`chart`]");
    expect(markdown).toContain("Inline code alt signed: [`sig`]");
    expect(markdown).toContain("Ref code alt: [`ref-code`]");
    expect(markdown).toContain("Public code alt: ![`ok-code`](https://example.com/ok-code.png)");
    expect(markdown).toContain("HTML backtick alt unsafe: [show `chart`]");
    expect(markdown).toContain(
      'HTML unpaired tick public then unsafe: <img src="https://example.com/tick-ok.png" alt="a ` b"> [leak] `keep`',
    );
    expect(markdown).not.toContain("code-alt.png");
    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("ref-code.png");
    expect(markdown).not.toContain("html-tick.png");
    expect(markdown).not.toContain("after-tick.png");

    expect(markdown).toContain("`![keep](cindy-media://blobs/in-code.png)`");
    expect(markdown).toContain('`<img src="xdt-image://in-code.png">`');
    expect(markdown).toContain("![`fence`](cindy-media://blobs/in-fence.png)");
  });

  it("handles unquoted, self-closing, multi-line, and srcset HTML img tags consistently", () => {
    const body = [
      "Unquoted public: <img src=https://example.com/unquoted.png alt=Public>",
      "Unquoted self-closing public: <img src=https://example.com/selfclose.png/>",
      "Unquoted unsafe: <img src=cindy-media://blobs/unq.png alt=UnqManaged>",
      "Unquoted signed self-closing: <img src=https://cdn.example.com/unq.png?token=placeholder-token/>",
      "Multi-line unsafe:",
      "<img",
      '  src="cindy-media://blobs/multiline-html.png"',
      '  alt="MultiUnsafe"',
      "/>",
      "Multi-line public:",
      "<img",
      '  src="https://example.com/multiline-ok.png"',
      '  alt="MultiOk"',
      "/>",
      'Srcset signed: <img src="https://example.com/base.png" srcset="https://cdn.example.com/2x.png?token=placeholder-token 2x" alt="SrcsetSigned">',
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "html-unq", kind: "assistant", body }],
      { title: "HtmlUnq", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Unquoted public: <img src=https://example.com/unquoted.png alt=Public>");
    expect(markdown).toContain("Unquoted self-closing public: <img src=https://example.com/selfclose.png/>");
    expect(markdown).toContain("Unquoted unsafe: [UnqManaged]");
    expect(markdown).toContain("Unquoted signed self-closing: [unq.png]");
    expect(markdown).toContain("[MultiUnsafe]");
    expect(markdown).toContain('src="https://example.com/multiline-ok.png"');
    expect(markdown).toContain("Srcset signed: [SrcsetSigned]");
    expect(markdown).not.toContain("cindy-media://blobs/unq.png");
    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("multiline-html.png");
    expect(markdown).not.toContain("2x.png");
  });

  it("decodes HTML entities and backslash escapes before checking image URL portability", () => {
    const body = [
      "Md amp: ![ent-amp](https://cdn.example.com/e1.png?a=1&amp;token=placeholder-token)",
      "Md dec: ![ent-dec](https://cdn.example.com/e2.png?a=1&#38;token=placeholder-token)",
      "Md hex: ![ent-hex](https://cdn.example.com/e3.png?&#x74;oken=placeholder-token)",
      'Html dec: <img src="https://cdn.example.com/e4.png?a=1&#38;token=placeholder-token" alt="HtmlEntDec">',
      'Html scheme: <img src="&#x63;indy-media://blobs/e5.png" alt="HtmlEntScheme">',
      "Md esc eq: ![esc-eq](https://cdn.example.com/s1.png?token\\=placeholder-token)",
      "Md esc dash: ![esc-dash](https://cdn.example.com/s2.png?x-amz\\-signature=placeholder-sig)",
      "Ref esc: ![esc-ref][er1]",
      "Public ent: ![pub-ent](https://example.com/ok.png?w=100&amp;h=200)",
      "",
      "[er1]: https://cdn.example.com/s3.png?token\\=placeholder-token",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "ent-esc", kind: "assistant", body }],
      { title: "EntEsc", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Md amp: [ent-amp]");
    expect(markdown).toContain("Md dec: [ent-dec]");
    expect(markdown).toContain("Md hex: [ent-hex]");
    expect(markdown).toContain("Html dec: [HtmlEntDec]");
    expect(markdown).toContain("Html scheme: [HtmlEntScheme]");
    expect(markdown).toContain("Md esc eq: [esc-eq]");
    expect(markdown).toContain("Md esc dash: [esc-dash]");
    expect(markdown).toContain("Ref esc: [esc-ref]");
    expect(markdown).toContain("Public ent: ![pub-ent](https://example.com/ok.png?w=100&amp;h=200)");
    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("placeholder-sig");
    expect(markdown).not.toContain("e5.png");
    expect(markdown).not.toContain("indy-media");
  });

  it("does not pair unpaired backticks across block boundaries while preserving wrapped same-paragraph code spans and reference isolation", () => {
    const body = [
      "First paragraph has a lone ` backtick",
      "",
      "![para-img](cindy-media://blobs/cross-para.png)",
      '<img src="https://cdn.example.com/cross-html.png?token=placeholder-token" alt="CrossHtml">',
      "",
      "Second paragraph also has a lone ` backtick",
      "",
      "> Quote paragraph one with ` backtick",
      ">",
      "> ![quote-img](cindy-media://blobs/cross-quote.png)",
      ">",
      "> Quote paragraph two with ` backtick",
      "",
      "- List item one has a lone ` backtick",
      "  ![ul-img](cindy-media://blobs/cross-ul.png)",
      "- List item two has a lone ` backtick",
      "",
      "1. Ordered item one has ` backtick",
      "   ![ol-img](xdt-image://cross-ol.png)",
      "2. Ordered item two has ` backtick",
      "",
      "Before heading with ` backtick",
      "### Section",
      "![heading-img](cindy-media://blobs/cross-heading.png)",
      "After heading with ` backtick",
      "",
      "Same paragraph wrapped `![keep-wrap](cindy-media://blobs/keep-wrap.png)",
      'and <img src="xdt-image://keep-wrap-html.png">` stays code.',
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "bt-bounds", kind: "assistant", body }],
      { title: "Backticks", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("[para-img]");
    expect(markdown).toContain("[CrossHtml]");
    expect(markdown).toContain("> [quote-img]");
    expect(markdown).toContain("  [ul-img]");
    expect(markdown).toContain("   [ol-img]");
    expect(markdown).toContain("[heading-img]");
    expect(markdown).not.toContain("cross-para.png");
    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("cross-quote.png");
    expect(markdown).not.toContain("cross-ul.png");
    expect(markdown).not.toContain("cross-ol.png");
    expect(markdown).not.toContain("cross-heading.png");

    expect(markdown).toContain(
      'Same paragraph wrapped `![keep-wrap](cindy-media://blobs/keep-wrap.png)\nand <img src="xdt-image://keep-wrap-html.png">` stays code.',
    );

    const refMarkdown = formatConversationShareMarkdown(
      [
        {
          clientId: "bt-ref-1",
          kind: "assistant",
          body: [
            "Intro with lone ` backtick",
            "",
            "First [Report][1]",
            "",
            "Outro with lone ` backtick",
            "",
            "[1]: https://first.example/report",
          ].join("\n"),
        },
        {
          clientId: "bt-ref-2",
          kind: "assistant",
          body: "Second [Report][1]\n\n[1]: https://second.example/report",
        },
      ],
      { title: "BacktickRefs", userLabel: "You", assistantLabel: "Cindy" },
    );

    const links: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(refMarkdown), (token: Token) => {
      if (token.type === "link") {
        const link = token as Tokens.Link;
        links.push({ text: link.text, href: link.href });
      }
    });
    expect(links).toEqual([
      { text: "Report", href: "https://first.example/report" },
      { text: "Report", href: "https://second.example/report" },
    ]);
  });

  it("blocks percent-encoded sensitive query or hash parameter names and malformed percent encoding", () => {
    const body = [
      "Enc query: ![enc-q](https://cdn.example.com/a.png?%74oken=placeholder-token)",
      "Enc amz: ![enc-amz](https://cdn.example.com/b.png?x-amz%2Dsignature=placeholder-sig)",
      "Enc hash: ![enc-hash](https://cdn.example.com/c.png#%74oken=placeholder-token)",
      "Enc hash query: ![enc-hash-q](https://cdn.example.com/d.png#view?%73ig=placeholder-sig)",
      "Bad query enc: ![bad-q](https://cdn.example.com/e.png?%E0%A4%A=1)",
      "Bad hash enc: ![bad-hash](https://cdn.example.com/f.png#%ZZ=1)",
      'Enc html: <img src="https://cdn.example.com/g.png?%74oken=placeholder-token" alt="EncHtml">',
      "Benign enc: ![ok-enc](https://example.com/ok.png?w=100&%66mt=png)",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "pct-params", kind: "assistant", body }],
      { title: "PctParams", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Enc query: [enc-q]");
    expect(markdown).toContain("Enc amz: [enc-amz]");
    expect(markdown).toContain("Enc hash: [enc-hash]");
    expect(markdown).toContain("Enc hash query: [enc-hash-q]");
    expect(markdown).toContain("Bad query enc: [bad-q]");
    expect(markdown).toContain("Bad hash enc: [bad-hash]");
    expect(markdown).toContain("Enc html: [EncHtml]");
    expect(markdown).toContain("Benign enc: ![ok-enc](https://example.com/ok.png?w=100&%66mt=png)");
    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("placeholder-sig");
    expect(markdown).not.toContain("%E0%A4%A");
    expect(markdown).not.toContain("%ZZ");
  });

  it("collects and removes unsafe image reference definitions inside list containers without deleting list body text", () => {
    const body = [
      "Refs: ![list-one][l1] ![list-two][l2] ![list-four][l4] ![list-five][l5] ![list-pub][lpub]",
      "",
      "- [l1]: https://cdn.example.com/l1.png?token=placeholder-token",
      "  Keep list item body.",
      "1. [l2]:",
      "   https://cdn.example.com/l2.png?sig=placeholder-sig",
      '   "Ordered title"',
      "   Keep ordered item body.",
      "- outer",
      "  - inner ![nested][l3]",
      "",
      "    [l3]: cindy-media://blobs/l3.png",
      "    Keep nested item body.",
      "- code-outer",
      "  - code-inner",
      "    ```ts",
      "    const n = 1;",
      "    ```",
      "",
      "    [l4]: xdt-image://l4.png",
      "    Keep after fence.",
      "> - [l5]:",
      ">   cindy-media://blobs/l5.png",
      ">   Keep quote list body.",
      "- [lpub]: https://example.com/lpub.png",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "list-refs", kind: "assistant", body }],
      { title: "ListRefs", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("[list-one]");
    expect(markdown).toContain("[list-two]");
    expect(markdown).toContain("[nested]");
    expect(markdown).toContain("[list-four]");
    expect(markdown).toContain("[list-five]");

    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("placeholder-sig");
    expect(markdown).not.toContain("Ordered title");
    expect(markdown).not.toContain("cindy-media://blobs/l3.png");
    expect(markdown).not.toContain("xdt-image://l4.png");
    expect(markdown).not.toContain("cindy-media://blobs/l5.png");

    expect(markdown).toContain("Keep list item body.");
    expect(markdown).toContain("Keep ordered item body.");
    expect(markdown).toContain("Keep nested item body.");
    expect(markdown).toContain("Keep after fence.");
    expect(markdown).toContain(">   Keep quote list body.");

    const parsedImages: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(markdown), (token: Token) => {
      if (token.type === "image") {
        const img = token as Tokens.Image;
        parsedImages.push({ text: img.text, href: img.href });
      }
    });
    expect(parsedImages).toEqual([
      { text: "list-pub", href: "https://example.com/lpub.png" },
    ]);
  });

  it("sanitizes nested images inside fallback alt text of stripped inline, reference, shortcut, and HTML images", () => {
    const body = [
      "Inline nested: ![![inner-inline](https://cdn.example.com/in1.png?token=placeholder-token)](./outer1.png)",
      "Ref nested: ![![inner-ref][in-ref]][outer-ref]",
      'Short nested: ![<img src="cindy-media://blobs/in2.png" alt="inner-short">]',
      'Html alt nested: <img src="cindy-media://blobs/h-out1.png" alt="![html-in](https://cdn.example.com/in4.png?token=placeholder-token)">',
      "Html title nested: <img src=\"cindy-media://blobs/h-out2.png\" title='<img src=\"cindy-media://blobs/in5.png\" alt=\"in5\">'>",
      "Portable inner: ![![inner-ok](https://example.com/inner-ok.png)](./outer4.png)",
      "Plain alt: ![Plain alt](./outer5.png)",
      "",
      "[outer-ref]: ./outer2.png",
      '[<img src="cindy-media://blobs/in2.png" alt="inner-short">]: ./outer3.png',
      "[in-ref]: xdt-image://in3.png",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "nested-alt", kind: "assistant", body }],
      { title: "NestedAlt", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Inline nested: [[inner-inline]]");
    expect(markdown).toContain("Ref nested: [[inner-ref]]");
    expect(markdown).toContain("Short nested: [[inner-short]]");
    expect(markdown).toContain("Html alt nested: [[html-in]]");
    expect(markdown).toContain("Html title nested: [[in5]]");
    expect(markdown).toContain("Portable inner: [![inner-ok](https://example.com/inner-ok.png)]");
    expect(markdown).toContain("Plain alt: [Plain alt]");

    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("outer1.png");
    expect(markdown).not.toContain("outer2.png");
    expect(markdown).not.toContain("outer3.png");
    expect(markdown).not.toContain("outer4.png");
    expect(markdown).not.toContain("outer5.png");
    expect(markdown).not.toContain("cindy-media://");
    expect(markdown).not.toContain("xdt-image://");
  });

  it("filters hidden tab children in current scope before selecting the exported tab", () => {
    const firstHiddenBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "tabs", kind: "tabs" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "t1",
        kind: "text",
        parent: "tabs",
        props: { label: "Hidden Tab", text: "Hidden first body", hidden: true },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "t2",
        kind: "text",
        parent: "tabs",
        props: { label: "Visible Tab", text: "Visible second body" },
      }),
      "```",
    ].join("\n");

    const firstHiddenMd = formatConversationShareMarkdown(
      [{ clientId: "tabs-1", kind: "assistant", body: firstHiddenBody }],
      { title: "Tabs", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(firstHiddenMd).toContain("Visible second body");
    expect(firstHiddenMd).not.toContain("Hidden first body");

    const selectedHiddenMd = formatConversationShareMarkdown(
      [
        {
          clientId: "tabs-2",
          kind: "assistant",
          body: firstHiddenBody,
          richValues: { 0: { tabs: "t1" } },
        },
      ],
      { title: "Tabs", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(selectedHiddenMd).toContain("Visible second body");
    expect(selectedHiddenMd).not.toContain("Hidden first body");

    const allHiddenBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "tabs", kind: "tabs" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "t1",
        kind: "text",
        parent: "tabs",
        props: { text: "All hidden 1", hidden: true },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "t2",
        kind: "text",
        parent: "tabs",
        props: { text: "All hidden 2", hidden: true },
      }),
      "```",
    ].join("\n");
    const allHiddenMd = formatConversationShareMarkdown(
      [{ clientId: "tabs-3", kind: "assistant", body: allHiddenBody }],
      { title: "Tabs", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(allHiddenMd).not.toContain("All hidden 1");
    expect(allHiddenMd).not.toContain("All hidden 2");

    const repeatTabsBody = [
      "```cindy-ui",
      JSON.stringify({
        seq: 1,
        version: 1,
        op: "create",
        id: "rep",
        kind: "repeat",
        props: {
          as: "item",
          items: [
            { name: "RowA", hideFirst: true },
            { name: "RowB", hideFirst: false },
          ],
        },
      }),
      JSON.stringify({ seq: 2, op: "create", id: "rtabs", kind: "tabs", parent: "rep" }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "rt1",
        kind: "text",
        parent: "rtabs",
        props: {
          hidden: { ref: "item.hideFirst" },
          value: { op: "concat", args: [{ ref: "item.name" }, ":first"] },
        },
      }),
      JSON.stringify({
        seq: 4,
        op: "create",
        id: "rt2",
        kind: "text",
        parent: "rtabs",
        props: {
          value: { op: "concat", args: [{ ref: "item.name" }, ":second"] },
        },
      }),
      "```",
    ].join("\n");
    const repeatTabsMd = formatConversationShareMarkdown(
      [{ clientId: "tabs-4", kind: "assistant", body: repeatTabsBody }],
      { title: "RepeatTabs", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(repeatTabsMd).toContain("RowA:second");
    expect(repeatTabsMd).not.toContain("RowA:first");
    expect(repeatTabsMd).toContain("RowB:first");
    expect(repeatTabsMd).not.toContain("RowB:second");
  });

  it("sanitizes images spanning reference-definition-like lines and images inside reference definition titles or surviving labels", () => {
    const body = [
      "![alt",
      "[foo1]: x",
      "](cindy-media://blobs/span-alt.png)",
      "",
      "![a](cindy-media://blobs/span-dest.png",
      '"[foo2]: x',
      't")',
      "",
      '<img alt="a',
      "[foo3]: x",
      '" src="https://cdn.example.com/span-html.png?token=placeholder-token">',
      "",
      "![a",
      "[foo4]: x",
      "b][r-span]",
      "",
      "[r-span]: cindy-media://blobs/span-ref.png",
      "",
      "[title-def]: https://example.com/ok.png",
      '"![in-title](cindy-media://blobs/in-title.png)"',
      "",
      '[<img src="cindy-media://blobs/survive-label.png" alt="survive">]: https://example.com/ok2.png',
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "span-ref-def", kind: "assistant", body }],
      { title: "SpanRefDef", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).not.toContain("span-alt.png");
    expect(markdown).not.toContain("span-dest.png");
    expect(markdown).not.toContain("span-html.png");
    expect(markdown).not.toContain("placeholder-token");
    expect(markdown).not.toContain("span-ref.png");
    expect(markdown).not.toContain("in-title.png");
    expect(markdown).not.toContain("survive-label.png");
    expect(markdown).toContain("https://example.com/ok.png");
  });

  it("never leaks URL credentials or hostnames into fallback image labels across inline, reference, and HTML images", () => {
    const body = [
      "Inline empty: ![](https://alice:demo-pass@images.example.com)",
      "Inline root: ![](https://alice:demo-pass@images.example.com/)",
      "Inline file: ![](https://alice:demo-pass@images.example.com/dir/chart.png?token=demo-tok#sec)",
      "Ref empty: ![][c1]",
      "Ref root: ![][c2]",
      "Ref file: ![][c3]",
      'Html empty: <img src="https://carol:demo-pw4@img.example.com">',
      'Html root: <img src="https://carol:demo-pw5@img.example.com/">',
      'Html file: <img src="https://carol:demo-pw6@img.example.com/a/banner.png?token=demo-tok">',
      "Proto root: ![](//dave:demo-pw7@cdn.example.com/)",
      "Proto file: ![](//dave:demo-pw8@cdn.example.com/pic.png)",
      "Ftp root: ![](ftp://erin:demo-pw9@ftp.example.com/)",
      "Ftp file: ![](ftp://erin:demo-pw10@ftp.example.com/files/logo.png)",
      "Managed host-only: ![](xdt-image://frank:demo-pw11@frame.png)",
      "Opaque: ![](mailto:grace@example.com)",
      "Malformed: ![](https://heidi:demo-pw12@[bad-host)",
      "Local unix: ![](/private/folder/local-shot.png)",
      "Local win: ![](C:\\Users\\demo\\win-shot.png)",
      "Local rel: ![](assets/normal.png)",
      "",
      "[c1]: https://bob:demo-pw1@files.example.com",
      "[c2]: https://bob:demo-pw2@files.example.com/",
      "[c3]: https://bob:demo-pw3@files.example.com/sub/shot.png?sig=demo-sig",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "cred-fallback", kind: "assistant", body }],
      { title: "CredFallback", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Inline empty: [image]");
    expect(markdown).toContain("Inline root: [image]");
    expect(markdown).toContain("Inline file: [chart.png]");
    expect(markdown).toContain("Ref empty: [image]");
    expect(markdown).toContain("Ref root: [image]");
    expect(markdown).toContain("Ref file: [shot.png]");
    expect(markdown).toContain("Html empty: [image]");
    expect(markdown).toContain("Html root: [image]");
    expect(markdown).toContain("Html file: [banner.png]");
    expect(markdown).toContain("Proto root: [image]");
    expect(markdown).toContain("Proto file: [pic.png]");
    expect(markdown).toContain("Ftp root: [image]");
    expect(markdown).toContain("Ftp file: [logo.png]");
    expect(markdown).toContain("Managed host-only: [image]");
    expect(markdown).toContain("Opaque: [image]");
    expect(markdown).toContain("Malformed: [image]");
    expect(markdown).toContain("Local unix: [local-shot.png]");
    expect(markdown).toContain("Local win: [win-shot.png]");
    expect(markdown).toContain("Local rel: [normal.png]");

    for (const leaked of [
      "alice",
      "demo-pass",
      "demo-pw",
      "demo-tok",
      "demo-sig",
      "images.example.com",
      "files.example.com",
      "img.example.com",
      "cdn.example.com",
      "ftp.example.com",
      "grace@example.com",
      "bad-host",
      "/private/folder/",
      "C:\\Users",
    ]) {
      expect(markdown).not.toContain(leaked);
    }
  });

  it("preserves # and ? in literal attachment filenames while still stripping directories and URL components", () => {
    const markdown = formatConversationShareMarkdown(
      [
        {
          clientId: "att-names",
          kind: "user",
          body: "Attached files",
          attachments: [
            { name: "Report #123.pdf", kind: "file" },
            { name: "Report #456.pdf", kind: "file" },
            { name: "What? Why?.txt", kind: "file" },
            { name: "/Users/demo/docs/Plan #7?.md", kind: "file" },
            { name: "C:\\Users\\demo\\Notes #8.txt", kind: "file" },
            { name: "Line1\n#2.pdf", kind: "file" },
            {
              name: "https://alice:demo-pw@cdn.example.com/files/spec.pdf?token=demo-tok#p=2",
              kind: "file",
            },
            { name: "https://alice:demo-pw@cdn.example.com/", kind: "file" },
          ],
        },
      ],
      {
        title: "Attachments",
        userLabel: "You",
        assistantLabel: "Cindy",
        formatAttachments: (names) => `Attachments: ${names.join(" | ")}`,
      },
    );

    expect(markdown).toContain(
      "Attachments: Report #123.pdf | Report #456.pdf | What? Why?.txt | Plan #7?.md | Notes #8.txt | Line1 #2.pdf | spec.pdf",
    );
    expect(markdown).not.toContain("demo-pw");
    expect(markdown).not.toContain("demo-tok");
    expect(markdown).not.toContain("cdn.example.com");
    expect(markdown).not.toContain("/Users/demo/docs/");
  });

  it("keeps colon-containing attachment names while omitting data URIs", () => {
    const markdown = formatConversationShareMarkdown(
      [
        {
          clientId: "att-colons",
          kind: "user",
          body: "Quarter files",
          attachments: [
            { name: "Report: Q3.pdf", kind: "file" },
            { name: "Note:final.txt", kind: "file" },
            { name: "/tmp/Archive:2026/Report: Q4.pdf", kind: "file" },
            { name: "data:image/png;base64,AAAA", kind: "image" },
          ],
        },
      ],
      {
        title: "ColonAttachments",
        userLabel: "You",
        assistantLabel: "Cindy",
        formatAttachments: (names) => `Attachments: ${names.join(" | ")}`,
      },
    );

    expect(markdown).toContain(
      "Attachments: Report: Q3.pdf | Note:final.txt | Report: Q4.pdf",
    );
    expect(markdown).not.toContain("data:image/png");
    expect(markdown).not.toContain("Archive:2026");
  });

  it("decodes URL image basenames safely without introducing Markdown links, images, or HTML", () => {
    const body = [
      "Chinese: ![](https://h.example/图片.png?token=demo-tok)",
      "Space: ![](https://h.example/my%20chart.png?token=demo-tok)",
      "Broken pct: ![](https://h.example/%E5%9.png?token=demo-tok)",
      "Newline: ![](https://h.example/line1%0Aline2.png?token=demo-tok)",
      "Slashes: ![](https://h.example/a%2Fb%5Cleaf.png?token=demo-tok)",
      "Trailing slash: ![](https://h.example/dir%2F?token=demo-tok)",
      "Dotdot: ![](https://h.example/a%2F..?token=demo-tok)",
      "Link syntax: ![](https://h.example/click%5D(target)?token=demo-tok)",
      "Html syntax: ![](https://h.example/%3Cimg%20src%3Dx%3E?token=demo-tok)",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "url-decode", kind: "assistant", body }],
      { title: "UrlDecode", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Chinese: [图片.png]");
    expect(markdown).toContain("Space: [my chart.png]");
    expect(markdown).toContain("Broken pct: [%E5%9.png]");
    expect(markdown).toContain("Newline: [line1 line2.png]");
    expect(markdown).toContain("Slashes: [leaf.png]");
    expect(markdown).toContain("Trailing slash: [image]");
    expect(markdown).toContain("Dotdot: [image]");
    expect(markdown).not.toContain("demo-tok");

    const injected: Array<{ type: string; raw: string }> = [];
    marked.walkTokens(marked.lexer(markdown), (token: Token) => {
      if (token.type === "link" || token.type === "image" || token.type === "html") {
        injected.push({ type: token.type, raw: token.raw });
      }
    });
    expect(injected).toEqual([]);
  });

  it("recognizes multi-line and escaped-bracket reference definitions for both sanitization and isolation", () => {
    const body = [
      "ML: ![ml-pic][my ref]",
      "Esc: ![esc-pic][my\\]ref]",
      "- ![list-esc][a\\] b]",
      "",
      "[my",
      "ref]: https://cdn.example.com/ml.png?token=demo-tok",
      "[my\\]ref]: https://cdn.example.com/esc.png?token=demo-tok",
      "- [a\\]",
      "  b]: https://cdn.example.com/list-esc.png?token=demo-tok",
      "  Keep list prose.",
      "",
      "> ![bq-ml][bq ref]",
      ">",
      "> [bq",
      "> ref]: https://cdn.example.com/bq-ml.png?sig=demo-sig",
      "> Keep quote prose.",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "ml-esc-refs", kind: "assistant", body }],
      { title: "MlEscRefs", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("ML: [ml-pic]");
    expect(markdown).toContain("Esc: [esc-pic]");
    expect(markdown).toContain("- [list-esc]");
    expect(markdown).toContain("> [bq-ml]");
    expect(markdown).toContain("Keep list prose.");
    expect(markdown).toContain("> Keep quote prose.");
    expect(markdown).not.toContain("demo-tok");
    expect(markdown).not.toContain("demo-sig");
    expect(markdown).not.toContain("ml.png");
    expect(markdown).not.toContain("esc.png");

    const isolatedMd = formatConversationShareMarkdown(
      [
        {
          clientId: "iso-1",
          kind: "assistant",
          body: "First [One][my ref] [Two][a\\]b]\n\n[my\nref]: https://first.example/one\n[a\\]b]: https://first.example/two",
        },
        {
          clientId: "iso-2",
          kind: "assistant",
          body: "Second [One][my ref] [Two][a\\]b]\n\n[my ref]: https://second.example/one\n[a\\]b]: https://second.example/two",
        },
      ],
      { title: "IsoMl", userLabel: "You", assistantLabel: "Cindy" },
    );
    const links: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(isolatedMd), (token: Token) => {
      if (token.type === "link") {
        const link = token as Tokens.Link;
        links.push({ text: link.text, href: link.href });
      }
    });
    expect(links).toEqual([
      { text: "One", href: "https://first.example/one" },
      { text: "Two", href: "https://first.example/two" },
      { text: "One", href: "https://second.example/one" },
      { text: "Two", href: "https://second.example/two" },
    ]);
  });

  it("does not let triple backticks inside closed or unclosed HTML blocks suppress subsequent image filtering while preserving real code fences", () => {
    const body = [
      "<pre>",
      "```",
      "</pre>",
      "",
      "![pre-img](https://cdn.example.com/pre.png?token=demo-tok)",
      "",
      "<script>",
      "```",
      "</script>",
      "![script-img](https://cdn.example.com/script.png?token=demo-tok)",
      "",
      "<style>",
      "```",
      "</style>",
      "![style-img](https://cdn.example.com/style.png?token=demo-tok)",
      "",
      "<textarea>",
      "```",
      "</textarea>",
      "![ta-img](https://cdn.example.com/ta.png?token=demo-tok)",
      "",
      "<!--",
      "```",
      "-->",
      "![comment-img](https://cdn.example.com/comment.png?token=demo-tok)",
      "",
      "<div>",
      "```",
      "</div>",
      "",
      "![div-img](https://cdn.example.com/div.png?token=demo-tok)",
      "",
      "```md",
      "![keep-code](cindy-media://blobs/keep.png)",
      "```",
      "",
      "<pre>",
      "```",
      "",
      "![unclosed-pre](https://cdn.example.com/unclosed-pre.png?token=demo-tok)",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "html-fence", kind: "assistant", body }],
      { title: "HtmlFence", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("[pre-img]");
    expect(markdown).toContain("[script-img]");
    expect(markdown).toContain("[style-img]");
    expect(markdown).toContain("[ta-img]");
    expect(markdown).toContain("[comment-img]");
    expect(markdown).toContain("[div-img]");
    expect(markdown).toContain("[unclosed-pre]");
    expect(markdown).not.toContain("demo-tok");
    expect(markdown).toContain("```md\n![keep-code](cindy-media://blobs/keep.png)\n```");

    const unclosedCommentBody = [
      "<!--",
      "```",
      "",
      "![unclosed-comment](https://cdn.example.com/unclosed-comment.png?token=demo-tok)",
    ].join("\n");
    const unclosedCommentMd = formatConversationShareMarkdown(
      [{ clientId: "html-comment", kind: "assistant", body: unclosedCommentBody }],
      { title: "UnclosedComment", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(unclosedCommentMd).toContain("[unclosed-comment]");
    expect(unclosedCommentMd).not.toContain("demo-tok");
  });

  it("normalizes rich range values with richRange for above-max, below-min, and non-divisible step values", () => {
    const richBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "over",
        kind: "range",
        parent: "root",
        props: { label: "Capacity", min: 10, max: 100, step: 5, default: 500, suffix: "%" },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "under",
        kind: "range",
        parent: "root",
        props: { label: "Floor", min: 10, max: 100, step: 5, default: -20, suffix: "GB" },
      }),
      JSON.stringify({
        seq: 4,
        op: "create",
        id: "stepped",
        kind: "range",
        parent: "root",
        props: { label: "Latency", min: 10, max: 100, step: 15, default: 23, suffix: "ms" },
      }),
      "```",
    ].join("\n");

    const defaultMd = formatConversationShareMarkdown(
      [{ clientId: "range-default", kind: "assistant", body: richBody }],
      { title: "Range", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(defaultMd).toContain("Capacity: 100%");
    expect(defaultMd).not.toContain("Capacity: 500%");
    expect(defaultMd).toContain("Floor: 10GB");
    expect(defaultMd).not.toContain("Floor: -20GB");
    expect(defaultMd).toContain("Latency: 23ms");

    const editedMd = formatConversationShareMarkdown(
      [
        {
          clientId: "range-edited",
          kind: "assistant",
          body: richBody,
          richValues: { 0: { over: 999, under: -5, stepped: 37 } },
        },
      ],
      { title: "Range", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(editedMd).toContain("Capacity: 100%");
    expect(editedMd).toContain("Floor: 10GB");
    expect(editedMd).toContain("Latency: 37ms");
  });

  it("filters blockquoted images followed by a trailing unclosed fence and closes the fence outside the blockquote", () => {
    const signedUrl = "https://e.com/a.png?token=demo-tok";
    const followUp = { clientId: "next-msg", kind: "user" as const, body: "Follow up" };

    for (const [openFence, closeFence] of [
      ["```js", "```"],
      ["```", "```"],
      ["~~~", "~~~"],
    ] as const) {
      const markdown = formatConversationShareMarkdown(
        [
          {
            clientId: `bq-eof-${openFence}`,
            kind: "assistant",
            body: `> ![a](${signedUrl})\n${openFence}`,
          },
          followUp,
        ],
        { title: "BqFence", userLabel: "You", assistantLabel: "Cindy" },
      );

      expect(markdown).toContain(`> [a]\n${openFence}\n${closeFence}`);
      expect(markdown).not.toContain("demo-tok");
      expect(markdown).not.toContain(`\n> ${closeFence}`);
      const headings = marked
        .lexer(markdown)
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`);
      expect(headings).toEqual(["1:BqFence", "2:Cindy", "2:You"]);
    }

    const withBodyMd = formatConversationShareMarkdown(
      [
        {
          clientId: "bq-ctrl-body",
          kind: "assistant",
          body: `> ![a](${signedUrl})\n\`\`\`js\nconst x = 1;`,
        },
        followUp,
      ],
      { title: "BqCtrlBody", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(withBodyMd).toContain("> [a]\n```js\nconst x = 1;\n```");
    expect(withBodyMd).not.toContain("demo-tok");
    expect(withBodyMd).not.toContain("\n> ```");

    const withTrailingNewlineMd = formatConversationShareMarkdown(
      [
        {
          clientId: "bq-ctrl-nl",
          kind: "assistant",
          body: `> ![a](${signedUrl})\n\`\`\`js\n`,
        },
        followUp,
      ],
      { title: "BqCtrlNl", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(withTrailingNewlineMd).toContain("> [a]\n```js\n```");
    expect(withTrailingNewlineMd).not.toContain("demo-tok");
    expect(withTrailingNewlineMd).not.toContain("\n> ```");
    expect(closeUnclosedCodeFences(`> ![a](${signedUrl})\n\`\`\`js\n`)).toBe(
      `> ![a](${signedUrl})\n\`\`\`js\n\`\`\``,
    );

    const insideQuoteMd = formatConversationShareMarkdown(
      [
        {
          clientId: "bq-ctrl-inside",
          kind: "assistant",
          body: "> ```js\n> const x = 1;",
        },
        followUp,
      ],
      { title: "BqCtrlInside", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(insideQuoteMd).toContain("> ```js\n> const x = 1;");
    expect(insideQuoteMd).not.toContain("\n```\n");
    const insideQuoteTokens = marked.lexer(insideQuoteMd);
    expect(
      insideQuoteTokens
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`),
    ).toEqual(["1:BqCtrlInside", "2:Cindy", "2:You"]);

    const insideQuoteAfterImageMd = formatConversationShareMarkdown(
      [
        {
          clientId: "bq-ctrl-inside-after-img",
          kind: "assistant",
          body: `> ![a](${signedUrl})\n>\n> \`\`\`js`,
        },
        followUp,
      ],
      { title: "BqCtrlInsideImg", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(insideQuoteAfterImageMd).toContain("> [a]\n>\n> ```js");
    expect(insideQuoteAfterImageMd).not.toContain("demo-tok");
    expect(insideQuoteAfterImageMd).not.toContain("\n```\n");
    const insideHeadings = marked
      .lexer(insideQuoteAfterImageMd)
      .filter((token): token is Tokens.Heading => token.type === "heading")
      .map((token) => `${token.depth}:${token.text}`);
    expect(insideHeadings).toEqual(["1:BqCtrlInsideImg", "2:Cindy", "2:You"]);
  });

  it("closes trailing unclosed fences after plain text and nested quote-list items without swallowing subsequent messages", () => {
    const followUp = { clientId: "after-msg", kind: "user" as const, body: "Follow up" };

    for (const [openFence, closeFence] of [
      ["```js", "```"],
      ["```", "```"],
      ["~~~", "~~~"],
    ] as const) {
      const markdown = formatConversationShareMarkdown(
        [
          {
            clientId: `text-eof-${openFence}`,
            kind: "assistant",
            body: `text\n${openFence}`,
          },
          followUp,
        ],
        { title: "TextFence", userLabel: "You", assistantLabel: "Cindy" },
      );

      expect(markdown).toContain(`text\n${openFence}\n${closeFence}`);
      const tokens = marked.lexer(markdown);
      const headings = tokens
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`);
      expect(headings).toEqual(["1:TextFence", "2:Cindy", "2:You"]);
      let swallowed = false;
      marked.walkTokens(tokens, (token: Token) => {
        if (token.type === "code" && (token as Tokens.Code).text.includes("Follow up")) {
          swallowed = true;
        }
      });
      expect(swallowed).toBe(false);
    }

    const nestedMd = formatConversationShareMarkdown(
      [
        {
          clientId: "list-quote-fence",
          kind: "assistant",
          body: "- item\n> - ```",
        },
        followUp,
      ],
      { title: "NestedFence", userLabel: "You", assistantLabel: "Cindy" },
    );
    const nestedTokens = marked.lexer(nestedMd);
    const nestedHeadings = nestedTokens
      .filter((token): token is Tokens.Heading => token.type === "heading")
      .map((token) => `${token.depth}:${token.text}`);
    expect(nestedHeadings).toEqual(["1:NestedFence", "2:Cindy", "2:You"]);
    let nestedSwallowed = false;
    marked.walkTokens(nestedTokens, (token: Token) => {
      if (token.type === "code" && (token as Tokens.Code).text.includes("Follow up")) {
        nestedSwallowed = true;
      }
    });
    expect(nestedSwallowed).toBe(false);
  });

  it("filters credentials and signed parameters from rich video and audio media links without affecting prose links", () => {
    const richBody = [
      "See [Report](https://cdn.example/doc?sig=keep-prose-link)",
      "",
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "vid-secret",
        kind: "video",
        parent: "root",
        props: {
          label: "Demo clip",
          src: "https://alice:demo-pass@cdn.example/clip.mp4?token=demo-tok",
        },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "aud-signed",
        kind: "audio",
        parent: "root",
        props: {
          alt: "Voice note",
          src: "https://cdn.example/voice.mp3?sig=demo-sig",
        },
      }),
      JSON.stringify({
        seq: 4,
        op: "create",
        id: "vid-unlabeled",
        kind: "video",
        parent: "root",
        props: {
          src: "https://cdn.example/unlabeled.mp4?token=demo-tok",
        },
      }),
      JSON.stringify({
        seq: 5,
        op: "create",
        id: "aud-encoded",
        kind: "audio",
        parent: "root",
        props: {
          src: "https://cdn.example/encoded.mp3?%74oken=demo-tok",
        },
      }),
      JSON.stringify({
        seq: 6,
        op: "create",
        id: "vid-public",
        kind: "video",
        parent: "root",
        props: {
          label: "Public clip",
          src: "https://cdn.example/public-clip.mp4",
        },
      }),
      JSON.stringify({
        seq: 7,
        op: "create",
        id: "aud-public",
        kind: "audio",
        parent: "root",
        props: {
          src: "https://cdn.example/public-audio.mp3",
        },
      }),
      "```",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "rich-media-creds", kind: "assistant", body: richBody }],
      { title: "RichMedia", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Demo clip");
    expect(markdown).toContain("Voice note");
    expect(markdown).toContain("[Public clip](https://cdn.example/public-clip.mp4)");
    expect(markdown).toContain(
      "[https://cdn.example/public-audio.mp3](https://cdn.example/public-audio.mp3)",
    );
    expect(markdown).toContain("[Report](https://cdn.example/doc?sig=keep-prose-link)");
    expect(markdown).not.toContain("demo-pass");
    expect(markdown).not.toContain("demo-tok");
    expect(markdown).not.toContain("demo-sig");
    expect(markdown).not.toContain("/clip.mp4");
    expect(markdown).not.toContain("voice.mp3");
    expect(markdown).not.toContain("unlabeled.mp4");
    expect(markdown).not.toContain("encoded.mp3");
  });

  it("stops inline code matching at HTML block boundaries while keeping same-paragraph code spans intact", () => {
    const body = [
      "`unfinished",
      "<pre>literal</pre>",
      "![chart](https://cdn.example/a.png?token=demo-token) `",
      "",
      "`unfinished-div",
      "<div>literal</div>",
      "![div-chart](https://cdn.example/b.png?token=demo-token) `",
      "",
      "`unfinished-comment",
      "<!-- comment -->",
      "![comment-chart](https://cdn.example/c.png?token=demo-token) `",
      "",
      "> `unfinished-bq",
      "> <pre>literal</pre>",
      "> ![bq-chart](https://cdn.example/d.png?token=demo-token) `",
      "",
      "`same",
      "paragraph",
      "![in-multiline-code](cindy-media://blobs/keep1.png)`",
      "",
      "Inline example: `![in-singleline-code](cindy-media://blobs/keep2.png)`",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "html-inline-code", kind: "assistant", body }],
      { title: "HtmlInlineCode", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("[chart] `");
    expect(markdown).toContain("[div-chart] `");
    expect(markdown).toContain("[comment-chart] `");
    expect(markdown).toContain("> [bq-chart] `");
    expect(markdown).not.toContain("demo-token");
    expect(markdown).toContain(
      "`same\nparagraph\n![in-multiline-code](cindy-media://blobs/keep1.png)`",
    );
    expect(markdown).toContain(
      "`![in-singleline-code](cindy-media://blobs/keep2.png)`",
    );
  });

  it("redacts sensitive credentials across body, quotes, code, rich answers, headers, attachments, and filenames while preserving fence and image safety", () => {
    const richBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "txt",
        kind: "text",
        parent: "root",
        props: { text: "Config password: demo-rich-secret" },
      }),
      "```",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [
        {
          clientId: "redact-1",
          kind: "user",
          author: { key: "user:alice", name: "Alice token=demo-author-secret", avatarText: "A" },
          body: "password: demo-private-secret\n\n`Authorization: Bearer demo-private-token`\n\n```sh\npassword=demo-code-secret\n```",
          secondaryBody: "Backup password=demo-secondary-secret",
          attachments: [{ kind: "file", name: "notes password=demo-file-secret.txt" }],
        },
        {
          clientId: "redact-2",
          kind: "user",
          body: "ignored",
          bodyParts: [
            { kind: "quote", label: "Quoted password: demo-quote-secret" },
            { kind: "text", text: "Hello world, normal sentence." },
          ],
        },
        {
          clientId: "redact-3",
          kind: "assistant",
          body: richBody,
        },
      ],
      {
        title: "Debug password=demo-title-secret",
        userLabel: "You",
        assistantLabel: "Cindy",
      },
    );

    expect(markdown).toContain("[REDACTED]");
    expect(markdown).toContain("Hello world, normal sentence.");
    expect(markdown).not.toContain("demo-private-secret");
    expect(markdown).not.toContain("demo-private-token");
    expect(markdown).not.toContain("demo-code-secret");
    expect(markdown).not.toContain("demo-secondary-secret");
    expect(markdown).not.toContain("demo-file-secret");
    expect(markdown).not.toContain("demo-quote-secret");
    expect(markdown).not.toContain("demo-rich-secret");
    expect(markdown).not.toContain("demo-title-secret");
    expect(markdown).not.toContain("demo-author-secret");

    const filename = buildConversationShareMarkdownFilename(
      "Debug password=demo-title-secret",
      "Fallback",
    );
    expect(filename).not.toContain("demo-title-secret");
    expect(buildConversationShareMarkdownFilename("Weekly Notes", "Fallback")).toBe(
      "Weekly Notes.md",
    );

    const fenceInteractionMd = formatConversationShareMarkdown(
      [
        {
          clientId: "redact-fence-1",
          kind: "assistant",
          body: "password:\n```js\n![inside](cindy-media://blobs/leak.png)\n```",
        },
        {
          clientId: "redact-fence-2",
          kind: "user",
          body: "Follow up",
        },
      ],
      { title: "FenceRedact", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(fenceInteractionMd).toContain("[inside]");
    expect(fenceInteractionMd).not.toContain("cindy-media://");
    const tokens = marked.lexer(fenceInteractionMd);
    const headings = tokens
      .filter((token): token is Tokens.Heading => token.type === "heading")
      .map((token) => `${token.depth}:${token.text}`);
    expect(headings).toEqual(["1:FenceRedact", "2:Cindy", "2:You"]);
    let swallowed = false;
    marked.walkTokens(tokens, (token: Token) => {
      if (token.type === "code" && (token as Tokens.Code).text.includes("Follow up")) {
        swallowed = true;
      }
    });
    expect(swallowed).toBe(false);
  });

  it("blocks unknown named HTML entities and semicolon-less numeric entities in image URLs while preserving amp and multi-param URLs", () => {
    const body = [
      'Html lowbar: <img src="https://e.com/h1.png?access&lowbar;token=demo-ent" alt="H1">',
      'Html dec no semi: <img src="https://e.com/h2.png?access&#95token=demo-ent" alt="H2">',
      'Html hex no semi: <img src="https://e.com/h3.png?access&#x5ftoken=demo-ent" alt="H3">',
      'Srcset lowbar: <img src="https://example.com/base.png" srcset="https://e.com/s1.png?access&lowbar;token=demo-ent 1x" alt="S1">',
      'Srcset dec no semi: <img src="https://example.com/base.png" srcset="https://e.com/s2.png?access&#95token=demo-ent 2x" alt="S2">',
      "Md lowbar: ![M1](https://e.com/m1.png?access&lowbar;token=demo-ent)",
      "Md dec no semi: ![M2](https://e.com/m2.png?access&#95token=demo-ent)",
      "Ref lowbar: ![R1][ref-lowbar]",
      "Ref dec no semi: ![R2][ref-nosemi]",
      'Keep html amp: <img src="https://example.com/ok1.png?a=1&amp;b=2" alt="AmpOk">',
      "Keep md multi: ![MultiOk](https://example.com/ok2.png?a=1&b=2)",
      "Keep md amp: ![AmpMdOk](https://example.com/ok3.png?a=1&amp;b=2)",
      "",
      "[ref-lowbar]: https://e.com/r1.png?access&lowbar;token=demo-ent",
      "[ref-nosemi]: https://e.com/r2.png?access&#95token=demo-ent",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "entity-bypass", kind: "assistant", body }],
      { title: "Entities", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("Html lowbar: [H1]");
    expect(markdown).toContain("Html dec no semi: [H2]");
    expect(markdown).toContain("Html hex no semi: [H3]");
    expect(markdown).toContain("Srcset lowbar: [S1]");
    expect(markdown).toContain("Srcset dec no semi: [S2]");
    expect(markdown).toContain("Md lowbar: [M1]");
    expect(markdown).toContain("Md dec no semi: [M2]");
    expect(markdown).toContain("Ref lowbar: [R1]");
    expect(markdown).toContain("Ref dec no semi: [R2]");
    expect(markdown).not.toContain("demo-ent");
    expect(markdown).toContain(
      'Keep html amp: <img src="https://example.com/ok1.png?a=1&amp;b=2" alt="AmpOk">',
    );
    expect(markdown).toContain("Keep md multi: ![MultiOk](https://example.com/ok2.png?a=1&b=2)");
    expect(markdown).toContain(
      "Keep md amp: ![AmpMdOk](https://example.com/ok3.png?a=1&amp;b=2)",
    );
  });

  it("closes unterminated top-level HTML blocks before joining messages while leaving closed, quoted, div, and fenced HTML untouched", () => {
    const followUp = { clientId: "html-next", kind: "user" as const, body: "Follow up" };
    const unclosedCases: Array<[string, string]> = [
      ["<!-- note", "-->"],
      ["<?php echo 1", "?>"],
      ["<![CDATA[raw", "]]>"],
      ["<!DOCTYPE html", ">"],
      ["<script>const a = 1", "</script>"],
      ["<pre>raw text", "</pre>"],
      ["<style>body { color: red }", "</style>"],
      ["<textarea>draft", "</textarea>"],
    ];

    for (const [body, expectedClose] of unclosedCases) {
      const markdown = formatConversationShareMarkdown(
        [{ clientId: `unclosed-${expectedClose}`, kind: "assistant", body }, followUp],
        { title: "HtmlClose", userLabel: "You", assistantLabel: "Cindy" },
      );

      expect(markdown, body).toContain(expectedClose);
      const tokens = marked.lexer(markdown);
      const headings = tokens
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`);
      expect(headings, body).toEqual(["1:HtmlClose", "2:Cindy", "2:You"]);
      const paragraphs = tokens
        .filter((token): token is Tokens.Paragraph => token.type === "paragraph")
        .map((token) => token.text);
      expect(paragraphs, body).toContain("Follow up");
    }

    const closedMd = formatConversationShareMarkdown(
      [{ clientId: "closed-comment", kind: "assistant", body: "<!-- closed -->" }, followUp],
      { title: "HtmlCtrl", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(closedMd.match(/-->/g)).toHaveLength(1);

    const divMd = formatConversationShareMarkdown(
      [{ clientId: "open-div", kind: "assistant", body: "<div>hello" }, followUp],
      { title: "HtmlDiv", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(divMd).toContain("<div>hello\n\n## You");
    expect(
      marked
        .lexer(divMd)
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`),
    ).toEqual(["1:HtmlDiv", "2:Cindy", "2:You"]);

    const quotedMd = formatConversationShareMarkdown(
      [{ clientId: "quoted-comment", kind: "assistant", body: "> <!-- note" }, followUp],
      { title: "HtmlQuote", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(quotedMd).not.toContain("-->");
    expect(
      marked
        .lexer(quotedMd)
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`),
    ).toEqual(["1:HtmlQuote", "2:Cindy", "2:You"]);

    const fencedMd = formatConversationShareMarkdown(
      [
        {
          clientId: "fenced-comment",
          kind: "assistant",
          body: "```html\n<!-- inside fence\n```",
        },
        followUp,
      ],
      { title: "HtmlFenceCtrl", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(fencedMd).toContain("```html\n<!-- inside fence\n```");
    expect(fencedMd).not.toContain("-->");
  });

  it("closes unterminated HTML blocks following text, lists, or quotes while keeping closed, fenced, indented, and plain text intact", () => {
    const followUp = { clientId: "html-after", kind: "user" as const, body: "Follow up" };
    const interruptedCases: Array<[string, string]> = [
      ["帮我看看：\n<?php\n$a = 1;", "?>"],
      ["text\n<![CDATA[ x", "]]>"],
      ["text\n<!DOCTYPE x", ">"],
      ["- item\n<?php", "?>"],
      ["> q\n<?php", "?>"],
      ['text\n<PRE class="a">', "</pre>"],
    ];

    for (const [body, expectedClose] of interruptedCases) {
      const markdown = formatConversationShareMarkdown(
        [{ clientId: `interrupted-${body.slice(0, 8)}`, kind: "assistant", body }, followUp],
        { title: "InterruptedHtml", userLabel: "You", assistantLabel: "Cindy" },
      );

      expect(markdown, body).toContain(`${body}\n${expectedClose}\n\n## You`);
      const tokens = marked.lexer(markdown);
      const headings = tokens
        .filter((token): token is Tokens.Heading => token.type === "heading")
        .map((token) => `${token.depth}:${token.text}`);
      expect(headings, body).toEqual(["1:InterruptedHtml", "2:Cindy", "2:You"]);
      const paragraphs = tokens
        .filter((token): token is Tokens.Paragraph => token.type === "paragraph")
        .map((token) => token.text);
      expect(paragraphs, body).toContain("Follow up");
    }

    const closedPhpMd = formatConversationShareMarkdown(
      [{ clientId: "ctrl-closed-php", kind: "assistant", body: "text\n<?php echo 1; ?>" }, followUp],
      { title: "CtrlClosedPhp", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(closedPhpMd.match(/\?>/g)).toHaveLength(1);

    const fencedPhpMd = formatConversationShareMarkdown(
      [
        { clientId: "ctrl-fenced-php", kind: "assistant", body: "```php\n<?php\n$a = 1;\n```" },
        followUp,
      ],
      { title: "CtrlFencedPhp", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(fencedPhpMd).toContain("```php\n<?php\n$a = 1;\n```");
    expect(fencedPhpMd).not.toContain("?>");

    const indentedPhpMd = formatConversationShareMarkdown(
      [{ clientId: "ctrl-indented-php", kind: "assistant", body: "    <?php\n    $a = 1;" }, followUp],
      { title: "CtrlIndentedPhp", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(indentedPhpMd).toContain("    <?php\n    $a = 1;\n\n## You");
    expect(indentedPhpMd).not.toContain("?>");

    const plainMd = formatConversationShareMarkdown(
      [{ clientId: "ctrl-plain", kind: "assistant", body: "帮我看看：\n普通文字" }, followUp],
      { title: "CtrlPlain", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(plainMd).toContain("帮我看看：\n普通文字\n\n## You");
  });

  it("skips inline HTML tags, autolinks, and comments before matching backticks while preserving inline code and portable images", () => {
    const body = [
      '<span title="`">x</span> ![p](https://cdn.example/p.png?X-Amz-Signature=demo-sig) `',
      '<https://e.com/`> ![q](https://cdn.example/q.png?X-Amz-Signature=demo-sig) `',
      '<span title="`"><img src="https://cdn.example/r.png?X-Amz-Signature=demo-sig"> `',
      '<!-- ` --> ![c](https://cdn.example/c.png?X-Amz-Signature=demo-sig) `',
      '`<span title="x"> ![in-code](cindy-media://blobs/keep.png)`',
      '<span class="note">hi</span> ![ok](https://example.com/ok.png)',
    ].join("\n\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "inline-html-ticks", kind: "assistant", body }],
      { title: "HtmlTicks", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain('<span title="`">x</span> [p] `');
    expect(markdown).toContain('<https://e.com/`> [q] `');
    expect(markdown).toContain('<span title="`">[r.png] `');
    expect(markdown).toContain("<!-- ` --> [c] `");
    expect(markdown).not.toContain("X-Amz-Signature");
    expect(markdown).toContain('`<span title="x"> ![in-code](cindy-media://blobs/keep.png)`');
    expect(markdown).toContain('<span class="note">hi</span> ![ok](https://example.com/ok.png)');

    const isolatedMd = formatConversationShareMarkdown(
      [
        {
          clientId: "html-tick-ref-1",
          kind: "assistant",
          body: '<span title="`">x</span> [Ref][1] `\n\n[1]: https://first.example/page',
        },
        {
          clientId: "html-tick-ref-2",
          kind: "assistant",
          body: '<span title="`">y</span> [Ref][1] `\n\n[1]: https://second.example/page',
        },
      ],
      { title: "HtmlTickRef", userLabel: "You", assistantLabel: "Cindy" },
    );
    const links: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(isolatedMd), (token: Token) => {
      if (token.type === "link") {
        const link = token as Tokens.Link;
        links.push({ text: link.text, href: link.href });
      }
    });
    expect(links).toEqual([
      { text: "Ref", href: "https://first.example/page" },
      { text: "Ref", href: "https://second.example/page" },
    ]);
  });

  it("filters unsafe media markup in titles, fallback titles, speakers, filenames, and attachments while keeping plain special-char titles intact", () => {
    const htmlTitleMd = formatConversationShareMarkdown(
      [
        {
          clientId: "meta-1",
          kind: "user",
          author: {
            key: "u1",
            name: '<img src="https://alice:demo-pass@cdn.example/u.png">',
            avatarText: "A",
          },
          body: "Hello",
          attachments: [
            { kind: "file", name: '<img src="https://alice:demo-pass@cdn.example">' },
          ],
        },
      ],
      {
        title: '<img src="https://alice:demo-pass@cdn.example/a.png">',
        userLabel: "You",
        assistantLabel: "Cindy",
      },
    );
    expect(htmlTitleMd).toContain("# [a.png]");
    expect(htmlTitleMd).toContain("## [u.png]");
    expect(htmlTitleMd).not.toContain("alice");
    expect(htmlTitleMd).not.toContain("demo-pass");
    expect(htmlTitleMd).not.toContain("cdn.example");

    const mdTitleMd = formatConversationShareMarkdown(
      [{ clientId: "meta-2", kind: "user", body: "Hello" }],
      {
        title: "![a](https://cdn.example/a.png?X-Amz-Signature=demo-sig)",
        userLabel: "You",
        assistantLabel: "Cindy",
      },
    );
    expect(mdTitleMd).toContain("# [a]");
    expect(mdTitleMd).not.toContain("X-Amz-Signature");

    const fallbackTitleMd = formatConversationShareMarkdown(
      [{ clientId: "meta-3", kind: "user", body: "Hello" }],
      {
        title: "",
        fallbackTitle: '<img src="https://alice:demo-pass@cdn.example/fb.png">',
        userLabel: "You",
        assistantLabel: "Cindy",
      },
    );
    expect(fallbackTitleMd).toContain("# [fb.png]");
    expect(fallbackTitleMd).not.toContain("demo-pass");

    const filename = buildConversationShareMarkdownFilename(
      '<img src="https://alice:demo-pass@cdn.example/a.png">',
      "Fallback",
    );
    expect(filename).not.toContain("alice");
    expect(filename).not.toContain("demo-pass");
    expect(filename).not.toContain("cdn.example");

    const specialTitle = "Notes *bold* _it_ a < b [1] `code`";
    const plainTitleMd = formatConversationShareMarkdown(
      [{ clientId: "meta-4", kind: "user", body: "Hello" }],
      { title: specialTitle, userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(plainTitleMd).toContain(`# ${specialTitle}\n`);
  });

  it("wraps rich button URLs containing parentheses in angle brackets so Markdown links stay intact", () => {
    const richBody = [
      "```cindy-ui",
      JSON.stringify({ seq: 1, version: 1, op: "create", id: "root", kind: "stack" }),
      JSON.stringify({
        seq: 2,
        op: "create",
        id: "btn-close-paren",
        kind: "button",
        parent: "root",
        props: { label: "Open", open: "https://example.com/file)name.pdf" },
      }),
      JSON.stringify({
        seq: 3,
        op: "create",
        id: "btn-open-paren",
        kind: "button",
        parent: "root",
        props: { label: "Doc", open: "https://example.com/dir(1/doc.pdf" },
      }),
      JSON.stringify({
        seq: 4,
        op: "create",
        id: "btn-plain",
        kind: "button",
        parent: "root",
        props: { label: "Plain", open: "https://example.com/plain.pdf" },
      }),
      "```",
    ].join("\n");

    const markdown = formatConversationShareMarkdown(
      [{ clientId: "rich-btn-parens", kind: "assistant", body: richBody }],
      { title: "RichBtn", userLabel: "You", assistantLabel: "Cindy" },
    );

    expect(markdown).toContain("[Open](<https://example.com/file)name.pdf>)");
    expect(markdown).toContain("[Doc](<https://example.com/dir(1/doc.pdf>)");
    expect(markdown).toContain("[Plain](https://example.com/plain.pdf)");

    const links: Array<{ text: string; href: string }> = [];
    marked.walkTokens(marked.lexer(markdown), (token: Token) => {
      if (token.type === "link") {
        const link = token as Tokens.Link;
        links.push({ text: link.text, href: link.href });
      }
    });
    expect(links).toEqual([
      { text: "Open", href: "https://example.com/file)name.pdf" },
      { text: "Doc", href: "https://example.com/dir(1/doc.pdf" },
      { text: "Plain", href: "https://example.com/plain.pdf" },
    ]);
  });

  it("bounds inline angle-bracket constructs to the current inline block and never skips filtering images inside them", () => {
    const img = "![p](https://e.com/a.png?X-Amz-Signature=demo-sig)";
    const crossBlockCases: Array<[string, string]> = [
      ["comment across blank line", `x <!--\n\n${img}\n\n-->`],
      ["attr across blank line", `<a b="\n\n${img}\n\n">`],
      ["pi across blank line", `x <?\n\n${img}\n\n?>`],
      ["cdata across blank line", `x <![CDATA[\n\n${img}\n\n]]>`],
      ["declaration across blank line", `x <!A b\n\n${img}\n\n>`],
      ["comment across list items", `- x <!--\n- ${img}\n- -->`],
      ["comment across heading", `x <!--\n# ${img}\n-->`],
      ["comment across blockquote", `x <!--\n> ${img}\n\n-->`],
      ["attr across list items", `- <a b="\n- ${img}\n- ">`],
    ];

    for (const [label, body] of crossBlockCases) {
      const markdown = formatConversationShareMarkdown(
        [{ clientId: `angle-cross-${label}`, kind: "assistant", body }],
        { title: "AngleCross", userLabel: "You", assistantLabel: "Cindy" },
      );
      expect(markdown, label).toContain("[p]");
      expect(markdown, label).not.toContain("X-Amz-Signature");
    }

    const sameParagraphControls = [
      '<span class="tag" title="ok">plain text</span>',
      '`![keep-in-code](cindy-media://blobs/keep-angle.png)`',
    ].join("\n\n");
    const ctrlMd = formatConversationShareMarkdown(
      [{ clientId: "angle-ctrl", kind: "assistant", body: sameParagraphControls }],
      { title: "AngleCtrl", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(ctrlMd).toContain('<span class="tag" title="ok">plain text</span>');
    expect(ctrlMd).toContain("`![keep-in-code](cindy-media://blobs/keep-angle.png)`");
  });

  it("falls back invalid inline image syntax to shortcut reference resolution and removes unsafe definitions while preserving valid inline images and links", () => {
    const signedDef = "[chart]: https://cdn.example/a.png?X-Amz-Signature=demo-sig";
    const invalidInlineCases: Array<[string, string, string]> = [
      ["extra words", "![chart](not a link)", "[chart](not a link)"],
      ["unclosed quote title", '![chart](a "b)', '[chart](a "b)'],
      ["trailing text after title", '![chart](a "b" c)', '[chart](a "b" c)'],
      ["unclosed angle dest", "![chart](<a b)", "[chart](<a b)"],
      ["newline in angle dest", "![chart](<a\nb>)", "[chart](<a\nb>)"],
      ["trailing char after angle dest", "![chart](<a>b)", "[chart](<a>b)"],
      ["unclosed paren", "![chart](not", "[chart](not"],
      ["escaped close paren", "![chart](a\\)", "[chart](a\\)"],
      ["blank line inside paren", "![chart](a\n\nb)", "[chart](a\n\nb)"],
      ["inside list item", "- ![chart](not a link)", "- [chart](not a link)"],
      ["inside blockquote", "> ![chart](not a link)", "> [chart](not a link)"],
    ];

    for (const [label, bodyLine, expectedFallback] of invalidInlineCases) {
      const markdown = formatConversationShareMarkdown(
        [{ clientId: `invalid-inline-${label}`, kind: "assistant", body: `${bodyLine}\n\n${signedDef}` }],
        { title: "InvalidInline", userLabel: "You", assistantLabel: "Cindy" },
      );
      expect(markdown, label).toContain(expectedFallback);
      expect(markdown, label).not.toContain("demo-sig");
      expect(markdown, label).not.toContain("X-Amz-Signature");
      expect(markdown, label).not.toContain("[chart]:");
    }

    const controlBody = [
      "![ok1](https://example.com/ok1.png)",
      '![ok2](https://example.com/ok2.png "title")',
      "![ok3](<https://example.com/ok3.png>)",
      'See [Open](https://example.com/page_(1) "docs")',
      "Code: `![chart](not a link)`",
      "```md\n![chart](not a link)\n```",
    ].join("\n\n");
    const controlMd = formatConversationShareMarkdown(
      [{ clientId: "valid-inline-ctrl", kind: "assistant", body: controlBody }],
      { title: "ValidInlineCtrl", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(controlMd).toContain("![ok1](https://example.com/ok1.png)");
    expect(controlMd).toContain('![ok2](https://example.com/ok2.png "title")');
    expect(controlMd).toContain("![ok3](<https://example.com/ok3.png>)");
    expect(controlMd).toContain('See [Open](https://example.com/page_(1) "docs")');
    expect(controlMd).toContain("Code: `![chart](not a link)`");
    expect(controlMd).toContain("```md\n![chart](not a link)\n```");
  });

  it("still filters malformed inline image addresses and cleans matching unsafe shortcut definitions", () => {
    const signedUrl = "https://cdn.example/pic.png?X-Amz-Signature=demo-sig";
    const malformedAddressCases: Array<[string, string, string, string[]]> = [
      ["extra words after url", `![pic](${signedUrl} note)`, "[pic]", ["demo-sig", "X-Amz-Signature", "note)"]],
      ["size suffix after url", `![pic](${signedUrl} =100x200)`, "[pic]", ["demo-sig", "X-Amz-Signature", "=100x200"]],
      ["local path with spaces", "![pic](/Users/demo/My Pic.png)", "[pic]", ["/Users/demo", "My Pic.png"]],
      ["file url with spaces", "![pic](file:///Users/demo/My Pic.png)", "[pic]", ["file://", "My Pic.png"]],
      ["managed media url with spaces", "![pic](cindy-media://blobs/a b.png)", "[pic]", ["cindy-media://", "a b.png"]],
      [
        "blockquote wrapped url",
        `> ![pic](\n> ${signedUrl} note)`,
        "> [pic]",
        ["demo-sig", "X-Amz-Signature"],
      ],
      [
        "blockquote wrapped trailing words",
        `> ![pic](${signedUrl}\n> note)`,
        "> [pic]",
        ["demo-sig", "X-Amz-Signature"],
      ],
    ];

    for (const [label, body, expectedText, forbidden] of malformedAddressCases) {
      const markdown = formatConversationShareMarkdown(
        [{ clientId: `malformed-addr-${label}`, kind: "assistant", body }],
        { title: "MalformedAddr", userLabel: "You", assistantLabel: "Cindy" },
      );
      expect(markdown, label).toContain(expectedText);
      for (const token of forbidden) {
        expect(markdown, `${label} forbids ${token}`).not.toContain(token);
      }
    }

    const bothBody = [
      "![chart](https://cdn.example/inline.png?X-Amz-Signature=inline-sig =100x200)",
      "[chart]: https://cdn.example/ref.png?X-Amz-Signature=ref-sig",
    ].join("\n\n");
    const bothMd = formatConversationShareMarkdown(
      [{ clientId: "malformed-addr-and-def", kind: "assistant", body: bothBody }],
      { title: "BothAddr", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(bothMd).toContain("[chart]");
    expect(bothMd).not.toContain("inline-sig");
    expect(bothMd).not.toContain("ref-sig");
    expect(bothMd).not.toContain("=100x200");
    expect(bothMd).not.toContain("[chart]:");

    const controlBody = [
      "![plain](not a link)",
      `[link](${signedUrl} note)`,
    ].join("\n\n");
    const controlMd = formatConversationShareMarkdown(
      [{ clientId: "malformed-addr-ctrl", kind: "assistant", body: controlBody }],
      { title: "MalformedCtrl", userLabel: "You", assistantLabel: "Cindy" },
    );
    expect(controlMd).toContain("![plain](not a link)");
    expect(controlMd).toContain(`[link](${signedUrl} note)`);
  });
});
