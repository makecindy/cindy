import { Buffer } from "node:buffer";
import type { Transform } from "node:stream";

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createResponsesCustomToolFunctionAdapter, normalizeResponsesToolItemIds } from "../custom-tool-function-adapter.js";

async function collect(transform: Transform, body: string): Promise<string> {
  const chunks: Buffer[] = [];
  transform.on("data", (chunk: Buffer) => chunks.push(chunk));
  const completed = new Promise<void>((resolve, reject) => {
    transform.once("end", resolve);
    transform.once("error", reject);
  });
  transform.end(body);
  await completed;
  return Buffer.concat(chunks).toString("utf8");
}

function execRequest() {
  return {
    model: "stealth/ox-alpha",
    tools: [
      {
        type: "custom",
        name: "exec",
        description: "Run Code Mode JavaScript.",
      },
    ],
    input: [],
  };
}

describe("legacy Responses tool item ids", () => {
  /*
   * 测试价值（properties from fix history）
   * - 生产入口与可观察结果：normalizeResponsesToolItemIds（发往 Responses 上游的 input[].id）。
   * - Bug依据：6ea32d46141（legacy call_ 工具项 id 被 ctc/fc 前缀校验拒绝，#4023）、abc4e0284d0（msg_ 工具项 id，
   *   #9645）、64e865ba5aa（前缀改写把 64 字符 id 撑到 65，超出上游长度上限）。
   * - 现有覆盖缺口：下面的表驱动用例各钉一种前缀／长度；没有对任意混合历史同时验证方言前缀、长度上限、
   *   幂等与「只动工具项 id」。
   * - 最小失败输入：回退 64e865ba5aa → [{type:"custom_tool_call_output", id:"msg_"+60 字符}] 改写后 65 字符；
   *   回退 abc4e0284d0 → [{type:"function_call", id:"msg_"}] 保持 msg_ 前缀。
   * - tier：unit。实测耗时：本文件单独运行约 1s。
   */
  const DIALECT: Record<string, { own: string; foreign: string }> = {
    custom_tool_call: { own: "ctc_", foreign: "fc_" },
    custom_tool_call_output: { own: "ctco_", foreign: "fco_" },
    function_call: { own: "fc_", foreign: "ctc_" },
    function_call_output: { own: "fco_", foreign: "ctco_" },
  };
  const itemArb = fc.record({
    type: fc.constantFrom("custom_tool_call", "custom_tool_call_output", "function_call", "function_call_output",
      "message", "item_reference", "compaction", "reasoning"),
    id: fc.option(fc.tuple(
      fc.constantFrom("fc_", "ctc_", "fco_", "ctco_", "call_", "msg_", "rs_", "", "fcx"),
      // Near the 64-char wire limit too: a prefix change grows or shrinks the id by one character.
      fc.oneof(fc.stringMatching(/^[A-Za-z0-9_-]{0,8}$/), fc.stringMatching(/^[A-Za-z0-9_-]{55,70}$/)),
    ).map(([prefix, suffix]) => prefix + suffix), { nil: undefined }),
    call_id: fc.constantFrom("call_a", "call_b"),
  }).map(({ id, ...rest }) => (id === undefined ? rest : { ...rest, id }));

  it("property: tool item ids land in their own dialect within 64 chars, idempotently, touching nothing else", () => {
    fc.assert(fc.property(fc.array(itemArb, { maxLength: 8 }), (input) => {
      const original = structuredClone(input);
      const repaired = normalizeResponsesToolItemIds({ model: "m", input });
      expect(input).toEqual(original);
      const output = (repaired?.input ?? input) as Array<Record<string, unknown>>;
      expect(output).toHaveLength(input.length);
      output.forEach((item, index) => {
        const before = input[index] as Record<string, unknown>;
        const { id: idAfter, ...restAfter } = item;
        const { id: idBefore, ...restBefore } = before;
        expect(restAfter).toEqual(restBefore);
        const dialect = DIALECT[before.type as string];
        const legacy = typeof idBefore === "string" && dialect
          && [dialect.foreign, "call_", "msg_"].find((prefix) => idBefore.startsWith(prefix));
        if (!legacy) {
          expect(idAfter).toBe(idBefore);
          return;
        }
        const rewritten = dialect.own + (idBefore as string).slice(legacy.length);
        expect(String(idAfter).startsWith(dialect.own)).toBe(true);
        expect(String(idAfter).length).toBeLessThanOrEqual(64);
        if (rewritten.length <= 64) expect(idAfter).toBe(rewritten);
      });
      expect(normalizeResponsesToolItemIds({ model: "m", input: output })).toBeNull();
    }), { seed: 0x5e04, numRuns: 400 });
  });

  // #9645: saved msg_ tool items must replay without changing history or invocation pairing.
  // Unit: the public wire normalizer lacked this prefix; ordinary message/reference IDs stay opaque.
  it("repairs message-prefixed tool history while preserving payloads and call_id pairing", () => {
    const body = { input: [
      { type: "custom_tool_call", id: "msg_custom", call_id: "call_custom", name: "exec", input: "msg_literal" },
      { type: "custom_tool_call_output", id: "msg_result", call_id: "call_custom", output: [{ type: "input_text", text: "msg_literal" }] },
      { type: "function_call", id: "msg_function", call_id: "call_function", name: "read_file", arguments: "{}" },
      { type: "function_call_output", id: "msg_function_result", call_id: "call_function", output: "ok" },
      { type: "message", id: "msg_message", content: "unchanged" },
      { type: "item_reference", id: "msg_reference" },
      { type: "compaction", id: "msg_compaction", encrypted_content: "unchanged" },
    ] };
    const original = structuredClone(body);
    const repaired = normalizeResponsesToolItemIds(body)!;
    const items = repaired.input as typeof body.input;
    expect(items).toEqual(original.input.map((item, index) => ({
      ...item,
      id: ["ctc_custom", "ctco_result", "fc_function", "fco_function_result"][index] ?? item.id,
    })));
    expect(items[1]!.output).toBe(body.input[1]!.output);
    expect(body).toEqual(original);
    expect(normalizeResponsesToolItemIds(repaired)).toBeNull();
  });

  // #11371 review: a 64-character msg_ output expands to 65 after ctco_ repair.
  // Unit: previous short-ID matrices missed the upstream length limit; suffixes must not collide.
  it.each([63, 64, 80])("keeps rewritten tool IDs within the wire limit (legacy length %s)", (length) => {
    const types = ["custom_tool_call", "custom_tool_call_output", "function_call", "function_call_output"];
    const input = types.flatMap(type => ["a", "b"].map(tail => ({
      type, id: `msg_${"x".repeat(length - 5)}${tail}`, call_id: "call_pair", output: "unchanged",
    })));
    const original = structuredClone(input);
    const body = normalizeResponsesToolItemIds({ input })!;
    const items = body.input as typeof input;
    for (const [index, item] of items.entries()) {
      expect(item.id).toMatch(new RegExp(`^${["ctc_", "ctco_", "fc_", "fco_"][Math.floor(index / 2)]}`));
      expect(item.id.length).toBeLessThanOrEqual(64);
      expect(item.call_id).toBe("call_pair");
      expect(item.output).toBe("unchanged");
    }
    expect(new Set(items.map(item => item.id)).size).toBe(items.length);
    expect(normalizeResponsesToolItemIds({ input })).toEqual(body);
    expect(normalizeResponsesToolItemIds(body)).toBeNull();
    expect(input).toEqual(original);
  });

  it("repairs tool-less compact history without changing invocation ids, payloads or opaque items", () => {
    const body = { model: "gpt-6", input: [
      { type: "custom_tool_call", id: "fc_old", call_id: "fc_invocation", name: "exec", input: "fc_literal" },
      { type: "custom_tool_call_output", id: "fco_old", call_id: "fc_invocation", output: [{ type: "input_text", text: "fc_literal" }] },
      { type: "function_call", id: "ctc_old2", call_id: "ctc_invocation", arguments: "{}" },
      { type: "function_call_output", id: "ctco_old2", call_id: "ctc_invocation", output: "ok" },
      { type: "item_reference", id: "fc_old" },
      { type: "compaction", id: "fc_opaque", encrypted_content: "unchanged" },
      { type: "message", id: "fc_message", content: "unchanged" },
      { type: "custom_tool_call", id: "opaque_provider", call_id: "opaque" },
      { type: "custom_tool_call", call_id: "legacy" },
      { type: "function_call", id: "fc_valid", call_id: "valid" },
    ] };
    const original = structuredClone(body);
    const repaired = normalizeResponsesToolItemIds(body)!;
    const items = repaired.input as typeof body.input;
    expect(items.map(item => item.id)).toEqual([
      "ctc_old", "ctco_old", "fc_old2", "fco_old2", "fc_old", "fc_opaque", "fc_message",
      "opaque_provider", undefined, "fc_valid",
    ]);
    expect(items[0]).toEqual({ ...body.input[0], id: "ctc_old" });
    expect(items[1]).toEqual({ ...body.input[1], id: "ctco_old" });
    expect(items[1]!.output).toBe(body.input[1]!.output);
    expect(body).toEqual(original);
    expect(normalizeResponsesToolItemIds(repaired)).toBeNull();
    expect(normalizeResponsesToolItemIds({ input: "hello" })).toBeNull();
  });
});

