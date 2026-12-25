import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chunkWecomMarkdown,
  decodeWecomLane,
  encodeWecomGroupLane,
  escapeWecomMarkdown,
} from "../codec.js";

describe("WeCom lane codec", () => {
  it("round-trips group chat ids without exposing path separators", () => {
    const lane = encodeWecomGroupLane("chat/with spaces/中文");
    expect(lane).toMatch(/^group\/[A-Za-z0-9_-]+$/);
    expect(decodeWecomLane(lane)).toEqual({
      kind: "group",
      targetId: "chat/with spaces/中文",
    });
  });

  it("treats ordinary ids as single-chat targets", () => {
    expect(decodeWecomLane("zhangsan")).toEqual({
      kind: "single",
      targetId: "zhangsan",
    });
  });

  it.each(["group/", "group/abc=", "group/abc+", "group/abc/", "group/_w"])(
    "rejects malformed group lane %s",
    (lane) => {
      expect(() => decodeWecomLane(lane)).toThrow("WECOM_GROUP_LANE_INVALID");
    },
  );
});

describe("WeCom markdown chunking", () => {
  it("keeps every chunk under the transport byte limit", () => {
    const chunks = chunkWecomMarkdown("中".repeat(20_000));
    expect(chunks.length).toBeGreaterThan(1);
    expect(
      chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 18 * 1024),
    ).toBe(true);
    expect(chunks.join("")).toBe("中".repeat(20_000));
  });

  it("normalizes an empty final response", () => {
    expect(chunkWecomMarkdown(" \r\n ")).toEqual([]);
  });

  it("preserves code fences and line boundaries in long Markdown replies", () => {
    const text = "```ts\n" + "const 中文 = '🙂';\n".repeat(1500) + "```";
    const chunks = chunkWecomMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 18 * 1024)).toBe(true);
    expect(chunks.every((chunk) => chunk.startsWith("```ts\n") && chunk.endsWith("```"))).toBe(true);
    expect(chunks.join("").match(/const 中文 = '🙂';/g)).toHaveLength(1500);
  });

  it("keeps indented code fences balanced when splitting", () => {
    const codeLines = Array.from(
      { length: 600 },
      (_, index) => `   const **value${index}** = "保持代码原样";`,
    );
    const text = [
      "1. 运行下面的脚本：",
      "",
      "   ```ts",
      ...codeLines,
      "   ```",
      "",
      "2. 完成后查看输出。",
    ].join("\n");
    const chunks = chunkWecomMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      let inCode = false;
      for (const line of chunk.split("\n")) {
        if (/^[ \t]*```/.test(line)) {
          inCode = !inCode;
          continue;
        }
        if (line.includes("const **value")) {
          expect(inCode, `code line rendered outside a fence:\n${chunk}`).toBe(true);
        }
        if (line.includes("2. 完成后查看输出。")) {
          expect(inCode, `prose rendered inside a fence:\n${chunk}`).toBe(false);
        }
      }
      expect(inCode, `chunk ends with an unclosed code fence:\n${chunk}`).toBe(false);
    }
  });

  it("keeps a top-level code fence intact when its code contains indented fences", () => {
    const text = [
      "```python",
      "def demo():",
      '    """',
      "    ```bash",
      '    echo "**hi**"',
      "    ```",
      '    """',
      ...Array.from(
        { length: 600 },
        (_, index) => `    value_${index} = "保持代码原样"`,
      ),
      "```",
      "",
      "尾段正文。",
    ].join("\n");
    const chunks = chunkWecomMarkdown(text);
    expectFencedChunks(chunks, "python", "value_", "尾段正文。");
    expect(chunks[0]!.startsWith("```python\n")).toBe(true);
  });

  it("reopens a fence indented four spaces at the top level in continuation chunks", () => {
    const text = [
      "10. 运行下面的脚本：",
      "",
      "    ```ts",
      ...Array.from(
        { length: 600 },
        (_, index) => `    const **value${index}** = "保持代码原样";`,
      ),
      "    ```",
      "",
      "11. 完成后查看输出。",
    ].join("\n");
    const chunks = chunkWecomMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.startsWith("10. 运行下面的脚本：\n\n    ```ts\n")).toBe(true);
    expectFencedChunks(chunks.slice(1), "ts", "const **value", "11. 完成后查看输出。");
    for (const chunk of chunks.slice(1)) expect(chunk.startsWith("```ts\n")).toBe(true);
  });

  it("escapes plain text before sending it through markdown", () => {
    expect(escapeWecomMarkdown("**not bold** [link](x)")).toBe(
      "\\*\\*not bold\\*\\* \\[link\\]\\(x\\)",
    );
  });
});

