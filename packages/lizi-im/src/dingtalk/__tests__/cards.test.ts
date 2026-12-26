import { describe, expect, it } from "vitest";

import {
  aiCardParams,
  cardChoiceOptions,
  DEFAULT_DINGTALK_CARD_TEMPLATES,
  matchTextChoice,
  newOutTrackId,
  normalizeCardMarkdown,
  parseCardCallback,
  questionAnswerOf,
  questionCardParams,
  questionCardResolved,
  questionCardText,
  resolveDingTalkCardTemplates,
  textChoicePrompt,
} from "../cards.js";
import type { InteractiveCardSpec } from "../../types.js";

const SPEC: InteractiveCardSpec = {
  title: "Run command?",
  body: "Cindy wants to run `ls`.",
  buttons: [
    { id: "allow", label: "Allow", payload: { decision: "allow" } },
    { id: "deny", label: "Deny", type: "danger" },
  ],
};

describe("dingtalk card templates", () => {
  it("defaults to the server template IDs and accepts per-template overrides", () => {
    expect(DEFAULT_DINGTALK_CARD_TEMPLATES).toEqual({
      ai: "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema",
      structured: "675cde2f-f526-40cb-b828-f5b2b57b8b77.schema",
      question: "c2a6355b-9724-4f7e-9653-d33fcb3311bb.schema",
    });
    expect(resolveDingTalkCardTemplates()).toEqual(DEFAULT_DINGTALK_CARD_TEMPLATES);
    expect(resolveDingTalkCardTemplates({ question: " custom.schema ", ai: null, structured: "bad id/../x" })).toEqual({
      ai: null,
      structured: null,
      question: "custom.schema",
    });
  });

  it("builds AI card parameters as strings with the stream content key", () => {
    expect(aiCardParams("hello", "inputing")).toEqual({
      flowStatus: "2",
      msgContent: "hello",
      staticMsgContent: "",
      sys_full_json_obj: JSON.stringify({ order: ["msgContent"] }),
      config: JSON.stringify({ autoLayout: true }),
    });
    expect(aiCardParams("", "processing").flowStatus).toBe("1");
    expect(aiCardParams("", "finished").flowStatus).toBe("3");
    expect(aiCardParams("", "failed").flowStatus).toBe("5");
    expect(newOutTrackId("q")).toMatch(/^cindy_q_[0-9a-f]{32}$/);
  });
});

