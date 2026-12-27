import { ambiguousToolHistoryIds } from "../../providers/history.js";
import type { RecoveryRule, RequestTransform } from "./types.js";

const XAI_PASSTHROUGH_INPUT_TYPES = new Set([
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  "code_execution_call",
  "code_execution_call_output",
  "x_search_call",
  "collections_search_call",
  "shell_call",
  "shell_call_output",
  "local_shell_call",
  "local_shell_call_output",
  "computer_call",
  "computer_call_output",
  "mcp_call",
  "mcp_list_tools",
  "mcp_approval_request",
  "mcp_approval_response",
]);

const XAI_MODEL_INPUT_TYPES = new Set([
  "message",
  "function_call",
  "function_call_output",
  "reasoning",
  ...XAI_PASSTHROUGH_INPUT_TYPES,
]);

const XAI_MODEL_INPUT_RE =
  /did not match any variant of untagged enum ModelInput/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function looksLikeXaiResponsesModel(model: unknown): boolean {
  if (typeof model !== "string" || model.trim().length === 0) return false;
  const id = model.trim().toLowerCase();
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return (
    id.startsWith("xai/") || id.startsWith("x-ai/") || bare.startsWith("grok")
  );
}

export function xaiBareModelId(model: unknown): string | null {
  if (typeof model !== "string" || model.trim().length === 0) return null;
  const id = model.trim();
  return id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
}

export function supportsXaiReasoningModel(model: unknown): boolean {
  const bare = xaiBareModelId(model)?.toLowerCase();
  if (!bare) return true;
  return !(bare.startsWith("grok-code") || bare.startsWith("grok-build"));
}

function isXaiUnsupportedInputItem(
  item: unknown,
  opts: { supportsReasoning: boolean },
): boolean {
  if (!isPlainObject(item) || typeof item.type !== "string") return false;
  if (item.type === "reasoning") {
    return (
      !opts.supportsReasoning ||
      typeof item.encrypted_content !== "string" ||
      item.encrypted_content.length === 0
    );
  }
  return (
    item.type.startsWith("image_generation") ||
    item.type.startsWith("imageGeneration")
  );
}

function textFromResponsesContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isPlainObject(part)) return "";
        if (typeof part.text === "string") return part.text;
        if (typeof part.input_text === "string") return part.input_text;
        if (typeof part.output_text === "string") return part.output_text;
        return "";
      })
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (isPlainObject(value)) {
    if (typeof value.text === "string") return value.text;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function argumentsFromCustomToolInput(value: unknown): string {
  if (value == null) return "{}";

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return JSON.stringify(isPlainObject(parsed) ? parsed : { input: parsed });
    } catch {
      return JSON.stringify({ input: value });
    }
  }

  try {
    return JSON.stringify(isPlainObject(value) ? value : { input: value });
  } catch {
    return JSON.stringify({ input: String(value) });
  }
}

const COMPACTION_UNAVAILABLE_NOTE =
  "[context note] Earlier conversation history was compacted into an encrypted snapshot by the " +
  "OpenAI subscription backend and is not readable on the current model provider. Treat the " +
  "conversation from this point on as the available context; ask the user if earlier details are needed.";

function textPartTypeForRole(role: unknown): "input_text" | "output_text" {
  return role === "assistant" ? "output_text" : "input_text";
}

function callIdFrom(
  item: Record<string, unknown>,
  kind: "call" | "output" = "call",
): string {
  if (typeof item.call_id === "string" && item.call_id.length > 0)
    return item.call_id;
  if (typeof item.tool_use_id === "string" && item.tool_use_id.length > 0)
    return item.tool_use_id;
  if (typeof item.tool_call_id === "string" && item.tool_call_id.length > 0)
    return item.tool_call_id;
  if (kind === "call" && typeof item.id === "string" && item.id.length > 0) {
    return item.id;
  }
  return "";
}

function functionCallOutputFrom(
  item: Record<string, unknown>,
  output: unknown,
): { item: unknown; changed: boolean } {
  const callId = callIdFrom(item, "output");
  if (!callId) return { item: null, changed: true };
  return {
    item: {
      type: "function_call_output",
      call_id: callId,
      output: normalizeFunctionCallOutput(output),
    },
    changed: true,
  };
}

function isToolAttachment(part: unknown): boolean {
  return (
    isPlainObject(part) &&
    (part.type === "input_image" || part.type === "input_file")
  );
}

