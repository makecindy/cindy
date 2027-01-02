import { Transform, type TransformCallback } from "node:stream";

import type { ResponseStreamDiagnostics } from "./types.js";

interface JsonObject {
  [key: string]: unknown;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REQUIRED_ARRAY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  reasoning: ["summary"],
  message: ["content"],
};

export function repairResponsesItemNullArrays(
  item: unknown,
): JsonObject | null {
  if (!isObject(item) || typeof item.type !== "string") return null;
  const fields = REQUIRED_ARRAY_FIELDS[item.type];
  if (!fields) return null;
  let next: JsonObject | null = null;
  for (const field of fields) {
    if (item[field] !== null) continue;
    next ??= { ...item };
    next[field] = [];
  }
  return next;
}

function repairAddedItem(item: unknown): JsonObject | null {
  if (!isObject(item) || typeof item.type !== "string") return null;
  let next = repairResponsesItemNullArrays(item);
  for (const field of REQUIRED_ARRAY_FIELDS[item.type] ?? []) {
    if (item[field] === undefined) {
      next ??= { ...item };
      next[field] = [];
    }
  }
  const field = item.type === "function_call" ? "arguments"
    : item.type === "custom_tool_call" ? "input" : null;
  if (field && item[field] === undefined) {
    next ??= { ...item };
    next[field] = "";
  }
  if (item.type === "message" && Array.isArray(item.content)) {
    let changed = false;
    const content = item.content.map((part: unknown) => {
      if (!isObject(part) || part.type !== "output_text" || part.text !== undefined) return part;
      changed = true;
      return { ...part, text: "" };
    });
    if (changed) {
      next ??= { ...item };
      next.content = content;
    }
  }
  return next;
}

function repairOutputList(output: unknown): unknown[] | null {
  if (!Array.isArray(output)) return null;
  let changed = false;
  const next = output.map((item) => {
    const repaired = repairResponsesItemNullArrays(item);
    if (!repaired) return item;
    changed = true;
    return repaired;
  });
  return changed ? next : null;
}

export function repairResponsesEventNullArrays(
  event: unknown,
): JsonObject | null {
  if (!isObject(event) || typeof event.type !== "string") return null;
  if (
    event.type === "response.output_item.added" ||
    event.type === "response.output_item.done"
  ) {
    const item = event.type === "response.output_item.added"
      ? repairAddedItem(event.item)
      : repairResponsesItemNullArrays(event.item);
    return item ? { ...event, item } : null;
  }
  if (isObject(event.response)) {
    const output = repairOutputList(event.response.output);
    return output
      ? { ...event, response: { ...event.response, output } }
      : null;
  }
  return null;
}

const MAX_PENDING_FRAME_BYTES = 16 * 1024 * 1024;

const FRAME_BOUNDARY = /\r?\n\r?\n/;

export class ResponsesNullArrayRepairTransform extends Transform {
  private readonly decoder = new TextDecoder();
  private pending = "";
  private sawOrphanText = false;
  private diagnoseOrphanText: boolean;

  constructor(diagnoseOrphanText = false) {
    super();
    this.diagnoseOrphanText = diagnoseOrphanText;
  }

  private diagnoseTerminal(event: unknown): JsonObject | null {
    if (!this.diagnoseOrphanText) return null;
    if (isObject(event) && event.type === "response.output_text.delta") {
      if (typeof event.delta === "string" && event.delta.length > 0 &&
          typeof event.item_id === "string" && event.item_id) {
        this.sawOrphanText = true;
      }
      return null;
    }
    if (isObject(event) &&
        (event.type === "response.created" || event.type === "response.in_progress")) return null;
    this.diagnoseOrphanText = false;
    if (!this.sawOrphanText || !isObject(event) || event.type !== "response.completed" ||
        !isObject(event.response) || event.response.status !== "completed" ||
        event.response.end_turn === false ||
        typeof event.response.id !== "string" || !event.response.id ||
        [event.output, event.response.output].some(
          (output) => output !== undefined && (!Array.isArray(output) || output.length > 0),
        )) return null;
    return {
      ...event,
      type: "response.incomplete",
      response: {
        ...event.response,
        status: "incomplete",
        incomplete_details: { reason: "output_text_delta_without_item" },
      },
    };
  }

