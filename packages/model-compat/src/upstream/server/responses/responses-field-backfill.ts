import {
  replaceSseDataPayload,
  sseDataPayload,
  type SseBlockRewrite,
} from "../sse-payload-rewrite";
import { isCompactionItemType } from "../../responses/compaction";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const ITEM_ID_PREFIXES: Readonly<Record<string, string>> = {
  message: "msg_",
  reasoning: "rs_",
  function_call: "fc_",
  custom_tool_call: "ctc_",
  tool_search_call: "tsc_",
  web_search_call: "ws_",
  file_search_call: "fs_",
  code_interpreter_call: "ci_",
  computer_call: "cc_",
  image_generation_call: "ig_",
  image_gen_call: "ig_",
};

function backfillItemId(item: Record<string, unknown>, slot: ItemIdSlot): Record<string, unknown> {
  if (typeof item.id === "string" && item.id.length > 0) return item;
  const type = typeof item.type === "string" ? item.type : "";
  const prefix = Object.prototype.hasOwnProperty.call(ITEM_ID_PREFIXES, type) ? ITEM_ID_PREFIXES[type] : "item_";
  return { ...item, id: prefix + "ocx_" + (slot.kind === "index" ? String(slot.index) : "fallback_" + slot.ordinal) };
}

type ItemIdSlot = { kind: "index"; index: number } | { kind: "fallback"; ordinal: number };

let syntheticItemOrdinal = 0;
function nextSyntheticItemSlot(): ItemIdSlot {
  syntheticItemOrdinal += 1;
  return { kind: "fallback", ordinal: syntheticItemOrdinal };
}

function backfillItemStatus(item: Record<string, unknown>, inferredStatus: string): Record<string, unknown> {
  if (item.type !== "message") return item;
  if ("status" in item) return item;
  return { ...item, status: inferredStatus };
}

function backfillOutputTextPart(part: Record<string, unknown>): Record<string, unknown> {
  if (part.type !== "output_text") return part;
  if ("annotations" in part) return part;
  return { ...part, annotations: [] };
}

function backfillContentArray(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const repaired = content.map((part) => {
    if (!isPlainObject(part)) return part;
    const next = backfillOutputTextPart(part);
    if (next !== part) changed = true;
    return next;
  });
  return changed ? repaired : content;
}

function backfillOutputItem(item: unknown, slot: ItemIdSlot, inferredStatus: string): unknown {
  if (!isPlainObject(item)) return item;
  if (isCompactionItemType(item.type)) return item;
  const content = item.content;
  const repaired = backfillContentArray(content);
  const withId = backfillItemId(item, slot);
  const withStatus = backfillItemStatus(withId, inferredStatus);
  if (repaired === content && withStatus === item) return item;
  return { ...withStatus, ...(repaired === content ? {} : { content: repaired }) };
}

function backfillResponseOutput(response: unknown, inferredItemStatus: string): unknown {
  if (!isPlainObject(response)) return response;
  const output = response.output;
  if (!Array.isArray(output)) return response;
  let changed = false;
  const repaired = output.map((item, idx) => {
    if (!isPlainObject(item)) return item;
    const next = backfillOutputItem(item, { kind: "index", index: idx }, inferredItemStatus);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? { ...response, output: repaired } : response;
}

function inferredStatusForEventType(eventType: string): string {
  if (eventType === "response.output_item.added") return "in_progress";
  if (eventType === "response.output_item.done") return "completed";
  if (eventType === "response.created" || eventType === "response.in_progress") return "in_progress";
  if (eventType === "response.queued") return "in_progress";
  if (eventType === "response.incomplete" || eventType === "response.failed") return "incomplete";
  return "completed";
}

function messageStatusFromResponseStatus(status: string): string | null {
  if (status === "in_progress" || status === "completed" || status === "incomplete") return status;
  if (status === "queued") return "in_progress";
  if (status === "failed" || status === "cancelled") return "incomplete";
  return null;
}

function rewriteEvent(event: Record<string, unknown>): Record<string, unknown> {
  const type = typeof event.type === "string" ? event.type : "";
  const inferredItemStatus = inferredStatusForEventType(type);
  let next = event;
  let changed = false;

  if ((type === "response.output_item.added" || type === "response.output_item.done")
    && isPlainObject(event.item)) {
    const rawIndex = event.output_index;
    const item = typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0
      ? backfillOutputItem(event.item, { kind: "index", index: rawIndex }, inferredItemStatus)
      : backfillOutputItem(event.item, nextSyntheticItemSlot(), inferredItemStatus);
    if (item !== event.item) {
      next = { ...next, item };
      changed = true;
    }
  }

  if ((type === "response.content_part.added" || type === "response.content_part.done")
    && isPlainObject(event.part)) {
    const part = backfillOutputTextPart(event.part);
    if (part !== event.part) {
      next = { ...next, part };
      changed = true;
    }
  }

  if (isPlainObject(event.response)) {
    const responseStatus = typeof event.response.status === "string"
      ? messageStatusFromResponseStatus(event.response.status) ?? inferredItemStatus
      : inferredItemStatus;
    const response = backfillResponseOutput(event.response, responseStatus);
    if (response !== event.response) {
      next = { ...next, response };
      changed = true;
    }
  }

  return changed ? next : event;
}

export function createResponsesFieldBackfillBlockRewrite(): SseBlockRewrite {
  const rewrite: SseBlockRewrite = (block: string): readonly string[] => {
    const payload = sseDataPayload(block);
    if (payload === null) return [block];
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return [block];
    }
    if (!isPlainObject(event)) return [block];
    const rewritten = rewriteEvent(event);
    if (rewritten === event) return [block];
    return [replaceSseDataPayload(block, JSON.stringify(rewritten))];
  };
  return rewrite;
}

export function backfillResponsesFieldsJson(payload: string): string {
  let response: unknown;
  try {
    response = JSON.parse(payload);
  } catch {
    return payload;
  }
  if (!isPlainObject(response)) return payload;
  const inferredItemStatus = typeof response.status === "string"
    ? messageStatusFromResponseStatus(response.status) ?? "completed"
    : "completed";
  const repaired = backfillResponseOutput(response, inferredItemStatus);
  if (repaired === response) return payload;
  return JSON.stringify(repaired);
}
