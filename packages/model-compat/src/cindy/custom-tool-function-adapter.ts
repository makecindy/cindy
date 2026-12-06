import { Buffer } from 'node:buffer';
import { Transform, type TransformCallback } from 'node:stream';
import { TextDecoder } from 'node:util';

import { unwrapFreeformToolInput } from '../upstream/responses/apply-patch-envelope.js';
import { shortenResponsesItemId } from './proxy/transform.js';
import { ChatBridgeToolContext, type ChatBridgeToolSpec } from './tool-context.js';
import type { ChatBridgeLogger, ResponsesRequest } from './types.js';

const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 256;
const MAX_ACTIVE_RESPONSE_CALLS = 256;
const MAX_RESPONSE_ARGUMENT_BYTES = 16 * 1024 * 1024;
// The desktop proxy's upstream socket timeout is ten minutes. Keep mappings strictly longer so
// no request that can still be live is evicted, while failed/cancelled requests are eventually
// reclaimed instead of exhausting the bounded map for the rest of the process lifetime.
const PENDING_REQUEST_TTL_MS = 15 * 60 * 1000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function customToolName(tool: unknown): string | null {
  if (typeof tool === 'string') return tool;
  return isObject(tool) && tool.type === 'custom' && typeof tool.name === 'string'
    ? tool.name
    : null;
}

function stringifyInput(value: unknown): string {
  if (typeof value === 'string') return value;
  const serialized = JSON.stringify(value ?? '');
  if (serialized === undefined) throw new Error('custom tool input is not JSON-serializable');
  return serialized;
}

const MAX_DIAGNOSTIC_FIELDS = 8;
const MAX_DIAGNOSTIC_CALL_ID_LENGTH = 256;
// Field names are model text and may themselves carry user data, so only names that describe
// where a model put its tool input are logged verbatim.
const DIAGNOSTIC_FIELD_NAMES = new Set([
  'input', 'code', 'patch', 'command', 'cmd', 'script', 'source', 'content', 'text', 'arguments', 'args',
]);

function jsonType(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
}

/**
 * Describes arguments that are not a `{input:string}` envelope for the malformed-call
 * diagnostic: top-level field names, JSON types and lengths only. Argument text never reaches
 * the log, and field names outside the fixed diagnostic set are redacted.
 */
function describeArgumentsShape(argumentsText: unknown): Record<string, unknown> {
  if (typeof argumentsText !== 'string') return { shape: 'missing-arguments' };
  const base = { argumentsLength: argumentsText.length };
  if (!argumentsText.trim()) return { ...base, shape: 'empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    return { ...base, shape: 'non-json' };
  }
  if (!isObject(parsed)) return { ...base, shape: `json-${jsonType(parsed)}` };
  const record = parsed;
  const names = Object.keys(record);
  return {
    ...base,
    shape: Object.hasOwn(record, 'input') ? 'non-string-input' : 'missing-input',
    fieldCount: names.length,
    fields: names.slice(0, MAX_DIAGNOSTIC_FIELDS).map((name) => {
      const value = record[name];
      const length = typeof value === 'string' || Array.isArray(value) ? value.length
        : isObject(value) ? Object.keys(value).length : undefined;
      const label = DIAGNOSTIC_FIELD_NAMES.has(name) ? name : '<redacted>';
      return `${label}:${jsonType(value)}${length === undefined ? '' : `(${length})`}`;
    }),
  };
}

/**
 * Item ids are dialect-coupled. Codex >=0.152 stamps a `<kind>_<uuid7>` id on every input item
 * it replays, and a Responses upstream rejects an item whose id prefix disagrees with its type
 * (`Invalid 'input[n].id' ... Expected an ID that begins with 'fc'`). Flipping an item to the
 * function dialect therefore has to flip its id prefix too.
 */
const CUSTOM_TO_FUNCTION_ID_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['ctco_', 'fco_'],
  ['ctc_', 'fc_'],
];

/**
 * Rewrites one adapted item's id for the function dialect.
 *
 * Ids already in the function dialect are left untouched: the upstream minted them, so it is the
 * authority on what it accepts, and `fc` is the prefix its own validator asks for. An id that is
 * in neither dialect is dropped rather than forwarded — omitting `id` is exactly what Codex did
 * before 0.152 and every Responses upstream accepts it, so a future Codex prefix we do not know
 * about degrades to a missing id instead of failing the whole request. The
 * `codexExecFunctionAdapter` e2e enforces this invariant against the pinned binary so a new
 * prefix surfaces on the next bump instead of in production.
 */