function expectFencedChunks(
  chunks: string[],
  lang: string,
  codeMarker: string,
  proseMarker: string,
): void {
  expect(chunks.length).toBeGreaterThan(0);
  for (const chunk of chunks) {
    let inCode = false;
    for (const line of chunk.split("\n")) {
      if (line === `\`\`\`${lang}`) {
        expect(inCode, `fence opened while already open:\n${chunk}`).toBe(false);
        inCode = true;
      } else if (line === "```") {
        expect(inCode, `fence closed while not open:\n${chunk}`).toBe(true);
        inCode = false;
      } else if (line.includes(codeMarker)) {
        expect(inCode, `code rendered outside a fence:\n${chunk}`).toBe(true);
      } else if (line.includes(proseMarker)) {
        expect(inCode, `prose rendered inside a fence:\n${chunk}`).toBe(false);
      }
    }
    expect(inCode, `chunk ends with an unclosed fence:\n${chunk}`).toBe(false);
  }
}

describe("properties from fix history (wecom codec)", () => {
  it("group lanes round-trip and only canonical encodings decode", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, unit: "grapheme" }), (chatId) => {
        expect(decodeWecomLane(encodeWecomGroupLane(chatId))).toEqual({ kind: "group", targetId: chatId });
      }),
      { seed: 0xedd, numRuns: 300 },
    );
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(..."ABQRSwxyz019_-+/=") , maxLength: 12 }), (tail) => {
        const lane = `group/${tail}`;
        let decoded: ReturnType<typeof decodeWecomLane> | null = null;
        try {
          decoded = decodeWecomLane(lane);
        } catch (err) {
          expect((err as Error).message).toBe("WECOM_GROUP_LANE_INVALID");
        }
        if (decoded) expect(encodeWecomGroupLane(decoded.targetId)).toBe(lane);
      }),
      { seed: 0xeddb, numRuns: 500 },
    );
  });

  it("chunks stay under the byte limit, keep the content and balance fences; blank sends nothing", () => {
    const line = fc
      .array(fc.constantFrom("中文", "word", "🙂", "x", "const a = 1;"), { maxLength: 8 })
      .map((ws) => ws.join(" "));
    const block = fc.oneof(
      line,
      fc.array(line, { minLength: 1, maxLength: 40 }).map((ls) => ["```ts", ...ls, "```"].join("\n")),
    );
    const doc = fc
      .tuple(fc.array(block, { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 120 }))
      .map(([blocks, repeat]) => Array.from({ length: repeat }, () => blocks.join("\n")).join("\n"));
    const fenceLine = /^```[^`\n]*$/;
    const visible = (s: string) => s.split("\n").filter((l) => !fenceLine.test(l)).join("").replace(/\s+/g, "");
    for (const blank of ["", " ", "\r\n", " \n\t "]) expect(chunkWecomMarkdown(blank)).toEqual([]);
    fc.assert(
      fc.property(doc, (text) => {
        const chunks = chunkWecomMarkdown(text);
        expect(chunks.length > 0).toBe(text.trim() !== "");
        for (const chunk of chunks) expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(18 * 1024);
        expect(visible(chunks.join("\n"))).toBe(visible(text));
        if (chunks.length > 1) {
          for (const chunk of chunks) expect(chunk.split("\n").filter((l) => fenceLine.test(l)).length % 2).toBe(0);
        }
      }),
      { seed: 0x5549, numRuns: 60 },
    );
  });
});
