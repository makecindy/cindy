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

  it("escapes plain text before sending it through markdown", () => {
    expect(escapeWecomMarkdown("**not bold** [link](x)")).toBe(
      "\\*\\*not bold\\*\\* \\[link\\]\\(x\\)",
    );
  });
});

// ---------------------------------------------------------------------------
// Properties from fix history
//
// 测试价值
// - 生产入口与可观察结果：encodeWecomGroupLane / decodeWecomLane（会话 lane 编码，决定回帖发到哪个群）
//   与 chunkWecomMarkdown（企业微信出站分条）。
// - Bug／规则依据：eddbe88f9ca（非规范 base64url lane 被宽松解码成另一个群 id）、598e36e2925（#5549
//   按码点切分会切开代码块，分条不闭合围栏）、c587f10f1c1（空终稿发出占位消息）。
// - 现有覆盖缺口：上面的样例只覆盖固定 id 与固定长文本；这里断言 lane 编解码对任意 id 互逆、任意
//   group/ 串要么被拒要么是规范编码，分条对任意长文本「每段 ≤ 18 KiB、内容不丢、多段时围栏配平、
//   空白不发」。
// - 最小失败输入（revert 验证得到）：见各 it 上方注释。
// - tier：unit；纯函数，固定 seed。
// - 实测耗时：整文件定向运行 < 1.5s。
// ---------------------------------------------------------------------------

describe("properties from fix history (wecom codec)", () => {
  // Revert of eddbe88f9ca → fails: "group/AB" decodes to a target that re-encodes as "group/AA".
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

  // Revert of 598e36e2925 → fails: a long reply opening "```" is cut mid-block and a chunk
  // carries an odd number of fence lines. Revert of c587f10f1c1 → fails: " " yields a placeholder.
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
