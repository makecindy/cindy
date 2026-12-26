import { randomUUID } from "node:crypto";

import { tt } from "../transportText.js";
import type { InteractiveCardSpec } from "../types.js";

export interface DingTalkCardTemplates {
  ai: string | null;
  structured: string | null;
  question: string | null;
}

export const DEFAULT_DINGTALK_CARD_TEMPLATES: Readonly<DingTalkCardTemplates> = Object.freeze({
  ai: "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema",
  structured: "675cde2f-f526-40cb-b828-f5b2b57b8b77.schema",
  question: "c2a6355b-9724-4f7e-9653-d33fcb3311bb.schema",
});

const TEMPLATE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function resolveDingTalkCardTemplates(
  overrides?: Partial<DingTalkCardTemplates>,
): DingTalkCardTemplates {
  const merged = { ...DEFAULT_DINGTALK_CARD_TEMPLATES, ...overrides };
  const pick = (value: string | null | undefined): string | null => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return TEMPLATE_ID_RE.test(trimmed) ? trimmed : null;
  };
  return {
    ai: pick(merged.ai),
    structured: pick(merged.structured),
    question: pick(merged.question),
  };
}

export const AI_CARD_CONTENT_KEY = "msgContent";

const AI_CARD_STATUS = {
  processing: "1",
  inputing: "2",
  finished: "3",
  failed: "5",
} as const;

export type AiCardStatus = keyof typeof AI_CARD_STATUS;

export function aiCardParams(content: string, status: AiCardStatus): Record<string, string> {
  return {
    flowStatus: AI_CARD_STATUS[status],
    [AI_CARD_CONTENT_KEY]: content,
    staticMsgContent: "",
    sys_full_json_obj: JSON.stringify({ order: [AI_CARD_CONTENT_KEY] }),
    config: JSON.stringify({ autoLayout: true }),
  };
}

export const CHOICE_FIELD = "choice";
export const DINGTALK_CARD_MAX_OPTIONS = 30;
const MAX_TITLE_CHARS = 100;
const MAX_DESC_CHARS = 2_000;
const MAX_OPTION_CHARS = 200;

export interface ChoiceOption {
  value: string;
  text: string;
}

export type QuestionCardStatus = "pending" | "submitted" | "expired";