function adaptItemId(item: Record<string, unknown>): Record<string, unknown> {
  const id = item.id;
  if (typeof id !== 'string') return item;
  for (const [from, to] of CUSTOM_TO_FUNCTION_ID_PREFIXES) {
    if (id.startsWith(from)) return { ...item, id: `${to}${id.slice(from.length)}` };
  }
  if (id.startsWith('fc')) return item;
  const next = { ...item };
  delete next.id;
  return next;
}

/**
 * Legacy histories (Pi / chat-completions bridges) minted the tool item `id` from the invocation's
 * `call_...` id (issue #4023, `Invalid 'input[5].id': 'call_00_…'. Expected an ID that begins with 'ctc'`).
 * Other saved histories contain tool items with message-shaped `msg_...` ids (issue #9645).
 * These known shapes are rewritten to the target dialect instead of being forwarded and rejected.
 * The suffix is kept; invocation pairing remains in the unchanged `call_id`.
 */
const LEGACY_TOOL_ITEM_ID_PREFIXES = ['call_', 'msg_'] as const;

/** Repair only known dialect mismatches; opaque provider ids and absent ids stay intact.
 * `call_id` identifies the invocation/result pair and must never be rewritten.
 */
function normalizeToolItemId(item: Record<string, unknown>): Record<string, unknown> {
  const prefixes: readonly [string, string] | null = item.type === 'custom_tool_call' ? ['fc_', 'ctc_']
    : item.type === 'custom_tool_call_output' ? ['fco_', 'ctco_']
      : item.type === 'function_call' ? ['ctc_', 'fc_']
        : item.type === 'function_call_output' ? ['ctco_', 'fco_'] : null;
  if (!prefixes || typeof item.id !== 'string') return item;
  const id = item.id;
  const from = id.startsWith(prefixes[0]) ? prefixes[0]
    : LEGACY_TOOL_ITEM_ID_PREFIXES.find(prefix => id.startsWith(prefix));
  if (from === undefined) return item;
  // Prefix repair can grow a valid 64-character msg_ output into a 65-character ctco_ id.
  // Apply the existing stable wire limit after rewriting, including SSE item references.
  return { ...item, id: shortenResponsesItemId(prefixes[1] + id.slice(from.length)) };
}

/**
 * Repair legacy histories on the wire, including tool-less compact requests and native-custom
 * routes. Do not rewrite the rollout, tool payloads, opaque compaction blobs or unrelated ids.
 * Return null for an unchanged body, following the proxy request-transform contract.
 */
export function normalizeResponsesToolItemIds(body: unknown): Record<string, unknown> | null {
  if (!isObject(body) || !Array.isArray(body.input)) return null;
  let changed = false;
  const input = body.input.map((item: unknown) => {
    if (!isObject(item)) return item;
    const next = normalizeToolItemId(item);
    if (next !== item) changed = true;
    return next;
  });
  // item_reference ids address server-owned stored items, not local payloads. Keep them opaque.
  return changed ? { ...body, input } : null;
}

/** SSE argument events reference the output item, not the invocation's call_id. */
function customToolEvent(event: Record<string, unknown>): Record<string, unknown> {
  // Use the item's rules for references too, including legacy msg_ / call_ responses.
  const item = normalizeToolItemId({ type: 'custom_tool_call', id: event.item_id });
  return item.id !== event.item_id ? { ...event, item_id: item.id } : event;
}

function completedArguments(completion: unknown, cached: string | undefined): string | undefined {
  const text = typeof completion === 'string' ? completion : undefined;
  return text || cached || text;
}

function callKey(item: Record<string, unknown>): string | undefined {
  if (typeof item.call_id === 'string' && item.call_id !== '') return `call:${item.call_id}`;
  if (typeof item.id === 'string' && item.id !== '') return `item:${item.id}`;
  return undefined;
}

function nonEmptyId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

interface AdaptedCall {
  spec: ChatBridgeToolSpec;
  callId?: string;
  key: string;
  itemId: string | undefined;
  arguments: string;
  hasExplicitCompletion: boolean;
}

type CompletedInput = { spec: ChatBridgeToolSpec; input: string };

export interface ResponsesCustomToolFunctionAdapterOptions {
  /** Receives one shape-only WARN per adapted call whose arguments are not `{input:string}`. */
  logger?: Pick<ChatBridgeLogger, 'warn'>;
}

