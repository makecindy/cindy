import { describe, expect, it, vi } from "vitest";
import { redactSensitiveText } from "@cindy/maker-shared/error-redaction";

import { i18n } from "@/i18n";
import { createConversationShareAssetGate } from "@/session/conversationShareAssetGate";
import { typeScale } from "@/theme/tokens";
import {
  conservativeArialGlyphWidthEm,
  layoutConversationShareRichBody,
} from "@/session/conversationShareRichSvg";
import {
  buildConversationShareSvgLayout,
  conversationShareSvgRenderSize,
  wrapSvgText,
} from "@/session/conversationShareSvgLayout";

const colors = {
  background: "#ffffff",
  border: "#cccccc",
  codeSurface: "#eeeeee",
  inlineCode: "#111111",
  surfaceChip: "#eeeeee",
  surfaceElevated: "#f5f5f5",
  syntax: {
    comment: "#777777",
    function: "#111111",
    keyword: "#111111",
    number: "#111111",
    property: "#111111",
    string: "#111111",
  },
  textPrimary: "#111111",
  textSecondary: "#666666",
  textTertiary: "#999999",
};

describe("ConversationShareSvg", () => {
  it.each([true, false])(
    "keeps unjoined emoji together while budgeting each glyph (Intl.Segmenter: %s)",
    (native) => {
      if (!native) {
        vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
      }
      try {
        const pair = "😀\u200D😀";
        const body = pair.repeat(25);
        const expected = [pair.repeat(8), pair.repeat(8), pair.repeat(8), pair];
        expect(wrapSvgText(body, 263, 15)).toEqual(expected);
        for (const content of [body, "`" + body + "`"]) {
          const rich = layoutConversationShareRichBody(
            { clientId: "m", kind: "assistant", body: content },
            colors,
            0,
            0,
            typeScale.bodyLarge * 17.3,
          );
          expect(rich.textBlocks.flatMap((block) => block.lines)).toEqual(expected);
        }
        expect(conservativeArialGlyphWidthEm("👩‍💻")).toBe(1);
        expect(conservativeArialGlyphWidthEm("😀\u200D😀\u200D😀")).toBe(3);
        expect(conservativeArialGlyphWidthEm("😀\u200D")).toBe(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([["கௌ", 3], ["😀\u200D😀", 2]] as const)(
    "fits the entire %s grapheme in narrow header and body cells",
    (cluster, units) => {
      const row = (value: string) => "|" + (value + "|").repeat(30);
      const rich = layoutConversationShareRichBody(
        {
          clientId: "m",
          kind: "assistant",
          body: [row(cluster), row("---"), row(cluster)].join("\n"),
        },
        colors,
        20,
        0,
        240,
      );
      expect(rich.textBlocks).toHaveLength(60);
      for (const [index, block] of rich.textBlocks.entries()) {
        const cell = rich.rectangles[index]!;
        expect(block.lines).toEqual([cluster]);
        expect(block.fontSize).toBeGreaterThan(0);
        const advance = units * block.fontSize * (index < 30 ? 1.08 : 1);
        expect(block.x + advance).toBeLessThanOrEqual(cell.x + cell.width - 1 + 0.001);
      }
    },
  );

  it.each(["1️⃣", "#\u20e3", "W\u0302"])(
    "measures the full width of %s when wrapping repeated graphemes",
    (cluster) => {
      const body = cluster.repeat(25);
      const expected = [cluster.repeat(17), cluster.repeat(8)];
      expect(wrapSvgText(body, 263, 15)).toEqual(expected);
      const rich = layoutConversationShareRichBody(
        { clientId: "m", kind: "assistant", body },
        colors,
        0,
        0,
        typeScale.bodyLarge * 17.3,
      );
      expect(rich.textBlocks.flatMap((block) => block.lines)).toEqual(expected);
    },
  );

  it.each([true, false])(
    "budgets spacing vowel signs without splitting syllables (Intl.Segmenter: %s)",
    (native) => {
      if (!native) {
        vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
      }
      try {
        for (const cluster of ["கௌ", "கௌ".normalize("NFD")]) {
          const body = cluster.repeat(12);
          const expected = [cluster.repeat(5), cluster.repeat(5), cluster.repeat(2)];
          expect(wrapSvgText(body, 263, 15)).toEqual(expected);
          for (const content of [body, "`" + body + "`"]) {
            const rich = layoutConversationShareRichBody(
              { clientId: "m", kind: "assistant", body: content },
              colors,
              0,
              0,
              typeScale.bodyLarge * 17.3,
            );
            expect(rich.textBlocks.flatMap((block) => block.lines)).toEqual(expected);
          }
        }
        for (const cluster of ["กำ", "ກຳ"]) {
          expect(conservativeArialGlyphWidthEm(cluster)).toBe(2);
          const body = cluster.repeat(12);
          const expected = [cluster.repeat(8), cluster.repeat(4)];
          expect(wrapSvgText(body, 263, 15)).toEqual(expected);
          for (const content of [body, "`" + body + "`"]) {
            const rich = layoutConversationShareRichBody(
              { clientId: "m", kind: "assistant", body: content },
              colors,
              0,
              0,
              typeScale.bodyLarge * 17.3,
            );
            expect(rich.textBlocks.flatMap((block) => block.lines)).toEqual(expected);
          }
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([true, false])(
    "budgets and wraps standalone and extra emoji skin-tone modifiers without over-shrinking valid pairs (Intl.Segmenter: %s)",
    (native) => {
      if (!native) {
        vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
      }
      try {
        expect(conservativeArialGlyphWidthEm("👍🏽")).toBe(1);
        expect(conservativeArialGlyphWidthEm("👍🏽🏽")).toBe(2);
        expect(conservativeArialGlyphWidthEm("😀🏽")).toBe(2);
        expect(conservativeArialGlyphWidthEm("👩🏻‍🤝‍👨🏽")).toBe(1);
        expect(conservativeArialGlyphWidthEm("🏻🏼🏽🏾🏿")).toBe(5);
        expect(conservativeArialGlyphWidthEm(" 🏻🏼🏽🏾🏿")).toBeCloseTo(5.33);
        const swatch = "🏻🏼🏽🏾🏿";
        const solid = swatch.repeat(5);
        const solidExpected = [
          swatch.repeat(3) + "🏻🏼",
          "🏽🏾🏿" + swatch,
        ];
        expect(wrapSvgText(solid, 263, 15)).toEqual(solidExpected);
        const solidRich = layoutConversationShareRichBody(
          { clientId: "m", kind: "assistant", body: solid },
          colors,
          0,
          0,
          typeScale.bodyLarge * 17.3,
        );
        expect(solidRich.textBlocks.flatMap((block) => block.lines)).toEqual(solidExpected);

        const spaced = `${swatch} `.repeat(5);
        expect(wrapSvgText(spaced, 263, 15)).toEqual([
          `${swatch} ${swatch} ${swatch} 🏻`,
          `🏼🏽🏾🏿 ${swatch}`,
        ]);
        const spacedRich = layoutConversationShareRichBody(
          { clientId: "m", kind: "assistant", body: spaced },
          colors,
          0,
          0,
          typeScale.bodyLarge * 17.3,
        );
        expect(spacedRich.textBlocks.flatMap((block) => block.lines)).toEqual([
          `${swatch} ${swatch} ${swatch} 🏻`,
          `🏼🏽🏾🏿 ${swatch}`,
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([true, false])(
    "preserves both advances for non-flag regional-indicator pairs while keeping real flags at 1em (Intl.Segmenter: %s)",
    (native) => {
      if (!native) {
        vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
      }
      try {
        expect(conservativeArialGlyphWidthEm("🇨🇳")).toBe(1);
        expect(conservativeArialGlyphWidthEm("🇺🇸")).toBe(1);
        expect(conservativeArialGlyphWidthEm("🇦🇦")).toBe(2);
        expect(conservativeArialGlyphWidthEm("🇿🇿")).toBe(2);
        const body = "🇦🇦".repeat(25);
        const expected = ["🇦🇦".repeat(8), "🇦🇦".repeat(8), "🇦🇦".repeat(8), "🇦🇦"];
        expect(wrapSvgText(body, 263, 15)).toEqual(expected);
        const rich = layoutConversationShareRichBody(
          { clientId: "m", kind: "assistant", body },
          colors,
          0,
          0,
          typeScale.bodyLarge * 17.3,
        );
        expect(rich.textBlocks.flatMap((block) => block.lines)).toEqual(expected);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("wraps an oversized unjoined ZWJ chain in plain-text layout without dropping code points", () => {
    const chain = "😀\u200D".repeat(20) + "😀";
    const lines = wrapSvgText(chain, 263, 15);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("")).toBe(chain);
    for (const line of lines) {
      expect(conservativeArialGlyphWidthEm(line) * 15).toBeLessThanOrEqual(263);
    }
  });

  it.each([true, false])(
    "keeps graphemes intact at both wrap boundaries (Intl.Segmenter: %s)",
    (native) => {
      if (!native) {
        vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
      }
      try {
        const prefix = "中".repeat(16);
        for (const cluster of ["👩‍💻", "🇨🇳", "👍🏽", "e\u0301", "✈️", "1️⃣", "W\u0302"]) {
          const body = prefix + cluster + "尾";
          const expected = [prefix + cluster, "尾"];
          expect(wrapSvgText(body, 263, 15)).toEqual(expected);
          const rich = layoutConversationShareRichBody(
            { clientId: "m", kind: "assistant", body },
            colors,
            0,
            0,
            typeScale.bodyLarge * 17.3,
          );
          expect(rich.textBlocks.flatMap((block) => block.lines)).toEqual(expected);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["user", "assistant"] as const)(
    "preserves mixed attachment order through every image fallback combination for %s",
    (kind) => {
      for (let ready = 0; ready < 8; ready++) {
        const urls = ["first", "second", "third"];
        const images = new Map(
          urls.flatMap((url, index) =>
            ready & (1 << index)
              ? [
                  [
                    url,
                    {
                      uri: `data:image/png;base64,${url}`,
                      width: 40,
                      height: 20,
                    },
                  ] as const,
                ]
              : [],
          ),
        );
        const layout = buildConversationShareSvgLayout({
          allShareableIds: ["m"],
          colors,
          width: 390,
          messages: [
            {
              clientId: "m",
              kind,
              body: "body",
              attachments: [
                { kind: "image", name: "first", uri: "first" },
                { kind: "file", name: "document" },
                { kind: "image", name: "second", uri: "second" },
                { kind: "image", name: "third", uri: "third" },
              ],
              images,
            },
          ],
        });
        const visible = [
          ...layout.images.map((image) => ({
            y: image.y,
            text: image.uri.split(",")[1],
          })),
          ...layout.bubbles.map((bubble) => ({
            y: bubble.y,
            text: bubble.textBlocks
              .flatMap((block) => block.lines)
              .join(" ")
              .replace(/^[▧▤] /, ""),
          })),
        ].sort((a, b) => a.y - b.y);
        expect(visible.map((item) => item.text)).toEqual([
          "first",
          "document",
          "second",
          "third",
          "body",
        ]);
        for (let i = 1; i < visible.length; i++) {
          expect(visible[i]!.y).toBeGreaterThan(visible[i - 1]!.y);
        }
      }
    },
  );

  it.each([
    ["password: ", "private-secret"],
    ["pass", "word: private-secret"],
    ["password: private-", "secret"],
    ["Authorization: Basic ", "private-secret"],
    ["sk-abcd", "12345678"],
    ["password: ", "`private-secret`"],
    ["password: ", "**private-secret**"],
    ["password:\n\n", "private-secret"],
    ["token: [REDACTED]\npassword: ", "private-secret"],
  ])("redacts across an image between %s and %s", (before, after) => {
    const url = "cindy-media://same";
    const image = {
      uri: "data:image/png;base64,aGVsbG8=",
      width: 40,
      height: 20,
    };
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["m"],
      colors,
      width: 390,
      messages: [
        {
          clientId: "m",
          kind: "assistant",
          body: `${before}![one](${url})![two](${url})${after}`,
          images: new Map([[url, image]]),
        },
      ],
    });
    const text = layout.bubbles
      .flatMap((bubble) => bubble.textBlocks.flatMap((block) => block.lines))
      .join("");
    const visible = (before + after).replace(/[`*]/g, "");
    expect(text.replace(/\s/g, "")).toBe(
      redactSensitiveText(visible).replace(/\s/g, ""),
    );
    expect(layout.images).toHaveLength(2);
    expect(layout.images[0]!.y).toBeLessThan(layout.images[1]!.y);
    expect(text).not.toContain("private-secret");
  });

  it.each(["user", "assistant"] as const)(
    "preserves repeated image positions inside a %s bubble, including an attachment with the same source",
    (kind) => {
      const url = "cindy-media://same";
      const image = {
        uri: "data:image/png;base64,aGVsbG8=",
        width: 40,
        height: 20,
      };
      const layout = buildConversationShareSvgLayout({
        allShareableIds: ["m"],
        colors,
        width: 390,
        messages: [
          {
            clientId: "m",
            kind,
            attachments: [{ kind: "image", name: "attachment", uri: url }],
            body: `before ![first](${url}) middle ![second](${url}) after`,
            images: new Map([[url, image]]),
          },
        ],
      });
      expect(layout.images).toHaveLength(3);
      const bubble = layout.bubbles[0]!;
      const text = bubble.textBlocks;
      expect(text.map((block) => block.lines.join("").trim())).toEqual([
        "before",
        "middle",
        "after",
      ]);
      expect(layout.images[0]!.y + layout.images[0]!.height).toBeLessThan(
        bubble.y,
      );
      expect(text[0]!.y).toBeLessThan(layout.images[1]!.y);
      expect(layout.images[1]!.y + layout.images[1]!.height).toBeLessThan(
        text[1]!.y,
      );
      expect(text[1]!.y).toBeLessThan(layout.images[2]!.y);
      expect(layout.images[2]!.y + layout.images[2]!.height).toBeLessThan(
        text[2]!.y,
      );
      expect(layout.images[2]!.y + layout.images[2]!.height).toBeLessThan(
        bubble.y + bubble.height,
      );
    },
  );

  it("traverses structured text, table cells, and secondary body without parsing code or chip labels as images", () => {
    const url = "cindy-media://same";
    const image = {
      uri: "data:image/png;base64,aGVsbG8=",
      width: 40,
      height: 20,
    };
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["m"],
      colors,
      width: 390,
      messages: [
        {
          clientId: "m",
          kind: "assistant",
          body: "ignored",
          images: new Map([[url, image]]),
          bodyParts: [
            { kind: "quote", label: `![chip](${url})` },
            {
              kind: "text",
              text: `> quote ![quote image](${url})\n\n- item ![list image](${url})\n\n| header ![head](${url}) | next |\n| --- | --- |\n| ![cell](${url}) | last |\n\n\`\`\`md\n![code](${url})\n\`\`\``,
            },
          ],
          secondaryBody: `secondary ![last](${url}) end`,
        },
      ],
    });
    expect(layout.images).toHaveLength(5);
    expect(layout.images.map((image) => image.y)).toEqual(
      layout.images.map((image) => image.y).sort((a, b) => a - b),
    );
    const text = layout.bubbles
      .flatMap((bubble) => bubble.textBlocks.flatMap((block) => block.lines))
      .join("\n");
    expect(text).toContain("![chip]");
    expect(text).toContain("![code]");
    expect(text).not.toContain("quote image");
    expect(text).toContain("secondary");
  });

  it("wraps Chinese and Latin text within the available width", () => {
    expect(
      wrapSvgText("这是很长的一段中文消息", 60, 15).length,
    ).toBeGreaterThan(1);
    expect(wrapSvgText("long latin message", 60, 15).length).toBeGreaterThan(1);
  });

  it("wraps long runs of wide Arial glyphs before they can be clipped", () => {
    const maxWidth = 263;
    const fontSize = 15;
    const cases: Array<[glyph: string, maxGlyphsPerLine: number]> = [
      ["W", 17],
      ["@", 16],
      ["%", 17],
      ["M", 19],
      ["m", 19],
    ];

    for (const [glyph, maxGlyphsPerLine] of cases) {
      const text = glyph.repeat(30);
      const lines = wrapSvgText(text, maxWidth, fontSize);
      expect(lines.join("")).toBe(text);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(
        maxGlyphsPerLine,
      );
    }
  });

  it("lays out user and assistant messages with a footer", () => {
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["u", "skipped", "a"],
      colors,
      messages: [
        { body: "hello", clientId: "u", kind: "user" },
        { body: "world", clientId: "a", kind: "assistant" },
      ],
      width: 390,
    });

    expect(layout.width).toBe(390);
    expect(layout.bubbles).toHaveLength(2);
    expect(layout.gaps).toHaveLength(1);
    expect(layout.bubbles[0]?.x).toBeGreaterThan(layout.bubbles[1]?.x ?? 0);
    expect(layout.height).toBeGreaterThan(layout.footerY);
    expect(conversationShareSvgRenderSize(layout)).toMatchObject({
      scale: 2,
      sourceTooLarge: false,
      width: 780,
    });
  });

  it("redacts metadata before drawing it", () => {
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["a"],
      colors,
      messages: [
        {
          attachments: [{ kind: "file", name: "token: sk-12345678" }],
          body: "hello",
          clientId: "a",
          kind: "assistant",
        },
      ],
      width: 390,
    });
    const renderedText = layout.bubbles
      .flatMap((bubble) => bubble.textBlocks.flatMap((block) => block.lines))
      .join(" ");
    expect(renderedText).not.toContain("sk-12345678");
    expect(renderedText).toContain("[REDACTED]");
  });

  it("keeps image-only Markdown visible without exposing its source URL", () => {
    const secretUrl = "https://example.com/image.png?token=private-value";
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["empty-alt", "html", "named-alt"],
      colors,
      messages: [
        {
          body: `![](${secretUrl})`,
          clientId: "empty-alt",
          kind: "assistant",
        },
        {
          body: `<img src="${secretUrl}" alt="">`,
          clientId: "html",
          kind: "assistant",
        },
        {
          body: `![Screenshot](${secretUrl})`,
          clientId: "named-alt",
          kind: "assistant",
        },
      ],
      width: 390,
    });
    const renderedText = layout.bubbles.map((bubble) =>
      bubble.textBlocks.flatMap((block) => block.lines).join(" "),
    );

    expect(renderedText).toEqual([
      i18n.t("message.renderer.imageFallbackTitle"),
      i18n.t("message.renderer.imageFallbackTitle"),
      "Screenshot",
    ]);
    expect(renderedText.join(" ")).not.toContain(secretUrl);
  });

  it("preserves list markers and task state in the exported text", () => {
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["list"],
      colors,
      messages: [
        {
          body: "- [x] shipped\n- [ ] pending\n1. first\n* bullet\n2. [x] ordered done\n3. [ ] ordered pending",
          clientId: "list",
          kind: "assistant",
        },
      ],
      width: 390,
    });

    expect(
      layout.bubbles[0]?.textBlocks.flatMap((block) => block.lines),
    ).toEqual([
      "☑",
      "shipped",
      "☐",
      "pending",
      "1.",
      "first",
      "*",
      "bullet",
      "2. ☑",
      "ordered done",
      "3. ☐",
      "ordered pending",
    ]);
  });

  it("renders quote and strikethrough styling without altering chip labels", () => {
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["chips", "markdown"],
      colors,
      messages: [
        {
          body: "ignored when structured parts are present",
          bodyParts: [
            { kind: "quote", label: "quoted context" },
            { kind: "pasted", label: "pasted text" },
            { kind: "slash", label: "/review" },
          ],
          clientId: "chips",
          kind: "user",
        },
        {
          body: "> do not deploy\n> until reviewed\n\nUse v2, ~~not v1~~",
          clientId: "markdown",
          kind: "assistant",
        },
      ],
      width: 390,
    });

    expect(
      layout.bubbles[0]?.textBlocks.flatMap((block) => block.lines),
    ).toEqual(["quoted context", "pasted text", "/review"]);
    expect(
      layout.bubbles[1]?.textBlocks.flatMap((block) => block.lines),
    ).toEqual(["do not deploy", "until reviewed", "Use v2, ", "not v1"]);
    expect(layout.bubbles[1]?.rectangles?.[0]).toMatchObject({
      width: 2,
      fill: colors.border,
    });
    expect(layout.bubbles[1]?.textBlocks.at(-1)?.decoration).toBe(
      "line-through",
    );
  });

  it("wraps a strikethrough range split by a link once in the redacted fallback", () => {
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["m"],
      colors,
      messages: [
        {
          body: "改为 ~~见 https://a.example/x 旧版~~ 新版\n\npassword: private-secret",
          clientId: "m",
          kind: "assistant",
        },
      ],
      width: 390,
    });
    const text = layout.bubbles[0]!.textBlocks.flatMap((block) => block.lines).join("");
    expect(text).toContain("改为 ~~见 https://a.example/x 旧版~~ 新版");
    expect(text).not.toContain("~~~~");
    expect(text).not.toContain("private-secret");
  });

  it.each([1, 2])("keeps wrapped redacted list lines at depth %s", (depth) => {
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["m"],
      colors,
      width: 280,
      messages: [{
        clientId: "m", kind: "assistant",
        body: `- parent\n${depth === 2 ? "  - middle\n" : ""}${"  ".repeat(depth)}- ${"子".repeat(60)}\n\npassword: private-secret`,
      }],
    });
    const lines = layout.bubbles.flatMap(bubble => bubble.textBlocks.flatMap(block => block.lines));
    const childLines = lines.filter(line => line.includes("子"));
    expect(childLines.length).toBeGreaterThan(1);
    expect(childLines.every(line => line.startsWith("\u2003".repeat(depth)))).toBe(true);
    expect(childLines.join("").match(/- /g)).toHaveLength(1);
    expect(lines.join("")).not.toContain("private-secret");
    expect(lines.join("")).toContain("[REDACTED]");
    for (const bubble of layout.bubbles) {
      for (const block of bubble.textBlocks) {
        for (const line of block.lines) {
          const units = [...line].reduce((sum, glyph) => sum + conservativeArialGlyphWidthEm(glyph), 0);
          expect(units * block.fontSize).toBeLessThanOrEqual(bubble.width + 0.001);
        }
      }
    }
  });

  it.each([1, 2])("keeps nested text after a redacted image at depth %s", (depth) => {
    const url = "cindy-media://list-image";
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["m"],
      colors,
      width: 280,
      messages: [{
        clientId: "m", kind: "assistant",
        body: `${depth === 2 ? "- parent\n  - middle" : "- parent"} ![pic](${url})\n${"  ".repeat(depth)}- ${"子".repeat(60)}\n\npassword: private-secret`,
        images: new Map([[url, { uri: "data:image/png;base64,aGVsbG8=", width: 40, height: 20 }]]),
      }],
    });
    expect(layout.images).toHaveLength(1);
    const blocks = layout.bubbles.flatMap(bubble => bubble.textBlocks);
    const child = blocks.find(block => block.lines.some(line => line.includes("子")))!;
    const childLines = child.lines.filter(line => line.includes("子"));
    expect(childLines.length).toBeGreaterThan(1);
    expect(childLines.every(line => line.startsWith("\u2003".repeat(depth)))).toBe(true);
    expect(child.y).toBeGreaterThan(layout.images[0]!.y + layout.images[0]!.height);
    expect(childLines.join("").match(/- /g)).toHaveLength(1);
    const text = blocks.flatMap(block => block.lines).join("");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("private-secret");
  });

  it("waits for both footer assets before allowing export", async () => {
    const gate = createConversationShareAssetGate(["character", "logo"]);
    let ready = false;
    const wait = gate.waitUntilSettled().then(() => {
      ready = true;
    });

    gate.markReady("character");
    gate.markReady("character");
    await Promise.resolve();
    expect(ready).toBe(false);

    gate.markReady("logo");
    await wait;
    expect(ready).toBe(true);
  });

  it("refuses oversized source layouts before mounting a large SVG", () => {
    expect(
      conversationShareSvgRenderSize({ height: 40_000, width: 390 }),
    ).toEqual({ height: 1, scale: 1, sourceTooLarge: true, width: 1 });
  });

  it("limits Android SVG bitmaps by physical pixels on high density screens", () => {
    const layout = { height: 6_000, width: 390 };
    const renderSize = conversationShareSvgRenderSize(layout, 3);
    expect(renderSize.sourceTooLarge).toBe(false);
    expect(renderSize.width * renderSize.height * 3 ** 2).toBeLessThanOrEqual(12_000_000);
    expect(renderSize.width).toBeLessThan(conversationShareSvgRenderSize(layout).width);
  });
});