export function newOutTrackId(prefix: "ai" | "q" | "t"): string {
  return `cindy_${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function questionCardParams(input: {
  questionId: string;
  title: string;
  desc: string;
  options: readonly ChoiceOption[];
}): Record<string, string> {
  return {
    question_id: input.questionId,
    question_title: input.title,
    question_desc: input.desc,
    card_status: "pending",
    form_btn_text: tt("imBot.text.transport.dingtalk.formSubmit", "提交"),
    selected_text: "",
    selected_values: JSON.stringify([]),
    form: JSON.stringify({
      fields: [{
        name: CHOICE_FIELD,
        label: input.title,
        type: "CHECKBOX_GROUP",
        required: true,
        options: input.options,
      }],
    }),
  };
}

export function questionCardResolved(
  status: QuestionCardStatus,
  title: string,
  desc: string,
): Record<string, string> {
  return {
    card_status: status,
    question_title: title,
    question_desc: desc,
    form_btn_text: status === "expired"
      ? tt("imBot.text.transport.common.cardExpired", "卡片已过期")
      : tt("imBot.text.transport.dingtalk.formDone", "已处理"),
  };
}

export function questionCardExpired(): Record<string, string> {
  return {
    card_status: "expired",
    form_btn_text: tt("imBot.text.transport.common.cardExpired", "卡片已过期"),
  };
}

export interface DingTalkCardCallback {
  outTrackId: string;
  userId: string;
  params: Record<string, unknown>;
  actionIds: string[];
}

export function parseCardCallback(data: unknown): DingTalkCardCallback | null {
  const record = asRecord(parseJson(data));
  if (!record) return null;
  const outTrackId = nonEmptyString(record.outTrackId);
  const userId = nonEmptyString(record.userId);
  if (!outTrackId || !userId) return null;
  const content = asRecord(parseJson(record.content)) ?? asRecord(parseJson(record.value)) ?? {};
  const privateData = asRecord(parseJson(content.cardPrivateData))
    ?? asRecord(parseJson(record.cardPrivateData)) ?? {};
  const params = asRecord(parseJson(privateData.params)) ?? asRecord(parseJson(content.params)) ?? {};
  const actionIds = Array.isArray(privateData.actionIds)
    ? privateData.actionIds.filter((item): item is string => typeof item === "string")
    : [];
  return { outTrackId, userId, params, actionIds };
}

export type QuestionAnswer =
  | { kind: "choice"; value: string }
  | { kind: "cancel" }
  | { kind: "none" };

export function questionAnswerOf(params: Record<string, unknown>): QuestionAnswer {
  if (params.user_cancel === true || params.user_cancel === "true") return { kind: "cancel" };
  if (!Object.hasOwn(params, "form")) return { kind: "none" };
  const form = asRecord(parseJson(params.form)) ?? {};
  const raw = form[CHOICE_FIELD];
  const wrapped = asRecord(raw);
  const values = choiceValuesOf(wrapped ? wrapped.value ?? raw : raw);
  return values.length === 1 ? { kind: "choice", value: values[0]! } : { kind: "none" };
}

export function cardChoiceOptions(spec: InteractiveCardSpec): ChoiceOption[] | null {
  if (spec.buttons.length === 0 || spec.buttons.length > DINGTALK_CARD_MAX_OPTIONS) return null;
  return spec.buttons.map((button, index) => ({
    value: String(index),
    text: truncate(singleLine(button.label) || String(index + 1), MAX_OPTION_CHARS),
  }));
}

export function questionCardText(spec: InteractiveCardSpec): {
  title: string;
  desc: string;
  overflow: string | null;
} {
  const body = spec.body.trim();
  const firstLine = body.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const title = truncate(singleLine(spec.title ?? "") || singleLine(firstLine) || "Cindy", MAX_TITLE_CHARS);
  if (body.length <= MAX_DESC_CHARS) return { title, desc: body, overflow: null };
  return { title, desc: truncate(body, MAX_DESC_CHARS), overflow: body };
}

export function cardMarkdown(spec: Pick<InteractiveCardSpec, "title" | "body">): string {
  const title = spec.title?.trim();
  const body = spec.body.trim();
  return title && !body.startsWith(title) ? [`**${title}**`, body].filter(Boolean).join("\n\n") : body || title || "";
}

export function textChoicePrompt(spec: InteractiveCardSpec): string {
  const lines = [cardMarkdown(spec), ""];
  spec.buttons.forEach((button, index) => {
    lines.push(`${index + 1}. ${singleLine(button.label)}`);
  });
  lines.push("", tt("imBot.text.transport.dingtalk.choiceHint", "回复序号或选项文字来选择。"));
  return lines.join("\n").trim();
}

export function matchTextChoice(spec: InteractiveCardSpec, text: string): number | null {
  const normalized = stripChoiceMarks(singleLine(text)).toLowerCase();
  if (!normalized) return null;
  if (/^\d{1,2}$/.test(normalized)) {
    const index = Number.parseInt(normalized, 10) - 1;
    return index >= 0 && index < spec.buttons.length ? index : null;
  }
  const index = spec.buttons.findIndex((button) => singleLine(button.label).toLowerCase() === normalized);
  return index >= 0 ? index : null;
}

export function normalizeCardMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  const structural = (line: string): boolean =>
    /^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~)/.test(line) || line.trim().length === 0;
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence[0]!) && marker.length >= fence.length) fence = null;
      out.push(line);
      continue;
    }
    if (fence !== null) {
      out.push(line);
      continue;
    }
    const previous = out.length > 0 ? out[out.length - 1]! : null;
    const isTable = /^\s*\|/.test(line);
    const previousIsTable = previous !== null && /^\s*\|/.test(previous);
    if (previous !== null && previous.trim().length > 0 && isTable !== previousIsTable) out.push("");
    else if (previous !== null && !structural(previous) && !structural(line)) out.push("");
    out.push(line);
  }
  return out.join("\n");
}

function choiceValuesOf(value: unknown): string[] {
  const one = (item: unknown): string | null => {
    if (typeof item === "string") return item;
    if (typeof item === "number") return String(item);
    const record = asRecord(item);
    if (record && (typeof record.value === "string" || typeof record.value === "number")) return String(record.value);
    return null;
  };
  if (Array.isArray(value)) return value.map(one).filter((item): item is string => item !== null);
  const single = one(value);
  return single === null ? [] : [single];
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const CHOICE_OPENERS = new Set(["[", "(", "（", "【"]);
const CHOICE_CLOSERS = new Set(["]", ")", "）", "】", ".", "。", "、"]);

function stripChoiceMarks(text: string): string {
  let out = text;
  if (out.length > 0 && CHOICE_OPENERS.has(out[0]!)) out = out.slice(1).trimStart();
  if (out.length > 0 && CHOICE_CLOSERS.has(out[out.length - 1]!)) out = out.slice(0, -1).trimEnd();
  return out;
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}