/**
 * Restores one adapted upstream response to the Responses custom-tool dialect.
 *
 * SSE frames may split UTF-8, JSON, and parallel function arguments across chunks, so `pending`
 * holds incomplete framing while `calls` tracks each output index until its matching done event.
 * Non-streaming JSON is buffered until EOF. Oversized buffers fail explicitly. Every adapted call is
 * restored as a custom tool call, never passed through as a function call Codex would execute
 * under the wrong protocol. Arguments that are not a `{input:string}` envelope become the raw
 * custom input, as in the Anthropic bridge and the upstream repair: the tool handles them like any
 * other input (typically returning an error the model can act on) instead of the whole response
 * failing.
 */
class CustomToolResponseTransform extends Transform {
  private readonly decoder = new TextDecoder();
  private readonly calls = new Map<number, AdaptedCall>();
  private readonly completedInputs = new Map<string, CompletedInput>();
  private readonly reportedCallIds = new Set<string>();
  private malformedReports = 0;
  private pending = '';
  private responseArgumentBytes = 0;
  private completedInputBytes = 0;

  constructor(
    private readonly specs: ReadonlyMap<string, ChatBridgeToolSpec>,
    private readonly sse: boolean,
    private readonly requestId: number,
    private readonly logger: Pick<ChatBridgeLogger, 'warn'> | undefined,
  ) {
    super();
  }

  private restoreInput(argumentsText: unknown, spec: ChatBridgeToolSpec, callId: unknown): string {
    const input = unwrapFreeformToolInput(argumentsText);
    // A real envelope's input is strictly shorter than its JSON text, so the shared unwrapper
    // returns the text itself (or '' when it is missing) exactly when it fell back.
    if (typeof argumentsText === 'string' && input !== argumentsText) return input;
    this.reportMalformedArguments(argumentsText, spec, callId);
    return input;
  }

  /**
   * One shape-only WARN per malformed call. SSE restores the same call again from
   * output_item.done and the terminal response, so reports are keyed by call_id. Calls carried
   * only by output_item.done never become active and escape the active-call and argument limits,
   * so reports and remembered ids stop at the same per-response bound, with one summary line.
   */
  private reportMalformedArguments(argumentsText: unknown, spec: ChatBridgeToolSpec, callId: unknown): void {
    // Call through the logger so methods that depend on their receiver keep it.
    const logger = this.logger;
    if (!logger?.warn) return;
    const id = typeof callId === 'string' && callId.length <= MAX_DIAGNOSTIC_CALL_ID_LENGTH ? callId : undefined;
    if (id !== undefined && this.reportedCallIds.has(id)) return;
    if (this.malformedReports >= MAX_ACTIVE_RESPONSE_CALLS) {
      if (this.malformedReports === MAX_ACTIVE_RESPONSE_CALLS) {
        this.malformedReports += 1;
        logger.warn('adapted custom tool call argument diagnostics reached the per-response limit; further malformed calls are not reported', {
          reqId: this.requestId,
          limit: MAX_ACTIVE_RESPONSE_CALLS,
        });
      }
      return;
    }
    this.malformedReports += 1;
    if (id !== undefined) this.reportedCallIds.add(id);
    logger.warn('adapted custom tool call arguments are not an {input:string} envelope; restoring them as raw custom tool input', {
      reqId: this.requestId,
      tool: spec.name,
      ...describeArgumentsShape(argumentsText),
    });
  }

  private rewriteItem(item: unknown, index?: number, terminalCalls?: ReadonlyMap<string, AdaptedCall>) {
    if (!isObject(item) || item.type !== 'function_call') return null;
    const namedSpec = typeof item.name === 'string' ? this.specs.get(item.name) : undefined;
    const key = index === undefined ? undefined : callKey(item);
    const call = index === undefined || key === undefined ? undefined
      : terminalCalls ? terminalCalls.get(key) : this.calls.get(index);
    const sameCall = call?.key === key ? call : undefined;
    const completed = key === undefined ? undefined : this.completedInputs.get(key);
    const spec = namedSpec ?? sameCall?.spec ?? completed?.spec;
    if (!spec) return null;
    const matching = sameCall?.spec === spec ? sameCall : undefined;
    const argumentsText = completedArguments(item.arguments, matching?.arguments);
    const savedInput = completed?.spec === spec ? completed.input : undefined;
    const input = argumentsText || savedInput === undefined
      ? this.restoreInput(argumentsText, spec, item.call_id)
      : savedInput;
    const next: Record<string, unknown> = {
      ...item,
      type: 'custom_tool_call',
      name: spec.name,
      input,
    };
    delete next.arguments;
    return { item: normalizeToolItemId(next), input, spec, matching, key };
  }

