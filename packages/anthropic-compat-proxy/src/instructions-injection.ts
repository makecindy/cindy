import type { ProxyLogger, RequestTransform } from './types.js';

export interface InstructionsRegistry {
  set(threadId: string, text: string): void;
  get(threadId: string): string | undefined;
  delete(threadId: string): void;
  readonly size: number;
}

export interface InstructionsInjectionTransformOptions {
  registry: InstructionsRegistry;
  headerNames?: readonly string[];
  pathMatch?: (url: string) => boolean;
  logger?: ProxyLogger;
}

interface InjectionLogContext extends Record<string, unknown> {
  event: 'codex_proxy_injection';
  selectedHeaderName: string | null;
  selectedThreadId: string | null;
  registryHit: boolean;
  instructionsBeforeBytes: number;
  instructionsAfterBytes: number;
  inputDeveloperCount: number;
  appended: boolean;
  alreadyPresent: boolean;
  linkedContinuation: boolean;
}

const DEFAULT_HEADER_NAMES = ['thread-id', 'x-client-request-id'] as const;


function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function textBytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function countInputDeveloperMessages(body: unknown): number {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return 0;
  let count = 0;
  for (const item of body.input) {
    if (isPlainObject(item) && item.role === 'developer') count += 1;
  }
  return count;
}

function isDeveloperTextPart(part: unknown): part is { text: string } {
  if (!isPlainObject(part) || typeof part.text !== 'string') return false;
  return part.type === undefined
    || part.type === 'input_text'
    || part.type === 'text'
    || part.type === 'output_text';
}

export function inputHasDeveloperInstructions(
  body: unknown,
  productInstructions: string,
  textPartSeparator?: '' | '\n\n',
): boolean {
  if (!productInstructions || !isPlainObject(body) || !Array.isArray(body.input)) return false;
  for (const item of body.input) {
    if (!isPlainObject(item) || item.role !== 'developer') continue;
    if (typeof item.content === 'string') {
      if (textPartSeparator === '\n\n' && !item.content.trim()) continue;
      if (item.content.includes(productInstructions)) return true;
      continue;
    }
    if (!Array.isArray(item.content)) continue;
    const textParts: string[] = [];
    for (const part of item.content) {
      let text: string;
      if (isDeveloperTextPart(part)) {
        text = part.text;
      } else if (textPartSeparator !== undefined && isPlainObject(part)
        && part.type === 'refusal' && typeof part.refusal === 'string') {
        text = part.refusal;
      } else {
        continue;
      }
      if (textPartSeparator === '\n\n' && !text.trim()) continue;
      if (text.includes(productInstructions)) return true;
      textParts.push(text);
    }
    if (textParts.length < 2) continue;
    if (textPartSeparator !== undefined) {
      if (textParts.join(textPartSeparator).includes(productInstructions)) return true;
    } else if (textParts.join('').includes(productInstructions) || textParts.join('\n').includes(productInstructions)) {
      return true;
    }
  }
  return false;
}

function withLiteInstructions(input: unknown[], instructions: string): unknown[] {
  const items = [...input];
  let index = 0;
  let base = items[index];
  while (isPlainObject(base) && base.type === 'additional_tools') {
    index++;
    base = items[index];
  }
  if (isPlainObject(base) && base.role === 'developer' && (base.type === 'message' || base.type === undefined)) {
    if (typeof base.content === 'string') {
      items[index] = { ...base, content: appendInstructions(base.content, instructions) };
      return items;
    }
    if (Array.isArray(base.content)) {
      const last = base.content.at(-1);
      if (isPlainObject(last) && last.type === 'input_text' && typeof last.text === 'string') {
        const content = base.content.with(-1, { ...last, text: appendInstructions(last.text, instructions) });
        items[index] = { ...base, content };
        return items;
      }
    }
  }
  items.splice(index, 0, { type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] });
  return items;
}

function appendInstructions(before: string, text: string): string {
  return before ? `${before}\n\n${text}` : text;
}

