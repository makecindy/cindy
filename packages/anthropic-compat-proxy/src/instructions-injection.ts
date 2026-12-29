import type { ProxyLogger, RequestTransform } from './types.js';

export interface InstructionsRegistry {
  set(threadId: string, text: string): void;
  get(threadId: string): string | undefined;
  delete(threadId: string): void;
  readonly size: number;
}

export interface InstructionsSeededHistory {
  stage(reqId: number, productInstructions: string, conversationKey: string | null): void;
  accept(reqId: number, responseId: string | null): void;
  acceptVerified(reqId: number, responseId: string | null, dispatchedBody: unknown): void;
  hasConversationSeed(conversationKey: string, productInstructions: string): boolean;
  hasResponseSeed(responseId: string, productInstructions: string): boolean;
}

export interface InstructionsInjectionTransformOptions {
  registry: InstructionsRegistry;
  headerNames?: readonly string[];
  pathMatch?: (url: string) => boolean;
  logger?: ProxyLogger;
  seededHistory?: InstructionsSeededHistory;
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

function itemTextCarriesInstructions(
  item: Record<string, unknown>,
  productInstructions: string,
  textPartSeparator?: '' | '\n\n',
): boolean {
  if (typeof item.content === 'string') {
    if (textPartSeparator === '\n\n' && !item.content.trim()) return false;
    return item.content.includes(productInstructions);
  }
  if (!Array.isArray(item.content)) return false;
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
  if (textParts.length < 2) return false;
  if (textPartSeparator !== undefined) {
    return textParts.join(textPartSeparator).includes(productInstructions);
  }
  return textParts.join('').includes(productInstructions) || textParts.join('\n').includes(productInstructions);
}

function inputHasInstructionsInRoles(
  body: unknown,
  productInstructions: string,
  roles: readonly ('developer' | 'system')[],
  textPartSeparator?: '' | '\n\n',
): boolean {
  if (!productInstructions || !isPlainObject(body) || !Array.isArray(body.input)) return false;
  for (const item of body.input) {
    if (!isPlainObject(item)) continue;
    if (item.role !== 'developer' && item.role !== 'system') continue;
    if (!roles.includes(item.role)) continue;
    if (itemTextCarriesInstructions(item, productInstructions, textPartSeparator)) return true;
  }
  return false;
}

export function inputHasDeveloperInstructions(
  body: unknown,
  productInstructions: string,
  textPartSeparator?: '' | '\n\n',
): boolean {
  return inputHasInstructionsInRoles(body, productInstructions, ['developer'], textPartSeparator);
}

function inputHasDeveloperOrSystemInstructions(body: unknown, productInstructions: string): boolean {
  return inputHasInstructionsInRoles(body, productInstructions, ['developer', 'system']);
}

function instructionsText(body: unknown): string {
  if (!isPlainObject(body) || typeof body.instructions !== 'string') return '';
  return body.instructions;
}

function previousResponseId(body: Record<string, unknown>): string | null {
  if (typeof body.previous_response_id !== 'string') return null;
  const id = body.previous_response_id.trim();
  return id || null;
}

function conversationHistoryKey(body: Record<string, unknown>): string | null {
  if (typeof body.conversation === 'string') {
    const id = body.conversation.trim();
    return id ? `conversation:${id}` : null;
  }
  const conversation = body.conversation;
  if (isPlainObject(conversation) && typeof conversation.id === 'string') {
    const id = conversation.id.trim();
    return id ? `conversation:${id}` : null;
  }
  return null;
}

const SEEDED_HISTORY_LIMIT = 1024;

function rememberSeededHistory(
  seeded: Map<string, string>,
  key: string,
  productInstructions: string,
): void {
  seeded.delete(key);
  seeded.set(key, productInstructions);
  while (seeded.size > SEEDED_HISTORY_LIMIT) {
    const oldest = seeded.keys().next().value;
    if (oldest === undefined) break;
    seeded.delete(oldest);
  }
}

interface PendingSeed {
  productInstructions: string;
  conversationKey: string | null;
}

export function createInstructionsSeededHistory(): InstructionsSeededHistory {
  const conversations = new Map<string, string>();
  const responses = new Map<string, string>();
  const pending = new Map<number, PendingSeed>();
  const commitSeed = (seed: PendingSeed, responseId: string | null): void => {
    if (seed.conversationKey) {
      rememberSeededHistory(conversations, seed.conversationKey, seed.productInstructions);
    }
    const id = responseId?.trim();
    if (id) rememberSeededHistory(responses, id, seed.productInstructions);
  };
  const history: InstructionsSeededHistory = {
    stage(reqId, productInstructions, conversationKey) {
      if (!productInstructions) return;
      pending.delete(reqId);
      pending.set(reqId, { productInstructions, conversationKey });
      while (pending.size > SEEDED_HISTORY_LIMIT) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
    },
    accept(reqId, responseId) {
      const seed = pending.get(reqId);
      if (!seed) return;
      pending.delete(reqId);
      commitSeed(seed, responseId);
    },
    acceptVerified(reqId, responseId, dispatchedBody) {
      const seed = pending.get(reqId);
      if (!seed) return;
      pending.delete(reqId);
      if (!isPlainObject(dispatchedBody)) return;
      const dispatchedKeepsInstructions = inputHasDeveloperOrSystemInstructions(dispatchedBody, seed.productInstructions);
      const referencesSeededHistory = historyWasSeeded(history, dispatchedBody, seed.productInstructions);
      if (!dispatchedKeepsInstructions && !referencesSeededHistory) return;
      commitSeed(
        { productInstructions: seed.productInstructions, conversationKey: conversationHistoryKey(dispatchedBody) },
        responseId,
      );
    },
    hasConversationSeed(conversationKey, productInstructions) {
      return conversations.get(conversationKey) === productInstructions;
    },
    hasResponseSeed(responseId, productInstructions) {
      return responses.get(responseId) === productInstructions;
    },
  };
  return history;
}

function historyWasSeeded(
  seeded: InstructionsSeededHistory,
  body: Record<string, unknown>,
  productInstructions: string,
): boolean {
  const conversationKey = conversationHistoryKey(body);
  if (conversationKey) return seeded.hasConversationSeed(conversationKey, productInstructions);
  const responseId = previousResponseId(body);
  if (responseId) return seeded.hasResponseSeed(responseId, productInstructions);
  return false;
}

function findHeader(
  headers: Readonly<Record<string, string>>,
  headerNames: readonly string[],
): { name: string; value: string } | null {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    normalized.set(key.toLowerCase(), value);
  }
  for (const name of headerNames) {
    const value = normalized.get(name.toLowerCase())?.trim();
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
  const seededHistory = opts.seededHistory ?? createInstructionsSeededHistory();

  const transform: RequestTransform = (body, ctx) => {
    if (!pathMatch(ctx.url)) return null;

    const inputDeveloperCount = countInputDeveloperMessages(body);
    const before = instructionsText(body);
    const beforeBytes = textBytes(before);
    const selected = findHeader(ctx.headers, headerNames);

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

    const conversationKey = conversationHistoryKey(body);
    const inputHasProductInstructions = inputHasDeveloperInstructions(body, productInstructions);
    const linkedHistorySeeded = historyWasSeeded(seededHistory, body, productInstructions);

    if (
      before.includes(productInstructions)
      || inputHasProductInstructions
      || linkedHistorySeeded
    ) {
      if (inputHasProductInstructions || linkedHistorySeeded) {
        seededHistory.stage(ctx.reqId, productInstructions, conversationKey);
      }
      logInjection(buildInjectionLog({
        selected, registryHit: true, beforeBytes, afterBytes: beforeBytes,
        inputDeveloperCount, appended: false, alreadyPresent: true,
      }));
      return null;
    }

    const inputItems = typeof body.input === 'string'
      ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }]
      : body.input ?? [];
    const nextInput = [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: productInstructions }] },
      ...inputItems,
    ];
    seededHistory.stage(ctx.reqId, productInstructions, conversationKey);
    logInjection(buildInjectionLog({
      selected, registryHit: true, beforeBytes, afterBytes: beforeBytes,
      inputDeveloperCount, appended: true, alreadyPresent: false,
    }));
    return { ...body, input: nextInput };
  };
  return transform;
}