describe("legacy call_ tool item ids (issue #4023)", () => {
  it("rewrites call_ item ids to the dialect of the item type and keeps call_id pairing", () => {
    const body = { input: [
      { type: "custom_tool_call", id: "call_00_nRi4LX3KqCkex4kDJqBo0978", call_id: "call_00_nRi4LX3KqCkex4kDJqBo0978", name: "exec", input: "x" },
      { type: "custom_tool_call_output", id: "call_00_nRi4LX3KqCkex4kDJqBo0978", call_id: "call_00_nRi4LX3KqCkex4kDJqBo0978", output: "ok" },
      { type: "function_call", id: "call_fn", call_id: "call_fn", name: "read_file", arguments: "{}" },
      { type: "function_call_output", id: "call_fn", call_id: "call_fn", output: "{}" },
      // Not a tool item: a legacy-looking id elsewhere stays opaque.
      { type: "message", id: "call_message", content: "unchanged" },
      { type: "item_reference", id: "call_ref" },
    ] };
    const original = structuredClone(body);
    const repaired = normalizeResponsesToolItemIds(body)!;
    const items = repaired.input as typeof body.input;
    expect(items.map(item => item.id)).toEqual([
      "ctc_00_nRi4LX3KqCkex4kDJqBo0978", "ctco_00_nRi4LX3KqCkex4kDJqBo0978", "fc_fn", "fco_fn", "call_message", "call_ref",
    ]);
    expect(items.map(item => (item as { call_id?: string }).call_id)).toEqual(
      original.input.map(item => (item as { call_id?: string }).call_id),
    );
    expect(items[0]!.input).toBe("x");
    expect(items[1]!.output).toBe("ok");
    expect(body).toEqual(original);
    expect(normalizeResponsesToolItemIds(repaired)).toBeNull();
  });
});