function prependDeveloperInstructions(input: unknown[], developer: unknown): unknown[] {
  let index = 0;
  while (index < input.length) {
    const item = input[index];
    if (!isPlainObject(item) || item.type !== 'additional_tools') break;
    index += 1;
  }
  return [...input.slice(0, index), developer, ...input.slice(index)];
}

function instructionsText(body: unknown): string {
  if (!isPlainObject(body) || typeof body.instructions !== 'string') return '';
  return body.instructions;
}

function hasLinkedResponseHistory(body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  if (typeof body.previous_response_id === 'string' && body.previous_response_id.trim()) return true;
  if (typeof body.conversation === 'string') return body.conversation.trim().length > 0;
  return Boolean(isPlainObject(body.conversation)
    && typeof body.conversation.id === 'string'
    && body.conversation.id.trim().length > 0);
}

function findHeader(
  headers: ReadonlyMap<string, string>,
  headerNames: readonly string[],
): { name: string; value: string } | null {
  for (const name of headerNames) {
    const value = headers.get(name.toLowerCase())?.trim();
    if (value) return { name, value };
  }
  return null;
}

const INJECTION_LOG_DEDUPE_LIMIT = 512;

function createInjectionLogger(logger: ProxyLogger | undefined): (ctx: InjectionLogContext) => void {
  const lastSignatureByThread = new Map<string, string>();
  return (ctx) => {
    if (!logger?.debug) return;
    const threadKey = ctx.selectedThreadId ?? '';
    const signature = [
      ctx.selectedHeaderName,
      ctx.registryHit,
      ctx.appended,
      ctx.alreadyPresent,
      ctx.linkedContinuation,
      ctx.instructionsBeforeBytes,
      ctx.instructionsAfterBytes,
    ].join('|');
    if (lastSignatureByThread.get(threadKey) === signature) return;
    lastSignatureByThread.delete(threadKey);
    if (lastSignatureByThread.size >= INJECTION_LOG_DEDUPE_LIMIT) {
      const oldest = lastSignatureByThread.keys().next().value;
      if (oldest !== undefined) lastSignatureByThread.delete(oldest);
    }
    lastSignatureByThread.set(threadKey, signature);
    logger.debug('codex proxy instructions injection', ctx);
  };
}

export function createInstructionsRegistry(): InstructionsRegistry {
  const map = new Map<string, string>();
  return {
    set(threadId, text) {
      map.set(threadId, text);
    },
    get(threadId) {
      return map.get(threadId);
    },
    delete(threadId) {
      map.delete(threadId);
    },
    get size() {
      return map.size;
    },
  };
}

function buildInjectionLog(params: {
  selected: { name: string; value: string } | null;
  registryHit: boolean;
  beforeBytes: number;
  afterBytes: number;
  inputDeveloperCount: number;
  appended: boolean;
  alreadyPresent: boolean;
  linkedContinuation?: boolean;
}): InjectionLogContext {
  return {
    event: 'codex_proxy_injection',
    selectedHeaderName: params.selected?.name ?? null,
    selectedThreadId: params.selected?.value ?? null,
    registryHit: params.registryHit,
    instructionsBeforeBytes: params.beforeBytes,
    instructionsAfterBytes: params.afterBytes,
    inputDeveloperCount: params.inputDeveloperCount,
    appended: params.appended,
    alreadyPresent: params.alreadyPresent,
    linkedContinuation: params.linkedContinuation ?? false,
  };
}