describe("ConversationShareSvg 与聊天气泡同款渲染", () => {
  const ownUserBubble = { background: "#e8f0ff", border: "#b5c8ef" };
  const layout = buildConversationShareSvgLayout({
    allShareableIds: ["short", "own", "multi"],
    colors: { ...colors, ownUserBubble },
    messages: [
      { body: "短消息", clientId: "short", kind: "user" },
      { body: "自己发的", clientId: "own", kind: "user", ownUserBubble: true },
      { body: "第一行\n第二行", clientId: "multi", kind: "user" },
    ],
    width: 390,
  });

  it("用户气泡描边用边框色,自己的消息用气泡颜色", () => {
    const [short, own, multi] = layout.bubbles;
    expect(short).toMatchObject({ fill: colors.surfaceElevated, stroke: colors.border });
    expect(own).toMatchObject({ fill: ownUserBubble.background, stroke: ownUserBubble.border });
    expect(multi!.stroke).toBe(colors.border);
  });

  it("左右边距与消息流一致,短消息上下内边距更紧凑", () => {
    const [short, , multi] = layout.bubbles;
    expect(short!.x + short!.width).toBe(390 - 16);
    expect(short!.textBlocks[0]!.y - short!.y).toBeLessThan(
      multi!.textBlocks[0]!.y - multi!.y,
    );
  });
});