describe("Responses custom-tool function adapter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true].flatMap(sse => ["fc", "msg", "call"].flatMap(prefix =>
    [false, true].map(longIds => ({ sse, prefix, longIds })),
  )))(
    "keeps $prefix response ids consistent across parallel calls and final output (SSE=$sse, long=$longIds)", async ({ sse, prefix, longIds }) => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    adapter.adaptRequest(execRequest(), 1);
    const calls = ["a", "b"].map(key => ({
      type: "function_call", id: `${prefix}_${longIds ? "x".repeat(80) : ""}${key}`, call_id: `call_${key}`, name: "exec",
      arguments: JSON.stringify({ input: `text("你好 ${key}")` }),
    }));
    const unrelated = { type: "function_call", id: "fc_other", call_id: "call_other", name: "read_file", arguments: "{}" };
    const final = { type: "response.completed", response: { output: [...calls, unrelated] } };
    const events = [
      ...calls.map((item, output_index) => ({ type: "response.output_item.added", output_index, item: { ...item, arguments: "" } })),
      { type: "response.output_item.added", output_index: 2, item: unrelated },
      { type: "response.function_call_arguments.done", output_index: 2, item_id: unrelated.id, arguments: "{}" },
      ...[1, 0].flatMap(output_index => {
        const item = calls[output_index]!;
        return [
          { type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: item.arguments },
          { type: "response.function_call_arguments.done", output_index, item_id: item.id, arguments: item.arguments },
          { type: "response.output_item.done", output_index, item },
        ];
      }),
      final,
    ];
    const transform = adapter.createResponseTransform(1, { contentType: sse ? "text/event-stream" : "application/json", contentEncoding: "" })!;
    const body = sse ? events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify(final.response);
    const chunks: Buffer[] = [];
    transform.on("data", chunk => chunks.push(Buffer.from(chunk)));
    const completed = new Promise<void>((resolve, reject) => { transform.on("end", resolve); transform.on("error", reject); });
    // Exercise split framing and multi-byte text while two calls are in flight.
    const bytes = Buffer.from(body);
    for (let offset = 0; offset < bytes.length; offset += 7) transform.write(bytes.subarray(offset, offset + 7));
    transform.end();
    await completed;
    const output = Buffer.concat(chunks).toString("utf8");
    const rewritten = sse ? output.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))) : [];
    const response = sse ? rewritten.at(-1).response : JSON.parse(output);
    expect(response.output).toEqual([
      ...calls.map((call, index) => ({ type: "custom_tool_call", id: longIds ? expect.stringMatching(/^ctc_[a-f0-9]{60}$/) : index ? "ctc_b" : "ctc_a", call_id: call.call_id, name: "exec", input: JSON.parse(call.arguments).input })),
      unrelated,
    ]);
    if (sse) {
      expect(rewritten.filter(event => event.type === "response.custom_tool_call_input.done").map(event => event.item_id)).toEqual([response.output[1].id, response.output[0].id]);
      for (const event of rewritten) {
        if (event.output_index === 0 || event.output_index === 1) {
          const expected = response.output[event.output_index].id;
          if (event.item) expect(event.item.id).toBe(expected);
          if (event.item_id) expect(event.item_id).toBe(expected);
        }
      }
      expect(rewritten).toContainEqual(events[3]);
    }
    const compactBody = { model: "gpt-6", input: response.output };
    expect(normalizeResponsesToolItemIds(compactBody)).toBeNull();
    const adapted = adapter.adaptRequest({ ...execRequest(), input: response.output }, 2) as { input: Array<{ id: string; call_id: string }> };
    expect(new Set(response.output.map((item: { id: string }) => item.id)).size).toBe(3);
    expect(adapted.input.map(item => item.id)).toEqual(
      response.output.map((item: { id: string }) => item.id.replace(/^ctc_/, "fc_")),
    );
    expect(adapted.input.map(item => item.call_id)).toEqual(["call_a", "call_b", "call_other"]);
  });

  it("flips dialect-coupled item id prefixes and drops ids in neither dialect", () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const adapted = adapter.adaptRequest(
      {
        ...execRequest(),
        input: [
          // Both ids minted by Codex: the rollout was produced against a custom-tool upstream.
          { type: "custom_tool_call", id: "ctc_01", call_id: "a", name: "exec", input: "1" },
          { type: "custom_tool_call_output", id: "ctco_01", call_id: "a", output: "ok" },
          // The steady state on a function-only upstream: it minted the call id, Codex the output id.
          { type: "custom_tool_call", id: "fc_upstream", call_id: "b", name: "exec", input: "2" },
          { type: "custom_tool_call_output", id: "ctco_02", call_id: "b", output: "ok" },
          // Neither dialect: an upstream scheme we cannot vouch for, and a future Codex prefix.
          { type: "custom_tool_call", id: "weird_xyz", call_id: "c", name: "exec", input: "3" },
          { type: "custom_tool_call_output", id: "lsh_future", call_id: "c", output: "ok" },
        ],
      },
      1,
    ) as Record<string, unknown>;

    const input = adapted.input as Array<Record<string, unknown>>;
    expect(input.map((item) => [item.type, item.id])).toEqual([
      ["function_call", "fc_01"],
      ["function_call_output", "fco_01"],
      ["function_call", "fc_upstream"],
      ["function_call_output", "fco_02"],
      ["function_call", undefined],
      ["function_call_output", undefined],
    ]);
    expect(input[4]).not.toHaveProperty("id");
    expect(input[5]).not.toHaveProperty("id");
    expect(input[1]).toMatchObject({ call_id: "a", output: "ok" });
  });

  it("keeps Codex 0.145 replay items without ids compatible with the function dialect", () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const adapted = adapter.adaptRequest(
      {
        ...execRequest(),
        input: [
          { type: "custom_tool_call", call_id: "legacy-call", name: "exec", input: "1" },
          { type: "custom_tool_call_output", call_id: "legacy-call", output: "ok" },
        ],
      },
      1,
    ) as Record<string, unknown>;

    expect(adapted.input).toEqual([
      {
        type: "function_call",
        call_id: "legacy-call",
        name: "exec",
        arguments: JSON.stringify({ input: "1" }),
      },
      { type: "function_call_output", call_id: "legacy-call", output: "ok" },
    ]);
  });

  it("rewrites only the id of a real Code Mode output payload", () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    // Captured verbatim from codex 0.152.1 with `[features.code_mode] enabled = true`. Code Mode
    // outputs are content blocks rather than a string, so the exhaustive toEqual below is the
    // assertion that the dialect flip forwards the payload untouched.
    const output = [
      { type: "input_text", text: "Script failed\nWall time 0.0 seconds\nOutput:\n" },
      { type: "input_text", text: "Script error:\nSyntaxError: Unexpected identifier 'hi'" },
    ];
    const adapted = adapter.adaptRequest(
      {
        ...execRequest(),
        input: [
          {
            type: "custom_tool_call",
            id: "ctc_mockupstream1",
            call_id: "call_mock1",
            name: "exec",
            input: "echo hi",
          },
          {
            type: "custom_tool_call_output",
            id: "ctco_01a05fbd-4e2a-7c93-9931-1591666b42bb",
            call_id: "call_mock1",
            output,
          },
        ],
      },
      1,
    ) as Record<string, unknown>;

    const input = adapted.input as Array<Record<string, unknown>>;
    expect(input[1]).toEqual({
      type: "function_call_output",
      id: "fco_01a05fbd-4e2a-7c93-9931-1591666b42bb",
      call_id: "call_mock1",
      output,
    });
    expect(input[0]).toMatchObject({
      type: "function_call",
      id: "fc_mockupstream1",
      call_id: "call_mock1",
    });
  });

  it("round-trips collision-safe names, tool choice, history, and parallel SSE calls", async () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const adapted = adapter.adaptRequest(
      {
        model: "stealth/ox-alpha",
        parallel_tool_calls: true,
        tools: [
          {
            type: "function",
            name: "exec",
            description: "An unrelated function.",
            parameters: { type: "object" },
          },
          {
            type: "custom",
            name: "exec",
            description: "Run Code Mode JavaScript.",
          },
          {
            type: "function",
            name: "read_file",
            parameters: { type: "object" },
          },
        ],
        tool_choice: { type: "custom", name: "exec" },
        input: [
          {
            type: "custom_tool_call",
            call_id: "old-call",
            name: "exec",
            input: 'text("old")',
          },
          {
            type: "custom_tool_call_output",
            call_id: "old-call",
            output: "old result",
          },
        ],
      },
      1,
    ) as Record<string, unknown>;

    const tools = adapted.tools as Array<Record<string, unknown>>;
    const execFunction = tools.find((tool) => {
      const parameters = tool.parameters as { required?: string[] } | undefined;
      return (
        tool.type === "function" && parameters?.required?.includes("input")
      );
    });
    expect(execFunction?.name).toEqual(expect.stringMatching(/^exec__/));
    expect(tools).toContainEqual(
      expect.objectContaining({ type: "function", name: "exec" }),
    );
    expect(tools).toContainEqual(
      expect.objectContaining({ type: "function", name: "read_file" }),
    );
    expect(adapted.parallel_tool_calls).toBe(true);
    expect(adapted.tool_choice).toEqual({
      type: "function",
      name: execFunction?.name,
    });
    expect(adapted.input).toEqual([
      expect.objectContaining({
        type: "function_call",
        call_id: "old-call",
        name: execFunction?.name,
        arguments: '{"input":"text(\\"old\\")"}',
      }),
      {
        type: "function_call_output",
        call_id: "old-call",
        output: "old result",
      },
    ]);

    const responseTransform = adapter.createResponseTransform(1, {
      contentType: "text/event-stream; charset=utf-8",
      contentEncoding: "",
    });
    expect(responseTransform).not.toBeNull();
    const functionName = execFunction?.name as string;
    const output = await collect(
      responseTransform!,
      [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            name: functionName,
            call_id: "call-1",
            arguments: "",
          },
        },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: {
            type: "function_call",
            name: functionName,
            call_id: "call-2",
            arguments: "",
          },
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 1,
          delta: '{"input":"text(\\"two\\")"}',
        },
        {
          type: "response.function_call_arguments.done",
          output_index: 1,
          arguments: '{"input":"text(\\"two\\")"}',
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            name: functionName,
            call_id: "call-2",
            arguments: '{"input":"text(\\"two\\")"}',
          },
        },
        {
          type: "response.function_call_arguments.done",
          output_index: 0,
          arguments: '{"input":"text(\\"one\\")"}',
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            name: functionName,
            call_id: "call-1",
            arguments: '{"input":"text(\\"one\\")"}',
          },
        },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(""),
    );
    const events = output
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);

    expect(
      events.filter((event) => event.type === "response.output_item.done"),
    ).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-2",
          input: 'text("two")',
        }),
      }),
      expect.objectContaining({
        item: expect.objectContaining({
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-1",
          input: 'text("one")',
        }),
      }),
    ]);
  });

  it("keeps namespaced same-name custom tool history untouched", () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const namespacedHistory = [
      {
        type: "custom_tool_call",
        call_id: "plugin-exec-call",
        namespace: "plugin",
        name: "exec",
        input: "plugin input",
      },
      {
        type: "custom_tool_call_output",
        call_id: "plugin-exec-call",
        output: "plugin output",
      },
    ];

    const adapted = adapter.adaptRequest(
      {
        ...execRequest(),
        tools: [
          ...execRequest().tools,
          {
            type: "namespace",
            name: "plugin",
            tools: [{ type: "custom", name: "exec" }],
          },
        ],
        input: namespacedHistory,
      },
      7,
    ) as Record<string, unknown>;

    expect(adapted.input).toEqual(namespacedHistory);
  });

  // Fingerprint 5f6758cf87bdd605, unit: a function-only upstream answered the adapted
  // `exec` call with arguments that are not a `{input:string}` envelope. The proxy used to
  // fail the whole stream after ~150KB of output, forcing Codex to resample the turn. Hand the
  // raw arguments to the custom tool like the bridge and upstream repair do, so the tool handles
  // them in the same turn, and record only their shape.
  const secret = "SECRET_PAYLOAD";
  it.each([false, true].flatMap(sse => [
    { label: "object input", args: `{"input":{"code":"text('${secret}')"}}`, input: null, warn: { shape: "non-string-input", fieldCount: 1, fields: ["input:object(1)"] } },
    { label: "missing input", args: `{"patch":"*** ${secret}","n":2}`, input: null, warn: { shape: "missing-input", fieldCount: 2, fields: ["patch:string(18)", "<redacted>:number"] } },
    { label: "model-text key", args: `{"${secret}":[1,2],"${secret} key":{}}`, input: null, warn: { shape: "missing-input", fieldCount: 2, fields: ["<redacted>:array(2)", "<redacted>:object(0)"] } },
    { label: "JSON array", args: `["${secret}"]`, input: null, warn: { shape: "json-array" } },
    { label: "non-JSON text", args: `text("${secret}")`, input: null, warn: { shape: "non-json" } },
    { label: "empty arguments", args: "", input: "", warn: { shape: "empty" } },
    { label: "string input", args: `{"input":"text(\\"${secret}\\")"}`, input: `text("${secret}")`, warn: null },
  ].map(testCase => ({ ...testCase, sse }))))(
    "restores $label arguments as custom tool input without failing the response (SSE=$sse)", async ({ args, input, warn, sse }) => {
    const logger = { warn: vi.fn() };
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"], { logger });
    const functionName = (adapter.adaptRequest(execRequest(), 11) as { tools: Array<{ name: string }> }).tools[0]!.name;
    const item = { type: "function_call", id: "fc_bad", call_id: "call_bad", name: functionName, arguments: args };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      ...(args ? [{ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: args }] : []),
      { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: args },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { output: [item] } },
    ];
    const transform = adapter.createResponseTransform(11, { contentType: sse ? "text/event-stream" : "application/json", contentEncoding: "" })!;
    const output = await collect(transform, sse
      ? events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
      : JSON.stringify({ output: [item] }));

    const expectedInput = input ?? args;
    const restored = { type: "custom_tool_call", id: "ctc_bad", call_id: "call_bad", name: "exec", input: expectedInput };
    if (sse) {
      const rewritten = output.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      expect(rewritten.map(event => event.type)).toEqual([
        "response.output_item.added",
        "response.custom_tool_call_input.delta",
        "response.custom_tool_call_input.done",
        "response.output_item.done",
        "response.completed",
      ]);
      expect(rewritten[1]).toEqual({ type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_bad", delta: expectedInput });
      expect(rewritten[2]).toEqual({ type: "response.custom_tool_call_input.done", output_index: 0, item_id: "ctc_bad", input: expectedInput });
      expect(rewritten[3].item).toEqual(restored);
      expect(rewritten[4].response.output).toEqual([restored]);
    } else {
      expect(JSON.parse(output).output).toEqual([restored]);
    }

    if (!warn) {
      expect(logger.warn).not.toHaveBeenCalled();
      return;
    }
    // One diagnostic per call even though SSE restores it from three events.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/custom tool call arguments/),
      { reqId: 11, tool: "exec", argumentsLength: args.length, ...warn },
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret);
  });

  // #15835 review, unit: output_item.done can carry calls that never became active, so neither
  // the active-call limit nor the argument budget bounds them. Diagnostics stop at the same
  // per-response limit with one summary, while every call is still restored. The logger is an
  // exported option, so a method that depends on its receiver must keep working.
  it("bounds malformed-call diagnostics per response", async () => {
    class RecordingLogger {
      readonly entries: Array<[string, Record<string, unknown> | undefined]> = [];
      warn(msg: string, meta?: Record<string, unknown>): void {
        this.entries.push([msg, meta]);
      }
    }
    const logger = new RecordingLogger();
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"], { logger });
    const functionName = (adapter.adaptRequest(execRequest(), 13) as { tools: Array<{ name: string }> }).tools[0]!.name;
    const calls = Array.from({ length: 300 }, (_, index) => ({
      type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: functionName, arguments: "{}",
    }));
    const transform = adapter.createResponseTransform(13, { contentType: "text/event-stream", contentEncoding: "" })!;
    const output = await collect(transform, calls.map((item, output_index) => (
      `data: ${JSON.stringify({ type: "response.output_item.done", output_index, item })}\n\n`
    )).join(""));

    const items = output.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)).item);
    expect(items).toHaveLength(300);
    expect(items.every(item => item.type === "custom_tool_call" && item.input === "{}")).toBe(true);
    expect(logger.entries).toHaveLength(257);
    expect(logger.entries.at(-1)).toEqual([expect.stringMatching(/limit/), { reqId: 13, limit: 256 }]);
  });

  it("restores a JSON function call without arguments as empty custom tool input", async () => {
    const logger = { warn: vi.fn() };
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"], { logger });
    const functionName = (adapter.adaptRequest(execRequest(), 12) as { tools: Array<{ name: string }> }).tools[0]!.name;
    const transform = adapter.createResponseTransform(12, { contentType: "application/json", contentEncoding: "" })!;
    const output = await collect(transform, JSON.stringify({
      output: [{ type: "function_call", id: "fc_none", call_id: "call_none", name: functionName }],
    }));

    expect(JSON.parse(output).output).toEqual([
      { type: "custom_tool_call", id: "ctc_none", call_id: "call_none", name: "exec", input: "" },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { reqId: 12, tool: "exec", shape: "missing-arguments" });
  });

  it("restores adapted function calls in a JSON response", async () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const adapted = adapter.adaptRequest(execRequest(), 2) as {
      tools: Array<{ name: string }>;
    };
    const functionName = adapted.tools[0]!.name;
    const responseTransform = adapter.createResponseTransform(2, {
      contentType: "application/json",
      contentEncoding: "identity",
    });

    const output = await collect(
      responseTransform!,
      JSON.stringify({
        id: "response-1",
        output: [
          {
            type: "function_call",
            name: functionName,
            call_id: "call-json",
            arguments: '{"input":"text(\\"json\\")"}',
          },
        ],
      }),
    );
    expect(JSON.parse(output)).toMatchObject({
      output: [
        {
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-json",
          input: 'text("json")',
        },
      ],
    });
  });

  it("fails explicitly instead of discarding live request mappings at the capacity limit", () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    for (let requestId = 1; requestId <= 256; requestId += 1) {
      expect(adapter.adaptRequest(execRequest(), requestId)).not.toBeNull();
    }

    expect(() => adapter.adaptRequest(execRequest(), 257)).toThrow(
      /too many in-flight custom tool requests/i,
    );
    expect(
      adapter.createResponseTransform(1, {
        contentType: "text/event-stream",
        contentEncoding: "",
      }),
    ).not.toBeNull();
    expect(
      adapter.createResponseTransform(256, {
        contentType: "application/json",
        contentEncoding: "",
      }),
    ).not.toBeNull();
  });

  it("releases settled request mappings before the timeout", () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    for (let requestId = 1; requestId <= 256; requestId += 1) {
      expect(adapter.adaptRequest(execRequest(), requestId)).not.toBeNull();
      adapter.releaseResponse(requestId);
    }

    expect(adapter.adaptRequest(execRequest(), 257)).not.toBeNull();
    expect(
      adapter.createResponseTransform(257, {
        contentType: "application/json",
        contentEncoding: "",
      }),
    ).not.toBeNull();
  });

  it("bounds incomplete parallel response calls", async () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const adapted = adapter.adaptRequest(execRequest(), 5) as {
      tools: Array<{ name: string }>;
    };
    const functionName = adapted.tools[0]!.name;
    const responseTransform = adapter.createResponseTransform(5, {
      contentType: "text/event-stream",
      contentEncoding: "",
    });
    const frames = Array.from({ length: 257 }, (_, outputIndex) => (
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: outputIndex,
        item: {
          type: "function_call",
          name: functionName,
          call_id: `call-${outputIndex}`,
          arguments: "",
        },
      })}\n\n`
    )).join("");

    await expect(collect(responseTransform!, frames)).rejects.toThrow(
      /too many active calls/i,
    );
  });

  it("bounds accumulated response call arguments", async () => {
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    const adapted = adapter.adaptRequest(execRequest(), 6) as {
      tools: Array<{ name: string }>;
    };
    const functionName = adapted.tools[0]!.name;
    const responseTransform = adapter.createResponseTransform(6, {
      contentType: "text/event-stream",
      contentEncoding: "",
    });
    const frames = [
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: {
          type: "function_call",
          name: functionName,
          call_id: "call-0",
          arguments: "",
        },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: "x".repeat(16 * 1024 * 1024 + 1),
      })}\n\n`,
    ].join("");

    await expect(collect(responseTransform!, frames)).rejects.toThrow(
      /arguments exceed the 16 MiB limit/i,
    );
  });

  it("keeps live mappings beyond five minutes instead of expiring them by wall clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T00:00:00Z"));
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    for (let requestId = 1; requestId <= 255; requestId += 1) {
      adapter.adaptRequest(execRequest(), requestId);
    }

    vi.advanceTimersByTime(6 * 60 * 1000);
    adapter.adaptRequest(execRequest(), 256);

    expect(
      adapter.createResponseTransform(1, {
        contentType: "application/json",
        contentEncoding: "",
      }),
    ).not.toBeNull();
    expect(
      adapter.createResponseTransform(256, {
        contentType: "application/json",
        contentEncoding: "",
      }),
    ).not.toBeNull();
  });

  it("reclaims mappings only after the proxy socket timeout has elapsed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T00:00:00Z"));
    const adapter = createResponsesCustomToolFunctionAdapter(["exec"]);
    for (let requestId = 1; requestId <= 255; requestId += 1) {
      adapter.adaptRequest(execRequest(), requestId);
    }

    vi.advanceTimersByTime(16 * 60 * 1000);
    adapter.adaptRequest(execRequest(), 256);
    for (let requestId = 257; requestId <= 511; requestId += 1) {
      adapter.adaptRequest(execRequest(), requestId);
    }

    expect(
      adapter.createResponseTransform(1, {
        contentType: "application/json",
        contentEncoding: "",
      }),
    ).toBeNull();
    expect(
      adapter.createResponseTransform(256, {
        contentType: "application/json",
        contentEncoding: "",
      }),
    ).not.toBeNull();
  });

  it("rejects compressed or unknown response formats rather than translating unsafely", () => {
    const compressed = createResponsesCustomToolFunctionAdapter(["exec"]);
    compressed.adaptRequest(execRequest(), 3);
    expect(() =>
      compressed.createResponseTransform(3, {
        contentType: "application/json",
        contentEncoding: "gzip",
      }),
    ).toThrow(/compressed custom tool responses/i);

    const unknown = createResponsesCustomToolFunctionAdapter(["exec"]);
    unknown.adaptRequest(execRequest(), 4);
    expect(() =>
      unknown.createResponseTransform(4, {
        contentType: "text/plain",
        contentEncoding: "",
      }),
    ).toThrow(/unsupported content type/i);
  });
});