function normalizeFunctionCallOutput(output: unknown): string | unknown[] {
  if (Array.isArray(output) && output.some(isToolAttachment)) {
    const { item } = normalizeXaiInputItem({
      type: "message",
      role: "user",
      content: output,
    });
    if (
      isPlainObject(item) &&
      Array.isArray(item.content) &&
      item.content.some(isToolAttachment)
    ) {
      return item.content;
    }
  }
  return textFromResponsesContent(output);
}

function functionCallFrom(
  item: Record<string, unknown>,
  name: string,
  args: string,
): { item: unknown; changed: boolean } {
  const callId = callIdFrom(item);
  if (!callId) return { item: null, changed: true };
  const next: Record<string, unknown> = {
    type: "function_call",
    name,
    arguments: args,
    call_id: callId,
  };
  if (typeof item.id === "string") next.id = item.id;
  return { item: next, changed: true };
}

function normalizeXaiInputItem(item: unknown): {
  item: unknown;
  changed: boolean;
} {
  if (typeof item === "string") {
    return {
      item: { type: "message", role: "user", content: item },
      changed: true,
    };
  }
  if (!isPlainObject(item)) {
    return { item, changed: false };
  }

  const base: Record<string, unknown> =
    !("type" in item) && typeof item.role === "string" && "content" in item
      ? { type: "message", ...item }
      : item;
  const typedFromEasy = base !== item;
  const type = typeof base.type === "string" ? base.type : undefined;

  if (type && XAI_PASSTHROUGH_INPUT_TYPES.has(type)) {
    return { item: base, changed: typedFromEasy };
  }

  if (type === "compaction" || type === "context_compaction") {
    return {
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: COMPACTION_UNAVAILABLE_NOTE }],
      },
      changed: true,
    };
  }

  if (type === "custom_tool_call") {
    return functionCallFrom(
      base,
      typeof base.name === "string" ? base.name : "",
      argumentsFromCustomToolInput(base.input),
    );
  }

  if (type === "custom_tool_call_output" || type === "tool_result") {
    return functionCallOutputFrom(base, base.output ?? base.content);
  }

  if (type === "function" || type === "tool_call") {
    const fn = isPlainObject(base.function) ? base.function : base;
    const name =
      typeof fn.name === "string"
        ? fn.name
        : typeof base.name === "string"
          ? base.name
          : "";
    return functionCallFrom(
      base,
      name,
      argumentsFromCustomToolInput(
        fn.arguments ?? base.arguments ?? base.input,
      ),
    );
  }

  if (type === "agent_message") {
    const bodyText = textFromResponsesContent(base.content).trim();
    const author =
      typeof base.author === "string" && base.author.length > 0
        ? base.author
        : "agent";
    const text =
      bodyText.length > 0
        ? `[collab ${author}]\n${bodyText}`
        : `[collab message from ${author}; encrypted payload omitted]`;
    return {
      item: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
      changed: true,
    };
  }

  if (type === "function_call") {
    const callId = callIdFrom(base);
    if (!callId) return { item: null, changed: true };
    const normalizedArguments = argumentsFromCustomToolInput(base.arguments);
    const next: Record<string, unknown> = {
      type: "function_call",
      name: typeof base.name === "string" ? base.name : "",
      arguments: normalizedArguments,
      call_id: callId,
    };
    if (typeof base.id === "string") next.id = base.id;
    const changed =
      typedFromEasy ||
      normalizedArguments !== base.arguments ||
      typeof base.call_id !== "string" ||
      typeof base.name !== "string" ||
      "status" in base ||
      Object.keys(base).some(
        (key) => !["type", "name", "arguments", "call_id", "id"].includes(key),
      );
    return changed
      ? { item: next, changed: true }
      : { item: base, changed: false };
  }

  if (type === "function_call_output") {
    const callId = callIdFrom(base, "output");
    if (!callId) return { item: null, changed: true };
    const next: Record<string, unknown> = {
      type: "function_call_output",
      call_id: callId,
      output: normalizeFunctionCallOutput(base.output),
    };
    const changed =
      typedFromEasy ||
      next.output !== base.output ||
      typeof base.call_id !== "string" ||
      Object.keys(base).some(
        (key) => !["type", "call_id", "output"].includes(key),
      );
    return changed
      ? { item: next, changed: true }
      : { item: base, changed: false };
  }

  if (type === "reasoning") {
    const next: Record<string, unknown> = { type: "reasoning" };
    if (typeof base.id === "string" && base.id.length > 0) next.id = base.id;
    next.summary = Array.isArray(base.summary) ? base.summary : [];
    if (typeof base.encrypted_content === "string")
      next.encrypted_content = base.encrypted_content;
    const changed =
      typedFromEasy ||
      !Array.isArray(base.summary) ||
      ("id" in base && next.id !== base.id) ||
      ("encrypted_content" in base &&
        next.encrypted_content !== base.encrypted_content) ||
      Object.keys(base).some(
        (key) => !["type", "id", "summary", "encrypted_content"].includes(key),
      );
    return changed
      ? { item: next, changed: true }
      : { item: base, changed: false };
  }

  if (type === "message") {
    if (base.role === "tool" || base.role === "function") {
      return functionCallOutputFrom(base, base.content);
    }

    let changed = typedFromEasy;
    const next: Record<string, unknown> = { type: "message" };
    const role = base.role === "developer" ? "system" : base.role;
    if (role !== base.role) changed = true;
    if (typeof role === "string") next.role = role;
    if ("content" in base) next.content = base.content;
    if (typeof base.id === "string") next.id = base.id;
    for (const key of Object.keys(base)) {
      if (key === "type" || key === "role" || key === "content" || key === "id")
        continue;
      changed = true;
    }
    if (Array.isArray(next.content)) {
      const parts: unknown[] = [];
      for (const part of next.content) {
        if (typeof part === "string") {
          parts.push({ type: textPartTypeForRole(role), text: part });
          changed = true;
          continue;
        }
        if (!isPlainObject(part)) {
          changed = true;
          continue;
        }
        const partType = typeof part.type === "string" ? part.type : undefined;
        if (partType === "text") {
          parts.push({
            type: textPartTypeForRole(role),
            text: typeof part.text === "string" ? part.text : "",
          });
          changed = true;
          continue;
        }
        if (partType === "input_text" || partType === "output_text") {
          const text = typeof part.text === "string" ? part.text : "";
          const nextType = textPartTypeForRole(role);
          parts.push({ type: nextType, text });
          if (
            nextType !== partType ||
            typeof part.text !== "string" ||
            Object.keys(part).some((k) => k !== "type" && k !== "text")
          ) {
            changed = true;
          }
          continue;
        }
        if (partType === "input_image") {
          const nextPart: Record<string, unknown> = { type: "input_image" };
          if (typeof part.image_url === "string") {
            nextPart.image_url = part.image_url;
          } else if (isPlainObject(part.image_url)) {
            if (typeof part.image_url.url === "string") {
              nextPart.image_url = part.image_url.url;
            }
            if (
              !("detail" in part) &&
              typeof part.image_url.detail === "string"
            ) {
              nextPart.detail = part.image_url.detail;
            }
            changed = true;
          }
          if ("detail" in part) nextPart.detail = part.detail;
          if (typeof part.file_id === "string") nextPart.file_id = part.file_id;
          if (!("image_url" in nextPart) && !("file_id" in nextPart)) {
            changed = true;
            continue;
          }
          const allowed = ["type", "image_url", "detail", "file_id"];
          if (Object.keys(part).some((key) => !allowed.includes(key)))
            changed = true;
          parts.push(nextPart);
          continue;
        }
        if (partType === "input_file") {
          parts.push(part);
          continue;
        }
        if (partType === "refusal") {
          parts.push({
            type: textPartTypeForRole(role),
            text: typeof part.refusal === "string" ? part.refusal : "",
          });
          changed = true;
          continue;
        }
        if (typeof part.text === "string" && part.text.length > 0) {
          parts.push({
            type: textPartTypeForRole(role),
            text: part.text,
          });
          changed = true;
          continue;
        }
        if (typeof part.refusal === "string" && part.refusal.length > 0) {
          parts.push({
            type: textPartTypeForRole(role),
            text: part.refusal,
          });
          changed = true;
          continue;
        }
        changed = true;
      }
      next.content = parts;
    } else if (typeof next.content === "string") {
      if (role === "assistant") {
        next.content = [{ type: "output_text", text: next.content }];
        changed = true;
      }
    } else {
      next.content = textFromResponsesContent(next.content);
      changed = true;
    }
    return changed
      ? { item: next, changed: true }
      : { item: base, changed: false };
  }

  return {
    item: base,
    changed:
      typedFromEasy ||
      (typeof type === "string" && !XAI_MODEL_INPUT_TYPES.has(type)),
  };
}