export function createInstructionsInjectionTransform(
  opts: InstructionsInjectionTransformOptions,
): RequestTransform {
  const headerNames = opts.headerNames ?? DEFAULT_HEADER_NAMES;
  const pathMatch = opts.pathMatch ?? ((url: string) => {
    const pathname = new URL(url, 'http://127.0.0.1').pathname.replace(/\/+$/, '');
    return pathname.endsWith('/responses');
  });

  const logInjection = createInjectionLogger(opts.logger);

  return (rawBody, ctx) => {
    if (!pathMatch(ctx.url)) return null;

    const body = isPlainObject(rawBody) && isPlainObject(rawBody.input) && !Array.isArray(rawBody.input)
      ? { ...rawBody, input: [rawBody.input] }
      : rawBody;

    const inputDeveloperCount = countInputDeveloperMessages(body);
    const before = instructionsText(body);
    const beforeBytes = textBytes(before);
    const headers = new Map<string, string>();
    for (const [key, value] of Object.entries(ctx.headers)) {
      headers.set(key.toLowerCase(), value);
    }
    const selected = findHeader(headers, headerNames);

    if (!selected) {
      logInjection(buildInjectionLog({
        selected: null, registryHit: false, beforeBytes, afterBytes: beforeBytes,
        inputDeveloperCount, appended: false, alreadyPresent: false,
      }));
      return null;
    }

    const productInstructions = opts.registry.get(selected.value);
    if (!productInstructions) {
      logInjection(buildInjectionLog({
        selected, registryHit: false, beforeBytes, afterBytes: beforeBytes,
        inputDeveloperCount, appended: false, alreadyPresent: false,
      }));
      return null;
    }

    const emitInjectionError = (err: string): void => {
      const logCtx = buildInjectionLog({
        selected, registryHit: true, beforeBytes, afterBytes: beforeBytes,
        inputDeveloperCount, appended: false, alreadyPresent: false,
      });
      logInjection(logCtx);
      opts.logger?.error?.('codex proxy instructions injection failed', {
        ...logCtx,
        event: 'codex_proxy_injection_error',
        err,
      });
    };
    if (!isPlainObject(body)) {
      emitInjectionError('responses body is not a plain object');
      return null;
    }
    if (typeof body.instructions !== 'string' && body.instructions !== undefined) {
      emitInjectionError('responses body instructions field is not a string');
      return null;
    }
    if (body.input !== undefined && !Array.isArray(body.input) && typeof body.input !== 'string') {
      emitInjectionError('responses body input field is not an array or string');
      return null;
    }

    const lite = headers.get('x-openai-internal-codex-responses-lite')?.trim() === 'true';
    const alreadyPresent = before.includes(productInstructions) || inputHasDeveloperInstructions(body, productInstructions);
    if (alreadyPresent && (!lite || body.instructions === undefined)) {
      logInjection(buildInjectionLog({
        selected, registryHit: true, beforeBytes, afterBytes: beforeBytes,
        inputDeveloperCount, appended: false, alreadyPresent: true,
      }));
      return null;
    }

    if (lite) {
      const { input: rawInput = [] } = body;
      const input = typeof rawInput === 'string'
        ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: rawInput }] }]
        : rawInput;
      if (!Array.isArray(input)) {
        emitInjectionError('responses lite input is not an array or string');
        return null;
      }
      const existing = inputHasDeveloperInstructions(body, before) ? '' : before;
      const text = alreadyPresent ? existing : appendInstructions(existing, productInstructions);
      logInjection(buildInjectionLog({
        selected, registryHit: true, beforeBytes, afterBytes: 0,
        inputDeveloperCount, appended: !alreadyPresent, alreadyPresent,
      }));
      const next: Record<string, unknown> = { ...body, input: text ? withLiteInstructions(input, text) : input };
      delete next.instructions;
      return next;
    }

    if (hasLinkedResponseHistory(body)) {
      const nextInstructions = appendInstructions(before, productInstructions);
      const afterBytes = textBytes(nextInstructions);
      logInjection(buildInjectionLog({
        selected, registryHit: true, beforeBytes, afterBytes,
        inputDeveloperCount, appended: true, alreadyPresent: false, linkedContinuation: true,
      }));
      return { ...body, instructions: nextInstructions };
    }

    const inputItems = typeof body.input === 'string'
      ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }]
      : Array.isArray(body.input) ? body.input : [];
    const nextInput = prependDeveloperInstructions(
      inputItems,
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: productInstructions }] },
    );
    logInjection(buildInjectionLog({
      selected, registryHit: true, beforeBytes, afterBytes: beforeBytes,
      inputDeveloperCount, appended: true, alreadyPresent: false,
    }));
    return { ...body, input: nextInput };
  };
}