describe("dingtalk question cards", () => {
  it("maps buttons to index-valued checkbox options", () => {
    const options = cardChoiceOptions(SPEC);
    expect(options).toEqual([
      { value: "0", text: "Allow" },
      { value: "1", text: "Deny" },
    ]);
    const params = questionCardParams({ questionId: "q-1", title: "Run command?", desc: SPEC.body, options: options! });
    expect(params).toMatchObject({
      question_id: "q-1",
      question_title: "Run command?",
      question_desc: SPEC.body,
      card_status: "pending",
      form_btn_text: "提交",
      selected_values: "[]",
    });
    expect(JSON.parse(params.form!)).toEqual({
      fields: [{
        name: "choice",
        label: "Run command?",
        type: "CHECKBOX_GROUP",
        required: true,
        options,
      }],
    });
    expect(Object.values(params).every((value) => typeof value === "string")).toBe(true);
  });

  it("refuses cards without buttons or with more options than the template supports", () => {
    expect(cardChoiceOptions({ body: "x", buttons: [] })).toBeNull();
    const many = Array.from({ length: 31 }, (_, index) => ({ id: `b${index}`, label: `B${index}` }));
    expect(cardChoiceOptions({ body: "x", buttons: many })).toBeNull();
    expect(cardChoiceOptions({ body: "x", buttons: many.slice(0, 30) })).toHaveLength(30);
  });

  it("derives the title from the first body line and keeps overflowing bodies for a separate message", () => {
    expect(questionCardText({ body: "\n  First line\nsecond", buttons: [] })).toEqual({
      title: "First line",
      desc: "First line\nsecond",
      overflow: null,
    });
    const long = "x".repeat(2_500);
    const text = questionCardText({ title: "T", body: long, buttons: [] });
    expect(Array.from(text.desc)).toHaveLength(2_000);
    expect(text.overflow).toBe(long);
  });

  it("closes the form with a submitted or expired state", () => {
    expect(questionCardResolved("submitted", "T", "D")).toEqual({
      card_status: "submitted",
      question_title: "T",
      question_desc: "D",
      form_btn_text: "已处理",
    });
    expect(questionCardResolved("expired", "T", "D").form_btn_text).toBe("卡片已过期");
  });

  it("reads the clicker from the event envelope and the answer from private data", () => {
    const data = JSON.stringify({
      outTrackId: "cindy_q_1",
      userId: "owner-1",
      content: JSON.stringify({
        cardPrivateData: {
          actionIds: ["q-1"],
          params: { form: JSON.stringify({ choice: ["1"] }), userId: "spoofed" },
        },
      }),
    });
    const callback = parseCardCallback(data);
    expect(callback).toEqual({
      outTrackId: "cindy_q_1",
      userId: "owner-1",
      actionIds: ["q-1"],
      params: { form: JSON.stringify({ choice: ["1"] }), userId: "spoofed" },
    });
    expect(questionAnswerOf(callback!.params)).toEqual({ kind: "choice", value: "1" });
  });

  it.each([
    [{ form: { choice: { value: [{ value: 0 }] } } }, { kind: "choice", value: "0" }],
    [{ form: JSON.stringify({ choice: "2" }) }, { kind: "choice", value: "2" }],
    [{ form: JSON.stringify({ choice: ["0", "1"] }) }, { kind: "none" }],
    [{ user_cancel: "true", form: "{}" }, { kind: "cancel" }],
    [{}, { kind: "none" }],
  ])("normalizes callback answers %#", (params, expected) => {
    expect(questionAnswerOf(params as Record<string, unknown>)).toEqual(expected);
  });

  it("rejects callbacks without an outTrackId or clicker", () => {
    expect(parseCardCallback("not json")).toBeNull();
    expect(parseCardCallback({ outTrackId: "x" })).toBeNull();
    expect(parseCardCallback({ userId: "x" })).toBeNull();
  });
});

describe("dingtalk text fallback", () => {
  it("numbers the options and matches numbers or exact labels", () => {
    expect(textChoicePrompt(SPEC)).toBe(
      "**Run command?**\n\nCindy wants to run `ls`.\n\n1. Allow\n2. Deny\n\n回复序号或选项文字来选择。",
    );
    expect(matchTextChoice(SPEC, " 2 ")).toBe(1);
    expect(matchTextChoice(SPEC, "1.")).toBe(0);
    expect(matchTextChoice(SPEC, "（2）")).toBe(1);
    expect(matchTextChoice(SPEC, "allow")).toBe(0);
    expect(matchTextChoice(SPEC, "3")).toBeNull();
    expect(matchTextChoice(SPEC, "0")).toBeNull();
    expect(matchTextChoice(SPEC, "allow it")).toBeNull();
    expect(matchTextChoice(SPEC, "")).toBeNull();
    expect(matchTextChoice(SPEC, "【1】")).toBe(0);
    expect(matchTextChoice(SPEC, "[ 2 ]")).toBe(1);
    expect(matchTextChoice(SPEC, "1 )")).toBe(0);
    expect(matchTextChoice(SPEC, "2、")).toBe(1);
    expect(matchTextChoice(SPEC, "Deny。")).toBe(1);
    expect(matchTextChoice(SPEC, ")")).toBeNull();
    expect(matchTextChoice(SPEC, "(")).toBeNull();
  });

  it("handles long replies in linear time", () => {
    const started = performance.now();
    expect(matchTextChoice(SPEC, `(${" \t".repeat(50_000)}x${" ".repeat(50_000)})`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("separates plain lines for the card renderer without touching code or tables", () => {
    expect(normalizeCardMarkdown("a\nb\n- c\n- d\n```\nx\ny\n```\n| h |\n| - |\ntext")).toBe(
      "a\n\nb\n- c\n- d\n```\nx\ny\n```\n\n| h |\n| - |\n\ntext",
    );
  });
});