export interface SanitizeXaiModelInputOptions {
  supportsReasoning?: boolean;
}

export interface XaiModelInputCompatOptions {
  supportsReasoningForModel?: (model: unknown) => boolean;
}

export function sanitizeXaiModelInputBody(
  body: Record<string, unknown>,
  opts: SanitizeXaiModelInputOptions = {},
): Record<string, unknown> | null {
  const supportsReasoning =
    opts.supportsReasoning ?? defaultSupportsReasoning(body.model);
  let source = body;
  let wrappedSingleItem = false;
  if (isPlainObject(body.input) && !Array.isArray(body.input)) {
    source = { ...body, input: [body.input] };
    wrappedSingleItem = true;
  }
  if (!Array.isArray(source.input)) return null;

  let changed = wrappedSingleItem;
  const input: unknown[] = [];
  let ambiguous: Set<string> | undefined;
  for (const raw of source.input) {
    if (isPlainObject(raw) && (raw.type === "custom_tool_call" || raw.type === "custom_tool_call_output")
      && typeof raw.call_id === "string") {
      ambiguous ??= ambiguousToolHistoryIds(source.input);
      if (ambiguous.has(raw.call_id)) {
        input.push(raw);
        continue;
      }
    }
    if (isXaiUnsupportedInputItem(raw, { supportsReasoning })) {
      changed = true;
      continue;
    }
    const normalized = normalizeXaiInputItem(raw);
    if (normalized.changed) changed = true;
    if (
      !isPlainObject(normalized.item) ||
      typeof normalized.item.type !== "string" ||
      !XAI_MODEL_INPUT_TYPES.has(normalized.item.type)
    ) {
      changed = true;
      continue;
    }
    input.push(normalized.item);
  }
  if (!changed) return null;
  return { ...source, input };
}