  private rememberCompletedInput(key: string, spec: ChatBridgeToolSpec, input: string): void {
    const previous = this.completedInputs.get(key);
    if (!previous && this.completedInputs.size >= MAX_ACTIVE_RESPONSE_CALLS) return;
    const keyBytes = Buffer.byteLength(key, 'utf8');
    const previousBytes = previous ? keyBytes + Buffer.byteLength(previous.input, 'utf8') : 0;
    const bytes = this.completedInputBytes - previousBytes + keyBytes + Buffer.byteLength(input, 'utf8');
    if (bytes > MAX_RESPONSE_ARGUMENT_BYTES) {
      if (previous) {
        this.completedInputs.delete(key);
        this.completedInputBytes -= previousBytes;
      }
      return;
    }
    this.completedInputs.set(key, { spec, input });
    this.completedInputBytes = bytes;
  }

  private releaseActiveCall(index: number): void {
    const call = this.calls.get(index);
    if (!call) return;
    this.calls.delete(index);
    this.responseArgumentBytes -= Buffer.byteLength(call.arguments, 'utf8');
  }

  private rewriteEvent(event: unknown): Record<string, unknown>[] | null {
    if (!isObject(event) || typeof event.type !== 'string') return null;
    const index = typeof event.output_index === 'number' ? event.output_index : -1;
    if (event.type === 'response.output_item.added' && index >= 0 && isObject(event.item)) {
      this.releaseActiveCall(index);
      const spec = event.item.type === 'function_call' && typeof event.item.name === 'string'
        ? this.specs.get(event.item.name)
        : undefined;
      if (!spec) return null;
      const key = callKey(event.item);
      if (key !== undefined) {
        const argumentsText = typeof event.item.arguments === 'string' ? event.item.arguments : '';
        if (this.calls.size >= MAX_ACTIVE_RESPONSE_CALLS) {
          throw new Error('adapted custom tool response has too many active calls');
        }
        const nextArgumentBytes = this.responseArgumentBytes + Buffer.byteLength(argumentsText, 'utf8');
        if (nextArgumentBytes > MAX_RESPONSE_ARGUMENT_BYTES) {
          throw new Error('adapted custom tool response arguments exceed the 16 MiB limit');
        }
        this.responseArgumentBytes = nextArgumentBytes;
        this.calls.set(index, {
          spec,
          ...(typeof event.item.call_id === 'string' ? { callId: event.item.call_id } : {}),
          key,
          itemId: nonEmptyId(event.item.id),
          arguments: argumentsText,
          hasExplicitCompletion: false,
        });
      }
      const item: Record<string, unknown> = {
        ...event.item, type: 'custom_tool_call', name: spec.name, input: '',
      };
      delete item.arguments;
      return [{ ...customToolEvent(event), item: normalizeToolItemId(item) }];
    }

    const active = this.calls.get(index);
    const argumentItemId = nonEmptyId(event.item_id);
    const conflictsWithActive = argumentItemId !== undefined && active?.itemId !== undefined && argumentItemId !== active.itemId;
    const call = conflictsWithActive ? undefined : active;
    if (event.type === 'response.function_call_arguments.delta' && call) {
      if (!call.hasExplicitCompletion && typeof event.delta === 'string') {
        const deltaBytes = Buffer.byteLength(event.delta, 'utf8');
        if (this.responseArgumentBytes + deltaBytes > MAX_RESPONSE_ARGUMENT_BYTES) {
          throw new Error('adapted custom tool response arguments exceed the 16 MiB limit');
        }
        call.arguments += event.delta;
        this.responseArgumentBytes += deltaBytes;
      }
      return [];
    }
    if (event.type === 'response.function_call_arguments.done' && call) {
      const argumentsText = completedArguments(event.arguments, call.arguments);
      if (argumentsText && argumentsText !== call.arguments) {
        const bytes = this.responseArgumentBytes - Buffer.byteLength(call.arguments, 'utf8') + Buffer.byteLength(argumentsText, 'utf8');
        if (bytes > MAX_RESPONSE_ARGUMENT_BYTES) {
          throw new Error('adapted custom tool response arguments exceed the 16 MiB limit');
        }
        call.arguments = argumentsText;
        this.responseArgumentBytes = bytes;
      }
      if (typeof event.arguments === 'string' && event.arguments !== '') call.hasExplicitCompletion = true;
      const input = this.restoreInput(argumentsText, call.spec, call.callId);
      const itemId = argumentItemId ?? call.itemId;
      const outputEvent = customToolEvent(itemId === undefined ? event : { ...event, item_id: itemId });
      const delta: Record<string, unknown> = {
        ...outputEvent, type: 'response.custom_tool_call_input.delta', delta: input,
      };
      const done: Record<string, unknown> = {
        ...outputEvent, type: 'response.custom_tool_call_input.done', input,
      };
      delete delta.arguments;
      delete done.arguments;
      return [delta, done];
    }
    if (event.type === 'response.output_item.done' && isObject(event.item)) {
      const restored = this.rewriteItem(event.item, index);
      if (!restored) return null;
      const { item, input, spec, matching, key } = restored;
      if (matching) this.releaseActiveCall(index);
      if (key !== undefined) this.rememberCompletedInput(key, spec, input);
      return [{ ...customToolEvent(event), item }];
    }
    const terminal = event.type === 'response.completed' || event.type === 'response.failed'
      || event.type === 'response.incomplete' || event.type === 'response.cancelled';
    let rewritten = null;
    if (isObject(event.response) && Array.isArray(event.response.output)) {
      const activeByKey = new Map<string, AdaptedCall>();
      if (terminal) {
        for (const active of this.calls.values()) activeByKey.set(active.key, active);
      }
      let changed = false;
      const output = event.response.output.map((item, outputIndex) => {
        const next = this.rewriteItem(item, terminal ? outputIndex : undefined, activeByKey);
        if (!next) return item;
        changed = true;
        return next.item;
      });
      if (changed) rewritten = [{ ...event, response: { ...event.response, output } }];
    }
    if (terminal) {
      this.calls.clear();
      this.completedInputs.clear();
      this.responseArgumentBytes = 0;
      this.completedInputBytes = 0;
    }
    return rewritten;
  }
  private rewriteFrame(frame: string, delimiter: string): string {
    const lines = frame.split(/\r?\n/);
    const data = lines.filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return frame + delimiter;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return frame + delimiter;
    }
    const rewritten = this.rewriteEvent(event);
    if (rewritten === null) return frame + delimiter;
    const named = lines.some((line) => line.startsWith('event:'));
    return rewritten.map((next) => (
      `${named ? `event: ${String(next.type)}\n` : ''}data: ${JSON.stringify(next)}${delimiter}`
    )).join('');
  }
  private drainFrames(): void {
    // Keep the incomplete tail in `pending`; only complete SSE frames are safe to rewrite.
    for (;;) {
      const lf = this.pending.indexOf('\n\n');
      const crlf = this.pending.indexOf('\r\n\r\n');
      const index = lf < 0 ? crlf : crlf < 0 ? lf : Math.min(lf, crlf);
      if (index < 0) return;
      const delimiter = index === crlf ? '\r\n\r\n' : '\n\n';
      this.push(this.rewriteFrame(this.pending.slice(0, index), delimiter));
      this.pending = this.pending.slice(index + delimiter.length);
    }
  }
  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      this.pending += this.decoder.decode(chunk, { stream: true });
      if (this.sse) this.drainFrames();
      if (Buffer.byteLength(this.pending, 'utf8') > MAX_PENDING_BYTES) {
        throw new Error('adapted custom tool response exceeds the 16 MiB buffer limit');
      }
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
  override _flush(callback: TransformCallback): void {
    try {
      this.pending += this.decoder.decode();
      if (this.sse) {
        this.drainFrames();
        if (this.pending) this.push(this.rewriteFrame(this.pending, ''));
      } else {
        // A JSON response has no stable item boundary before EOF, so rewrite it as one document.
        const parsed = JSON.parse(this.pending) as unknown;
        const rewritten = this.rewriteEvent({ type: 'response.completed', response: parsed });
        this.push(JSON.stringify(rewritten?.[0]?.response ?? parsed));
      }
      this.pending = '';
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

export interface ResponsesCustomToolFunctionAdapter {
  adaptRequest(body: unknown, requestId: number): unknown | null;
  adaptedFunctionNames(requestId: number): ReadonlySet<string> | undefined;
  /** Idempotently release request-scoped response metadata after the request settles. */
  releaseResponse(requestId: number): void;
  createResponseTransform(requestId: number, response: {
    contentType: string; contentEncoding: string;
  }): Transform | null;
}

/** Symmetric adapter for Responses providers that only accept function tools. */
export function createResponsesCustomToolFunctionAdapter(
  customToolNames: readonly string[],
  options: ResponsesCustomToolFunctionAdapterOptions = {},
): ResponsesCustomToolFunctionAdapter {
  const selected = new Set(customToolNames);
  const responseSpecs = new Map<number, {
    specs: Map<string, ChatBridgeToolSpec>;
    createdAt: number;
  }>();

  const discardExpiredResponseSpecs = (now: number): void => {
    for (const [requestId, pending] of responseSpecs) {
      if (now - pending.createdAt >= PENDING_REQUEST_TTL_MS) responseSpecs.delete(requestId);
    }
  };

  return {
    adaptRequest(body, requestId) {
      if (!isObject(body) || !Array.isArray(body.tools)) return null;
      const context = ChatBridgeToolContext.fromRequest(body as unknown as ResponsesRequest);
      const specs = new Map<string, ChatBridgeToolSpec>();
      const functionNames = new Map<string, string>();
      const tools: unknown[] = [];
      for (const tool of body.tools) {
        const name = customToolName(tool);
        if (!name || !selected.has(name)) {
          tools.push(tool);
          continue;
        }
        if (functionNames.has(name)) continue;
        const functionName = context.chatNameForResponse(name, undefined, 'custom');
        const spec = context.lookupChatName(functionName);
        const chatTool = context.chatTools?.find((item) => item.function.name === functionName);
        if (!spec || !chatTool) throw new Error(`cannot adapt Responses custom tool '${name}'`);
        functionNames.set(name, functionName);
        specs.set(functionName, spec);
        tools.push({ type: 'function', ...chatTool.function });
      }
      if (specs.size === 0) return null;

      const calls = new Map<string, string>();
      if (Array.isArray(body.input)) {
        for (const item of body.input) {
          if (isObject(item) && item.type === 'custom_tool_call'
            && !Object.hasOwn(item, 'namespace')
            && typeof item.name === 'string' && typeof item.call_id === 'string') {
            const functionName = functionNames.get(item.name);
            if (functionName) calls.set(item.call_id, functionName);
          }
        }
      }
      const input = Array.isArray(body.input) ? body.input.map((item) => {
        if (!isObject(item) || typeof item.call_id !== 'string') return item;
        const functionName = calls.get(item.call_id);
        if (!functionName) return item;
        if (item.type === 'custom_tool_call') {
          const next: Record<string, unknown> = {
            ...adaptItemId(item), type: 'function_call', name: functionName,
            arguments: JSON.stringify({ input: stringifyInput(item.input) }),
          };
          delete next.input;
          delete next.namespace;
          return next;
        }
        return item.type === 'custom_tool_call_output'
          ? { ...adaptItemId(item), type: 'function_call_output' }
          : item;
      }) : body.input;
      let toolChoice = body.tool_choice;
      if (isObject(toolChoice) && toolChoice.type === 'custom' && typeof toolChoice.name === 'string') {
        const name = functionNames.get(toolChoice.name);
        if (name) toolChoice = { type: 'function', name };
      }
      const now = Date.now();
      discardExpiredResponseSpecs(now);
      if (!responseSpecs.has(requestId) && responseSpecs.size >= MAX_PENDING_REQUESTS) {
        throw new Error('too many in-flight custom tool requests to adapt safely');
      }
      responseSpecs.set(requestId, { specs, createdAt: now });
      const adapted: Record<string, unknown> = { ...body, tools, input };
      if (Object.hasOwn(body, 'tool_choice')) adapted.tool_choice = toolChoice;
      return adapted;
    },

    adaptedFunctionNames(requestId) {
      const specs = responseSpecs.get(requestId)?.specs;
      return specs && new Set(specs.keys());
    },

    releaseResponse(requestId) {
      responseSpecs.delete(requestId);
    },

    createResponseTransform(requestId, response) {
      const pending = responseSpecs.get(requestId);
      responseSpecs.delete(requestId);
      const specs = pending?.specs;
      if (!specs?.size) return null;
      const encoding = response.contentEncoding.trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        throw new Error('compressed custom tool responses cannot be adapted safely');
      }
      const contentType = response.contentType.toLowerCase();
      const sse = contentType.startsWith('text/event-stream');
      if (!sse && !contentType.includes('application/json')) {
        throw new Error(`custom tool response has unsupported content type '${response.contentType}'`);
      }
      return new CustomToolResponseTransform(specs, sse, requestId, options.logger);
    },
  };
}