  private rewriteFrame(frame: string, delimiter: string): string {
    const lines = frame.split(/\r?\n/);
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return frame + delimiter;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      this.diagnoseOrphanText = false;
      return frame + delimiter;
    }
    const diagnosis = this.diagnoseTerminal(event);
    const repaired = diagnosis ?? repairResponsesEventNullArrays(event);
    if (!repaired) return frame + delimiter;
    let firstData = true;
    if (diagnosis) frame = frame.replace(/^event:[^\r\n]*/gm, "event: response.incomplete");
    return frame.replace(/^data:[^\r\n]*/gm, () => {
      if (!firstData) return "data:";
      firstData = false;
      return `data: ${JSON.stringify(repaired)}`;
    }) + delimiter;
  }

  private drainFrames(): void {
    for (;;) {
      const match = FRAME_BOUNDARY.exec(this.pending);
      if (!match) return;
      const delimiter = match[0];
      this.push(
        this.rewriteFrame(this.pending.slice(0, match.index), delimiter),
      );
      this.pending = this.pending.slice(match.index + delimiter.length);
    }
  }

  override _transform(
    chunk: Buffer,
    _encoding: string,
    callback: TransformCallback,
  ): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    this.drainFrames();
    if (Buffer.byteLength(this.pending, "utf8") > MAX_PENDING_FRAME_BYTES) {
      this.diagnoseOrphanText = false;
      this.push(this.pending);
      this.pending = "";
    }
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.pending += this.decoder.decode();
    this.drainFrames();
    if (this.pending) this.push(this.rewriteFrame(this.pending, ""));
    this.pending = "";
    callback();
  }
}

export function createResponsesNullArrayRepairTransform(response: {
  contentType: string;
  contentEncoding: string;
  diagnoseOrphanText?: boolean;
}): Transform | null {
  const encoding = response.contentEncoding.trim().toLowerCase();
  if (encoding && encoding !== "identity") return null;
  if (
    !response.contentType.trim().toLowerCase().startsWith("text/event-stream")
  )
    return null;
  return new ResponsesNullArrayRepairTransform(response.diagnoseOrphanText);
}

export function chainResponseTransforms(
  ...stages: Array<Transform | null | undefined>
): Transform | null {
  const present = stages.filter(
    (stage): stage is Transform => stage instanceof Transform,
  );
  if (present.length === 0) return null;
  if (present.length === 1) return present[0]!;
  return new ChainedTransform(present);
}

class ChainedTransform extends Transform {
  private readonly head: Transform;
  private readonly tail: Transform;
  private readonly stages: readonly Transform[];

  constructor(stages: readonly Transform[]) {
    super();
    this.stages = stages;
    this.head = stages[0]!;
    this.tail = stages[stages.length - 1]!;
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index]!;
      stage.on("error", (error: Error) => this.destroy(error));
      const next = stages[index + 1];
      if (next) stage.pipe(next);
    }
    this.tail.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) this.tail.pause();
    });
  }

  override _read(size: number): void {
    if (this.tail.isPaused()) this.tail.resume();
    super._read(size);
  }

  responseStreamDiagnostics(): Record<string, unknown> {
    for (let index = this.stages.length - 1; index >= 0; index -= 1) {
      const stage = this.stages[index] as Partial<ResponseStreamDiagnostics>;
      if (typeof stage.responseStreamDiagnostics === "function") {
        return stage.responseStreamDiagnostics();
      }
    }
    return {};
  }

  override _transform(
    chunk: Buffer,
    _encoding: string,
    callback: TransformCallback,
  ): void {
    if (this.head.write(chunk)) callback();
    else this.head.once("drain", () => callback());
  }

  override _flush(callback: TransformCallback): void {
    this.tail.once("end", () => callback());
    this.head.end();
  }

  override _destroy(
    error: Error | null,
    callback: (error: Error | null) => void,
  ): void {
    for (const stage of this.stages) {
      if (!stage.destroyed) stage.destroy();
    }
    callback(error);
  }
}