function defaultSupportsReasoning(model: unknown): boolean {
  if (!looksLikeXaiResponsesModel(model)) return false;
  return supportsXaiReasoningModel(model);
}

function resolveSupportsReasoning(
  model: unknown,
  opts: {
    supportsReasoning?: boolean;
    supportsReasoningForModel?: (model: unknown) => boolean;
  } = {},
): boolean {
  if (typeof opts.supportsReasoning === "boolean")
    return opts.supportsReasoning;
  if (opts.supportsReasoningForModel)
    return opts.supportsReasoningForModel(model);
  return defaultSupportsReasoning(model);
}

export function sanitizeXaiModelInputFromBody(
  rawBody: Buffer,
  opts: {
    supportsReasoning?: boolean;
    supportsReasoningForModel?: (model: unknown) => boolean;
  } = {},
): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const sanitized = sanitizeXaiModelInputBody(parsed, {
    supportsReasoning: resolveSupportsReasoning(parsed.model, opts),
  });
  if (!sanitized) return null;
  try {
    return Buffer.from(JSON.stringify(sanitized), "utf8");
  } catch {
    return null;
  }
}

export function createXaiModelInputSanitizeTransform(
  opts: XaiModelInputCompatOptions = {},
): RequestTransform {
  return (body) => {
    if (!isPlainObject(body) || !looksLikeXaiResponsesModel(body.model))
      return null;
    return sanitizeXaiModelInputBody(body, {
      supportsReasoning: resolveSupportsReasoning(body.model, {
        supportsReasoningForModel: opts.supportsReasoningForModel,
      }),
    });
  };
}

export function createXaiModelInputRecoveryRule(
  opts: {
    enabled?: () => boolean;
    onRetry?: (threadId: string, model: string) => void;
    threadIdHeaders?: readonly string[];
    supportsReasoningForModel?: (model: unknown) => boolean;
  } = {},
): RecoveryRule {
  return {
    id: "xai_model_input",
    enabled: opts.enabled ?? (() => true),
    matches: (text) => XAI_MODEL_INPUT_RE.test(text),
    strip: (rawBody) =>
      sanitizeXaiModelInputFromBody(rawBody, {
        supportsReasoningForModel: opts.supportsReasoningForModel,
      }),
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}