describe("ConversationShareSvg 群聊头像与发言人布局", () => {
  it("renders left avatars for other members/bots and right avatars for self, collapsing adjacent runs and restoring after gaps", () => {
    const aliceAvatar = "data:image/png;base64,abc";
    const layout = buildConversationShareSvgLayout({
      allShareableIds: ["m1", "m2", "m3", "m4", "m5"],
      colors,
      messages: [
        {
          clientId: "m1",
          kind: "assistant",
          body: "Hello from Alice",
          author: { key: "user:alice", name: "Alice", avatarUri: "https://cdn.example/alice.png", avatarText: "A" },
          images: new Map([["https://cdn.example/alice.png", { uri: aliceAvatar, width: 64, height: 64 }]]),
        },
        {
          clientId: "m2",
          kind: "assistant",
          body: "Adjacent from Alice",
          author: { key: "user:alice", name: "Alice", avatarText: "A" },
        },
        {
          clientId: "m4",
          kind: "assistant",
          body: "After gap from Alice",
          author: { key: "user:alice", name: "Alice", avatarPreset: "cindy", avatarText: "A" },
        },
        {
          clientId: "m5",
          kind: "user",
          ownUserBubble: true,
          body: "Self reply",
          author: { key: "self:me", name: "Me", avatarText: "M", isBuddy: true },
        },
      ],
      width: 390,
    });

    const marked = layout.bubbles.filter(bubble => bubble.buddyIcon);
    expect(marked).toHaveLength(1);
    expect(marked[0]!.textBlocks[0]!.lines).toEqual(["Me"]);
    expect(marked[0]!.buddyIcon!.x).toBeGreaterThan(marked[0]!.textBlocks[0]!.x);
    expect(layout.avatars).toHaveLength(3);
    expect(layout.avatars[0]).toMatchObject({ x: 16, size: 28, imageUri: aliceAvatar, text: "A" });
    expect(layout.avatars[1]).toMatchObject({ x: 16, size: 28, preset: "cindy" });
    expect(layout.avatars[2]).toMatchObject({ x: 390 - 16 - 28, size: 28, text: "M" });
    expect(layout.gaps).toHaveLength(1);
    const renderedNames = layout.bubbles.flatMap((b) =>
      b.textBlocks.filter((tb) => tb.bold).flatMap((tb) => tb.lines),
    );
    expect(renderedNames).toEqual(["Alice", "Alice", "Me"]);
    const selfNameBlock = layout.bubbles
      .flatMap((b) => b.textBlocks)
      .find((tb) => tb.bold && tb.lines[0] === "Me");
    expect(selfNameBlock?.textAnchor).toBe("end");
  });
});
