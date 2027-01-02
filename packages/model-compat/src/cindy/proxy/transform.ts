import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { DEFAULT_THREAD_ID_HEADERS, selectedHeaderValue } from './headers.js';
import type { ThreadStripController } from './thread-strip-controller.js';
import type { RecoveryRule, RequestTransform, RequestTransformCtx } from './types.js';

export { createVllmResponsesCompatibilityRule } from './vllm-responses-compatibility.js';

type ModelStripHandler = (body: Record<string, unknown>) => Record<string, unknown> | null;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepDeleteToolUseProviderSpecificFields(node: unknown): number {
  let removed = 0;
  if (Array.isArray(node)) {
    for (const item of node) removed += deepDeleteToolUseProviderSpecificFields(item);
    return removed;
  }
  if (!isPlainObject(node)) return 0;

  if (node.type === 'tool_use') {
    if ('provider_specific_fields' in node) {
      delete node.provider_specific_fields;
      removed += 1;
    }
    return removed;
  }
  for (const key of Object.keys(node)) {
    removed += deepDeleteToolUseProviderSpecificFields(node[key]);
  }
  return removed;
}

export function stripToolUseProviderSpecificFieldsFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (deepDeleteToolUseProviderSpecificFields(parsed) === 0) return null;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

export const stripToolUseProviderSpecificFields: RequestTransform = (body) => {
  if (!isPlainObject(body)) return null;
  return deepDeleteToolUseProviderSpecificFields(body) > 0 ? body : null;
};

export function lowerToolReferencesFromBody(rawBody: Buffer): Buffer | null {
  let body: unknown;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  if (!isPlainObject(body) || !Array.isArray(body.messages)) return null;
  let changed = false;
  for (const message of body.messages) {
    if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isPlainObject(block) || block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      block.content = block.content.map((item: unknown) => {
        if (!isPlainObject(item) || item.type !== 'tool_reference' || typeof item.tool_name !== 'string') return item;
        changed = true;
        return { type: 'text', text: `Available tool: ${item.tool_name}` };
      });
    }
  }
  return changed ? Buffer.from(JSON.stringify(body), 'utf8') : null;
}

export function createToolReferenceRecoveryRule(): RecoveryRule {
  return {
    id: 'unsupported_tool_reference',
    enabled: () => true,
    matches: text => /content type tool_reference requires a native Anthropic Messages target/i.test(text),
    strip: lowerToolReferencesFromBody,
    applyOnUnmatchedRetry: false,
  };
}

function lowerNativeMcpHistory(rawBody: Buffer): Buffer | null {
  let body: unknown;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  if (!isPlainObject(body) || !Array.isArray(body.messages)) return null;
  let changed = false;
  for (const message of body.messages) {
    if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
    message.content = message.content.map((block: unknown) => {
      if (!isPlainObject(block)) return block;
      const label = block.type === 'mcp_tool_use' ? 'Historical MCP call'
        : block.type === 'mcp_tool_result' ? 'Historical MCP result' : null;
      if (!label) return block;
      changed = true;
      return { type: 'text', text: `${label}: ${JSON.stringify(block)}` };
    });
  }
  return changed ? Buffer.from(JSON.stringify(body), 'utf8') : null;
}

export function createNativeMcpHistoryRecoveryRule(): RecoveryRule {
  return {
    id: 'unsupported_native_mcp_history',
    enabled: () => true,
    matches: text => /messages[.]\d+[.]content[.]\d+:\s*unsupported content type 'mcp_tool_(?:use|result)'/i.test(text),
    strip: lowerNativeMcpHistory,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}

function isCompactionItem(node: Record<string, unknown>): boolean {
  return node.type === 'compaction' || node.type === 'context_compaction';
}

function dropEncryptedAgentMessageContentParts(body: unknown): number {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return 0;

  let removed = 0;
  const input: unknown[] = [];
  for (const item of body.input) {
    if (!isPlainObject(item) || item.type !== 'agent_message' || !Array.isArray(item.content)) {
      input.push(item);
      continue;
    }

    const content = item.content.filter((part) => {
      if (!isPlainObject(part) || part.type !== 'encrypted_content') return true;
      removed += 1;
      return false;
    });
    if (content.length === item.content.length) {
      input.push(item);
    } else if (content.length > 0) {
      input.push({ ...item, content });
    }
  }

  if (removed > 0) body.input = input;
  return removed;
}

function deepDeleteEncryptedContent(node: unknown): number {
  let removed = 0;
  if (Array.isArray(node)) {
    for (const item of node) removed += deepDeleteEncryptedContent(item);
    return removed;
  }
  if (isPlainObject(node)) {
    if (isCompactionItem(node)) return 0;
    if ('encrypted_content' in node) {
      delete node.encrypted_content;
      removed += 1;
    }
    for (const key of Object.keys(node)) {
      removed += deepDeleteEncryptedContent(node[key]);
    }
  }
  return removed;
}

export function omitReplayReasoning(
  input: unknown[],
  shouldOmit: (item: Record<string, unknown>) => boolean,
): unknown[] {
  const omit = (item: unknown): item is Record<string, unknown> =>
    isPlainObject(item) && item.type === 'reasoning' && shouldOmit(item);
  if (!input.some(omit)) return input;

  const removedIds = new Set<string>();
  const kept = input.filter(item => {
    if (!omit(item)) return true;
    if (typeof item.id === 'string') removedIds.add(item.id);
    return false;
  });
  if (!removedIds.size) return kept;
  for (const item of kept) {
    if (isPlainObject(item) && item.type !== 'item_reference' && typeof item.id === 'string') {
      removedIds.delete(item.id);
    }
  }
  return kept.filter(item => !(
    isPlainObject(item) && item.type === 'item_reference' && typeof item.id === 'string'
    && removedIds.has(item.id)
  ));
}

function isCompactionShellWithoutBlob(item: unknown): boolean {
  if (!isPlainObject(item) || item.type !== 'compaction') return false;
  return typeof item.encrypted_content !== 'string' || item.encrypted_content.length === 0;
}

function dropEncryptedShellInputItems(body: unknown, dropReasoningShells: boolean): number {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return 0;

  const input = body.input;
  let kept = input.filter(item => !isCompactionShellWithoutBlob(item));
  if (dropReasoningShells) {
    const fullReplay = body.store === false && body.previous_response_id == null && body.conversation == null;
    kept = fullReplay
      ? omitReplayReasoning(kept, () => true)
      : kept.filter(item => !isPlainObject(item) || item.type !== 'reasoning');
  }
  if (kept.length !== input.length) body.input = kept;
  return input.length - kept.length;
}

export function stripEncryptedContentFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const removedAgentMessageParts = dropEncryptedAgentMessageContentParts(parsed);
  const removedKeys = deepDeleteEncryptedContent(parsed);
  const removedShells = dropEncryptedShellInputItems(parsed, removedKeys > 0);
  if (removedAgentMessageParts === 0 && removedKeys === 0 && removedShells === 0) return null;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

export function stripResponsesReasoningContentFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.input)) return null;
  const input = parsed.input.filter((item) => !(
    isPlainObject(item) && item.type === 'reasoning' && Array.isArray(item.content) &&
    item.content.some((part) => isPlainObject(part) && part.type === 'reasoning_text')
  ));
  if (input.length === parsed.input.length) return null;
  return Buffer.from(JSON.stringify({ ...parsed, input }), 'utf8');
}

function isImageGenerationType(type: unknown): boolean {
  if (typeof type !== 'string') return false;
  return type.startsWith('image_generation') || type.startsWith('imageGeneration');
}

function isImageGenerationItemWithoutId(item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  if (!isImageGenerationType(item.type)) return false;
  const id = item.id;
  return typeof id !== 'string' || id.trim().length === 0;
}

function deepDeleteImageGenerationItemsWithoutId(node: unknown, inResponsesInputArray = false): number {
  let removed = 0;
  if (Array.isArray(node)) {
    let writeIndex = 0;
    for (const item of node) {
      if (inResponsesInputArray && isImageGenerationItemWithoutId(item)) {
        removed += 1;
        continue;
      }
      removed += deepDeleteImageGenerationItemsWithoutId(item);
      node[writeIndex] = item;
      writeIndex += 1;
    }
    node.length = writeIndex;
    return removed;
  }
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      removed += deepDeleteImageGenerationItemsWithoutId(node[key], key === 'input');
    }
  }
  return removed;
}

export function stripImageGenerationItemsWithoutIdFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const removed = deepDeleteImageGenerationItemsWithoutId(parsed);
  if (removed === 0) return null;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

const RESPONSES_ITEM_ID_PREFIXES = new Map([
  ['message', 'msg_'],
  ['reasoning', 'rs_'],
  ['custom_tool_call', 'ctc_'],
  ['custom_tool_call_output', 'ctco_'],
  ['function_call', 'fc_'],
  ['function_call_output', 'fco_'],
]);

const TOOL_ITEM_PREFIX = /^(?:fc|fco|ctc|ctco)_/i;
const LEGACY_TOOL_ITEM_PREFIX = /^(?:call|msg)_/i;
const EXPECTED_TOOL_ITEM_PREFIX = /^(?:fc|fco|ctc|ctco)$/i;

function hasNonCanonicalResponsesItemId(item: unknown): item is Record<string, unknown> {
  if (!isPlainObject(item) || typeof item.type !== 'string') return false;
  const prefix = RESPONSES_ITEM_ID_PREFIXES.get(item.type);
  const id = item.id;
  if (!prefix || typeof id !== 'string' || !id || id.startsWith(prefix)) return false;
  if (TOOL_ITEM_PREFIX.test(prefix) && (TOOL_ITEM_PREFIX.test(id) || LEGACY_TOOL_ITEM_PREFIX.test(id))) return false;
  return true;
}

function deleteNonCanonicalResponsesInputIds(body: unknown): number {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return 0;
  let removed = 0;
  for (const item of body.input) {
    if (hasNonCanonicalResponsesItemId(item)) {
      delete item.id;
      removed += 1;
    }
  }
  return removed;
}

export function stripNonCanonicalResponsesItemIdsFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const removed = deleteNonCanonicalResponsesInputIds(parsed);
  if (removed === 0) return null;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

export const RESPONSES_ITEM_ID_MAX_LENGTH = 64;

export function shortenResponsesItemId(id: string): string {
  if (id.length <= RESPONSES_ITEM_ID_MAX_LENGTH) return id;
  const prefix = /^([A-Za-z]+)_/.exec(id)?.[1];
  const digest = createHash('sha256').update(id, 'utf8').digest('hex');
  if (!prefix) return digest.slice(0, RESPONSES_ITEM_ID_MAX_LENGTH);
  return `${prefix}_${digest}`.slice(0, RESPONSES_ITEM_ID_MAX_LENGTH);
}

function shortenOversizedResponsesInputIds(body: unknown): number {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return 0;
  let rewritten = 0;
  for (const item of body.input) {
    if (!isPlainObject(item) || typeof item.id !== 'string') continue;
    if (item.id.length <= RESPONSES_ITEM_ID_MAX_LENGTH) continue;
    item.id = shortenResponsesItemId(item.id);
    rewritten += 1;
  }
  return rewritten;
}

export function shortenOversizedResponsesItemIdsFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const rewritten = shortenOversizedResponsesInputIds(parsed);
  if (rewritten === 0) return null;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

function isEmptyThinkingBlock(block: unknown): boolean {
  if (!isPlainObject(block)) return false;
  if (block.type !== 'thinking') return false;
  const t = block.thinking;
  return typeof t !== 'string' || t.trim().length === 0;
}

export function stripEmptyThinkingFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return null;

  let removed = 0;
  const keptMessages: unknown[] = [];
  for (const msg of messages) {
    if (!isPlainObject(msg) || !Array.isArray(msg.content)) {
      keptMessages.push(msg);
      continue;
    }
    const keptContent = msg.content.filter((block) => {
      if (isEmptyThinkingBlock(block)) {
        removed += 1;
        return false;
      }
      return true;
    });
    if (keptContent.length === msg.content.length) {
      keptMessages.push(msg);
    } else if (keptContent.length === 0) {
    } else {
      keptMessages.push({ ...msg, content: keptContent });
    }
  }

  if (removed === 0) return null;
  parsed.messages = keptMessages;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

function isEmptyTextBlock(block: unknown): boolean {
  if (!isPlainObject(block)) return false;
  if (block.type !== 'text') return false;
  const t = block.text;
  return typeof t !== 'string' || t.trim().length === 0;
}

export function stripEmptyTextFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return null;

  let removed = 0;
  const keptMessages: unknown[] = [];
  for (const msg of messages) {
    if (!isPlainObject(msg) || !Array.isArray(msg.content)) {
      keptMessages.push(msg);
      continue;
    }
    const keptContent = msg.content.filter((block) => {
      if (isEmptyTextBlock(block)) {
        removed += 1;
        return false;
      }
      return true;
    });
    if (keptContent.length === msg.content.length) {
      keptMessages.push(msg);
    } else if (keptContent.length === 0) {
    } else {
      keptMessages.push({ ...msg, content: keptContent });
    }
  }

  if (removed === 0) return null;
  parsed.messages = keptMessages;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

export function stripEmptyAssistantMessagesFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return null;

  let changed = false;
  const keptMessages: unknown[] = [];
  for (const msg of messages) {
    if (!isPlainObject(msg) || msg.role !== 'assistant') {
      keptMessages.push(msg);
      continue;
    }
    const content = msg.content;
    if (typeof content === 'string') {
      if (content.trim().length === 0) {
        changed = true;
        continue;
      }
      keptMessages.push(msg);
      continue;
    }
    if (!Array.isArray(content)) {
      keptMessages.push(msg);
      continue;
    }
    const keptContent = content.filter((block) => !isEmptyThinkingBlock(block) && !isEmptyTextBlock(block));
    if (keptContent.length === 0) {
      changed = true;
      continue;
    }
    if (keptContent.length !== content.length) {
      changed = true;
      keptMessages.push({ ...msg, content: keptContent });
      continue;
    }
    keptMessages.push(msg);
  }

  if (!changed) return null;
  parsed.messages = keptMessages;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

const SUPPORTED_RESPONSES_EMPTY_ASSISTANT_KEYS = new Set([
  'type',
  'id',
  'role',
  'content',
  'status',
  'phase',
  'end_turn',
]);

function hasOnlySupportedResponsesEmptyAssistantMetadata(item: Record<string, unknown>): boolean {
  if (item.role !== 'assistant') return false;
  if (item.type !== undefined && item.type !== 'message') return false;
  if (['id', 'status', 'phase'].some((key) => item[key] !== undefined && typeof item[key] !== 'string')) {
    return false;
  }
  if (item.end_turn !== undefined && typeof item.end_turn !== 'boolean') return false;
  return Object.keys(item).every((key) => SUPPORTED_RESPONSES_EMPTY_ASSISTANT_KEYS.has(key));
}

function isBlankResponsesAssistantTextPart(part: unknown): boolean {
  return (
    isPlainObject(part)
    && (part.type === 'output_text' || part.type === 'text')
    && typeof part.text === 'string'
    && part.text.trim().length === 0
  );
}

const RESPONSES_ASSISTANT_SEGMENT_ITEM_TYPES = new Set([
  'reasoning',
  'function_call',
  'custom_tool_call',
  'tool_search_call',
  'web_search_call',
  'mcp_call',
  'image_generation_call',
  'local_shell_call',
  'shell_call',
  'computer_call',
  'file_search_call',
  'code_interpreter_call',
  'apply_patch_call',
  'agent_message',
]);

function isResponsesAssistantSegmentBoundary(item: unknown): boolean {
  if (!isPlainObject(item)) return true;
  if (typeof item.type === 'string' && RESPONSES_ASSISTANT_SEGMENT_ITEM_TYPES.has(item.type)) {
    return false;
  }
  if (item.role === 'assistant' && (item.type === undefined || item.type === 'message')) return false;
  return true;
}

export function stripEmptyResponsesAssistantMessagesFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.input)) return null;

  let changed = false;
  const processed: Array<{ item: unknown; droppedBlankAssistant: boolean }> = [];

  for (const item of parsed.input) {
    if (!isPlainObject(item) || item.role !== 'assistant' || (item.type !== undefined && item.type !== 'message')) {
      processed.push({ item, droppedBlankAssistant: false });
      continue;
    }
    const content = item.content;
    if (content === null) {
      if (hasOnlySupportedResponsesEmptyAssistantMetadata(item)) {
        changed = true;
        processed.push({ item: null, droppedBlankAssistant: true });
        continue;
      }
      processed.push({ item, droppedBlankAssistant: false });
      continue;
    }
    if (typeof content === 'string') {
      if (content.trim().length === 0 && hasOnlySupportedResponsesEmptyAssistantMetadata(item)) {
        changed = true;
        processed.push({ item: null, droppedBlankAssistant: true });
        continue;
      }
      processed.push({ item, droppedBlankAssistant: false });
      continue;
    }
    if (!Array.isArray(content)) {
      processed.push({ item, droppedBlankAssistant: false });
      continue;
    }
    const keptParts = content.filter((part) => !isBlankResponsesAssistantTextPart(part));
    if (keptParts.length === 0) {
      if (hasOnlySupportedResponsesEmptyAssistantMetadata(item)) {
        changed = true;
        processed.push({ item: null, droppedBlankAssistant: true });
        continue;
      }
      processed.push({ item, droppedBlankAssistant: false });
      continue;
    }
    if (keptParts.length !== content.length) {
      changed = true;
      processed.push({ item: { ...item, content: keptParts }, droppedBlankAssistant: false });
      continue;
    }
    processed.push({ item, droppedBlankAssistant: false });
  }

  if (!changed) return null;

  const keptInput: unknown[] = [];
  let cursor = 0;
  while (cursor < processed.length) {
    const entry = processed[cursor]!;
    if (!entry.droppedBlankAssistant && isResponsesAssistantSegmentBoundary(entry.item)) {
      keptInput.push(entry.item);
      cursor += 1;
      continue;
    }
    let end = cursor;
    let droppedAssistantInSegment = false;
    let hasNonReasoningAssistantItem = false;
    while (
      end < processed.length
      && (processed[end]!.droppedBlankAssistant || !isResponsesAssistantSegmentBoundary(processed[end]!.item))
    ) {
      const current = processed[end]!;
      if (current.droppedBlankAssistant) {
        droppedAssistantInSegment = true;
      } else if (!isPlainObject(current.item) || current.item.type !== 'reasoning') {
        hasNonReasoningAssistantItem = true;
      }
      end += 1;
    }
    for (let i = cursor; i < end; i += 1) {
      const current = processed[i]!;
      if (current.droppedBlankAssistant) continue;
      if (
        droppedAssistantInSegment
        && !hasNonReasoningAssistantItem
        && isPlainObject(current.item)
        && current.item.type === 'reasoning'
      ) {
        continue;
      }
      keptInput.push(current.item);
    }
    cursor = end;
  }

  parsed.input = keptInput;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

function isToolUseBlock(block: unknown): block is Record<string, unknown> & { id: string } {
  return (
    isPlainObject(block) &&
    block.type === 'tool_use' &&
    typeof block.id === 'string' &&
    block.id.length > 0
  );
}

function isToolResultBlock(
  block: unknown,
): block is Record<string, unknown> & { tool_use_id: string } {
  return (
    isPlainObject(block) &&
    block.type === 'tool_result' &&
    typeof block.tool_use_id === 'string' &&
    block.tool_use_id.length > 0
  );
}

const UNPARSED_TOOL_INPUT_KEY = '__unparsedToolInput';

function isToolInputParseFailure(text: string): boolean {
  const marker = 'InputValidationError:';
  const start = text.indexOf(marker);
  return start !== -1 && text.includes('could not be parsed as JSON', start + marker.length);
}

function hasUnparsedToolInput(input: unknown): boolean {
  return isPlainObject(input) && Object.prototype.hasOwnProperty.call(input, UNPARSED_TOOL_INPUT_KEY);
}

function isUnparsedToolUseBlock(block: unknown): block is Record<string, unknown> & { id: string } {
  return isToolUseBlock(block) && hasUnparsedToolInput(block.input);
}

function toolResultBlockText(block: Record<string, unknown>): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function stripUnparsedToolInputFromParsed(body: Record<string, unknown>): Record<string, unknown> | null {
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  const unparsedIds = new Set<string>();
  let changed = false;
  const keptMessages: unknown[] = [];
  for (const msg of messages) {
    if (!isPlainObject(msg) || !Array.isArray(msg.content)) {
      keptMessages.push(msg);
      continue;
    }
    let keptContent: unknown[];
    if (msg.role === 'assistant') {
      keptContent = msg.content.filter((block) => {
        if (isUnparsedToolUseBlock(block)) {
          unparsedIds.add(block.id);
          return false;
        }
        if (isToolUseBlock(block)) unparsedIds.delete(block.id);
        return true;
      });
    } else if (msg.role === 'user') {
      keptContent = msg.content.filter((block) => {
        if (!isToolResultBlock(block) || !unparsedIds.delete(block.tool_use_id)) return true;
        return block.is_error !== true || !isToolInputParseFailure(toolResultBlockText(block));
      });
    } else {
      keptMessages.push(msg);
      continue;
    }
    if (keptContent.length === msg.content.length) {
      keptMessages.push(msg);
      continue;
    }
    changed = true;
    if (keptContent.length > 0) keptMessages.push({ ...msg, content: keptContent });
  }
  if (!changed) return null;
  return { ...body, messages: keptMessages };
}

export function stripUnparsedToolInputFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const stripped = stripUnparsedToolInputFromParsed(parsed);
  if (stripped === null) return null;
  try {
    return Buffer.from(JSON.stringify(stripped), 'utf8');
  } catch {
    return null;
  }
}

export const stripUnparsedToolInput: RequestTransform = (body) => {
  if (!isPlainObject(body)) return null;
  return stripUnparsedToolInputFromParsed(body);
};

function dedupeToolUseIdsInMessages(messages: unknown[]): unknown[] | null {
  const counts = new Map<string, number>();
  for (const msg of messages) {
    if (!isPlainObject(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isToolUseBlock(block)) continue;
      counts.set(block.id, (counts.get(block.id) ?? 0) + 1);
    }
  }
  let hasDuplicate = false;
  for (const n of counts.values()) {
    if (n > 1) {
      hasDuplicate = true;
      break;
    }
  }
  if (!hasDuplicate) return null;

  const usedIds = new Set(counts.keys());
  const renameByOccurrence = new Map<string, string>();
  const callSeen = new Map<string, number>();
  for (const msg of messages) {
    if (!isPlainObject(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isToolUseBlock(block)) continue;
      const n = (callSeen.get(block.id) ?? 0) + 1;
      callSeen.set(block.id, n);
      if (n === 1) continue;
      let suffix = n;
      let candidate = `${block.id}_${suffix}`;
      while (usedIds.has(candidate)) {
        suffix += 1;
        candidate = `${block.id}_${suffix}`;
      }
      usedIds.add(candidate);
      renameByOccurrence.set(`${block.id} ${n}`, candidate);
    }
  }

  const callWriteSeen = new Map<string, number>();
  const resultSeen = new Map<string, number>();
  const nextMessages = messages.map((msg) => {
    if (!isPlainObject(msg) || !Array.isArray(msg.content)) return msg;
    let msgChanged = false;
    const nextContent = msg.content.map((block) => {
      if (msg.role === 'assistant' && isToolUseBlock(block)) {
        const n = (callWriteSeen.get(block.id) ?? 0) + 1;
        callWriteSeen.set(block.id, n);
        const renamed = renameByOccurrence.get(`${block.id} ${n}`);
        if (renamed === undefined) return block;
        msgChanged = true;
        return { ...block, id: renamed };
      }
      if (msg.role === 'user' && isToolResultBlock(block)) {
        const n = (resultSeen.get(block.tool_use_id) ?? 0) + 1;
        resultSeen.set(block.tool_use_id, n);
        const renamed = renameByOccurrence.get(`${block.tool_use_id} ${n}`);
        if (renamed === undefined) return block;
        msgChanged = true;
        return { ...block, tool_use_id: renamed };
      }
      return block;
    });
    return msgChanged ? { ...msg, content: nextContent } : msg;
  });
  return nextMessages;
}

export function dedupeDuplicateToolUseIdsFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return null;
  const nextMessages = dedupeToolUseIdsInMessages(messages);
  if (nextMessages === null) return null;
  parsed.messages = nextMessages;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

export const dedupeDuplicateToolUseIds: RequestTransform = (body) => {
  if (!isPlainObject(body)) return null;
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  const nextMessages = dedupeToolUseIdsInMessages(messages);
  if (nextMessages === null) return null;
  return { ...body, messages: nextMessages };
};

const SYNTHETIC_TOOL_RESULT_TEXT =
  'Tool result is not available in the current context. Do not assume the tool completed successfully.';

function findLastConversationIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isPlainObject(msg)) return i;
    if (msg.role === 'assistant' || !Array.isArray(msg.content)) return i;
    if (msg.role === 'user' && msg.content.some((block) => !isToolResultBlock(block))) return i;
  }
  return -1;
}

function leadingToolResultCount(content: unknown[]): number {
  let k = 0;
  while (k < content.length && isToolResultBlock(content[k])) k += 1;
  return k;
}

function repairToolExchangeAdjacencyInMessages(messages: unknown[]): unknown[] | null {
  const callIds = new Set<string>();
  for (const msg of messages) {
    if (!isPlainObject(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (isToolUseBlock(block)) callIds.add(block.id);
    }
  }
  const resultPool = new Map<string, Array<{ msgIdx: number; blockIdx: number }>>();
  const drops: Array<{ msgIdx: number; blockIdx: number }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isPlainObject(msg) || msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    for (let b = 0; b < msg.content.length; b++) {
      const block = msg.content[b];
      if (!isToolResultBlock(block)) continue;
      if (!callIds.has(block.tool_use_id)) {
        drops.push({ msgIdx: i, blockIdx: b });
        continue;
      }
      const list = resultPool.get(block.tool_use_id) ?? [];
      list.push({ msgIdx: i, blockIdx: b });
      resultPool.set(block.tool_use_id, list);
    }
  }

  const lastConversationIndex = findLastConversationIndex(messages);
  const consumed = new Set<string>();
  const insertPlans = new Map<number, Map<number, unknown>>();
  const recordInsert = (assistantIdx: number, callBlockIdx: number, block: unknown) => {
    const plan = insertPlans.get(assistantIdx) ?? new Map<number, unknown>();
    plan.set(callBlockIdx, block);
    insertPlans.set(assistantIdx, plan);
  };
  const missingCalls: Array<{ i: number; id: string; trailing: boolean; callBlockIdx: number }> = [];
  for (let i = 0; i <= lastConversationIndex; i++) {
    const msg = messages[i];
    if (!isPlainObject(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    const trailing = i >= lastConversationIndex;
    const nextMsg = messages[i + 1];
    const nextContent =
      isPlainObject(nextMsg) && nextMsg.role === 'user' && Array.isArray(nextMsg.content)
        ? nextMsg.content
        : null;
    for (let cb = 0; cb < msg.content.length; cb++) {
      const block = msg.content[cb];
      if (!isToolUseBlock(block)) continue;
      const id = block.id;
      let hit: { msgIdx: number; blockIdx: number } | undefined;
      if (nextContent !== null) {
        for (let b = 0; b < nextContent.length; b++) {
          const cand = nextContent[b];
          if (isToolResultBlock(cand) && cand.tool_use_id === id && !consumed.has(`${i + 1}:${b}`)) {
            hit = { msgIdx: i + 1, blockIdx: b };
            break;
          }
        }
      }
      if (hit !== undefined) {
        consumed.add(`${hit.msgIdx}:${hit.blockIdx}`);
        if (!trailing && hit.blockIdx >= leadingToolResultCount(nextContent!)) {
          drops.push(hit);
          recordInsert(i, cb, nextContent![hit.blockIdx]);
        }
      } else {
        missingCalls.push({ i, id, trailing, callBlockIdx: cb });
      }
    }
  }

  const callIndicesById = new Map<string, number[]>();
  for (let i = 0; i <= lastConversationIndex; i++) {
    const msg = messages[i];
    if (!isPlainObject(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isToolUseBlock(block)) continue;
      const list = callIndicesById.get(block.id) ?? [];
      list.push(i);
      callIndicesById.set(block.id, list);
    }
  }
  for (const mc of missingCalls) {
    const pool = resultPool.get(mc.id) ?? [];
    const indices = callIndicesById.get(mc.id) ?? [];
    let nextIdx = Number.POSITIVE_INFINITY;
    for (const idx of indices) {
      if (idx > mc.i) {
        nextIdx = idx;
        break;
      }
    }
    let hit: { msgIdx: number; blockIdx: number } | undefined;
    for (const cand of pool) {
      const key = `${cand.msgIdx}:${cand.blockIdx}`;
      if (consumed.has(key)) continue;
      if (cand.msgIdx <= mc.i || cand.msgIdx >= nextIdx) continue;
      hit = cand;
      break;
    }
    if (hit !== undefined) {
      consumed.add(`${hit.msgIdx}:${hit.blockIdx}`);
      if (!mc.trailing) {
        drops.push(hit);
        const srcMsg = messages[hit.msgIdx] as Record<string, unknown>;
        recordInsert(mc.i, mc.callBlockIdx, (srcMsg.content as unknown[])[hit.blockIdx]);
      }
    } else if (!mc.trailing) {
      recordInsert(mc.i, mc.callBlockIdx, {
        type: 'tool_result',
        tool_use_id: mc.id,
        content: SYNTHETIC_TOOL_RESULT_TEXT,
      });
    }
  }
  for (const pool of resultPool.values()) {
    for (const cand of pool) {
      const key = `${cand.msgIdx}:${cand.blockIdx}`;
      if (consumed.has(key)) continue;
      drops.push(cand);
      consumed.add(key);
    }
  }
  const insertBlocksAfter = new Map<number, unknown[]>();
  for (const [assistantIdx, plan] of insertPlans) {
    insertBlocksAfter.set(
      assistantIdx,
      [...plan.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block),
    );
  }

  if (drops.length === 0 && insertBlocksAfter.size === 0) return null;

  const dropsByMsg = new Map<number, Set<number>>();
  for (const d of drops) {
    const set = dropsByMsg.get(d.msgIdx) ?? new Set<number>();
    set.add(d.blockIdx);
    dropsByMsg.set(d.msgIdx, set);
  }
  const prependByMsg = new Map<number, unknown[]>();
  const out: unknown[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    let current = msg;
    if (isPlainObject(msg) && msg.role === 'user') {
      const dropsHere = dropsByMsg.get(i);
      const prepend = prependByMsg.get(i);
      if (Array.isArray(msg.content) && (dropsHere !== undefined || prepend !== undefined)) {
        const filtered = dropsHere ? msg.content.filter((_, b) => !dropsHere.has(b)) : [...msg.content];
        const k = leadingToolResultCount(filtered);
        const content = [...filtered.slice(0, k), ...(prepend ?? []), ...filtered.slice(k)];
        if (content.length === 0) continue;
        current = { ...msg, content };
      } else if (typeof msg.content === 'string' && prepend !== undefined) {
        const text = msg.content.trim().length > 0 ? [{ type: 'text', text: msg.content }] : [];
        current = { ...msg, content: [...prepend, ...text] };
      }
    }
    out.push(current);
    const inserts = insertBlocksAfter.get(i);
    if (inserts !== undefined && inserts.length > 0) {
      const next = messages[i + 1];
      if (isPlainObject(next) && next.role === 'user') {
        prependByMsg.set(i + 1, [...(prependByMsg.get(i + 1) ?? []), ...inserts]);
      } else {
        out.push({ role: 'user', content: inserts });
      }
    }
  }
  return out;
}

export function repairToolExchangeAdjacencyFromBody(rawBody: Buffer): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const messages = parsed.messages;
  if (!Array.isArray(messages)) return null;
  const nextMessages = repairToolExchangeAdjacencyInMessages(messages);
  if (nextMessages === null) return null;
  parsed.messages = nextMessages;
  try {
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return null;
  }
}

export const repairToolExchangeAdjacency: RequestTransform = (body) => {
  if (!isPlainObject(body)) return null;
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  const nextMessages = repairToolExchangeAdjacencyInMessages(messages);
  if (nextMessages === null) return null;
  return { ...body, messages: nextMessages };
};

export function repairToolExchangeStructureFromBody(rawBody: Buffer): Buffer | null {
  const afterRepair = repairToolExchangeAdjacencyFromBody(rawBody);
  const stage1 = afterRepair ?? rawBody;
  const afterDedupe = dedupeDuplicateToolUseIdsFromBody(stage1);
  if (afterRepair === null && afterDedupe === null) return null;
  return afterDedupe ?? stage1;
}

const stripGpt54: ModelStripHandler = (body) => {
  const next: Record<string, unknown> = { ...body };
  delete next.output_config;
  return next;
};

const stripGpt54Mini: ModelStripHandler = (body) => {
  const next: Record<string, unknown> = { ...body };
  delete next.output_config;
  return next;
};

const TOOL_RESULT_IMAGE_OMITTED_TEXT =
  '[image omitted: this tool returned an image, but the current model is text-only, '
  + 'so the image could not be delivered. Do NOT guess or fabricate what the image '
  + 'contains. Tell the user the image could not be delivered to the current model, '
  + 'and ask them to paste the relevant content as text or switch to a vision-capable '
  + 'model.]';

export function replaceToolResultImagesWithNotice(
  body: Record<string, unknown>,
  noticeText = TOOL_RESULT_IMAGE_OMITTED_TEXT,
): Record<string, unknown> | null {
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;

  let replaced = 0;
  const nextMessages = messages.map((msg) => {
    if (!isPlainObject(msg) || !Array.isArray(msg.content)) return msg;
    let msgChanged = false;
    const nextContent = msg.content.map((block) => {
      if (!isPlainObject(block) || block.type !== 'tool_result' || !Array.isArray(block.content)) {
        return block;
      }
      let blockChanged = false;
      const nextInner = block.content.map((inner) => {
        if (!isPlainObject(inner) || inner.type !== 'image') return inner;
        replaced += 1;
        blockChanged = true;
        return { type: 'text', text: noticeText };
      });
      if (!blockChanged) return block;
      msgChanged = true;
      return { ...block, content: nextInner };
    });
    return msgChanged ? { ...msg, content: nextContent } : msg;
  });

  if (replaced === 0) return null;
  return { ...body, messages: nextMessages };
}

export function replaceResponsesToolResultImagesWithNotice(
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!Array.isArray(body.input)) return null;
  let changed = false;
  const input = body.input.map((item: unknown) => {
    if (!isPlainObject(item)
      || (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output')
      || !Array.isArray(item.output)) return item;
    let outputChanged = false;
    const output = item.output.map((part: unknown) => {
      if (!isPlainObject(part) || (part.type !== 'input_image' && part.type !== 'image_url')) return part;
      outputChanged = true;
      return { type: 'input_text', text: TOOL_RESULT_IMAGE_OMITTED_TEXT };
    });
    if (!outputChanged) return item;
    changed = true;
    return { ...item, output };
  });
  return changed ? { ...body, input } : null;
}

const OVERSIZED_IMAGE_OMITTED_TEXT =
  '[Earlier image omitted to keep this request within the provider size limit. '
  + 'Do not infer its contents; ask the user to resend it if it is needed.]';

interface OversizedImageCandidate {
  container: unknown[];
  index: number;
  replacement: Record<string, string>;
  priority: number;
  age: number;
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function collectOversizedAnthropicImages(
  messages: unknown[],
  candidates: OversizedImageCandidate[],
): void {
  let newestToolResultCandidateIndex = -1;
  let latestUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!isPlainObject(message) || message.role !== 'user') continue;
    const content = message.content;
    const isPrompt = !Array.isArray(content)
      || content.some((block) => !isPlainObject(block) || block.type !== 'tool_result');
    if (isPrompt) {
      latestUserIndex = i;
      break;
    }
  }

  const scan = (content: unknown[], messageIndex: number, inToolResult: boolean): void => {
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index];
      if (!isPlainObject(block)) continue;
      if (block.type === 'image') {
        if (messageIndex === latestUserIndex) continue;
        const candidate: OversizedImageCandidate = {
          container: content,
          index,
          replacement: { type: 'text', text: OVERSIZED_IMAGE_OMITTED_TEXT },
          priority: inToolResult ? 0 : 1,
          age: messageIndex,
        };
        candidates.push(candidate);
        if (
          inToolResult
          && (
            newestToolResultCandidateIndex < 0
            || candidate.age >= candidates[newestToolResultCandidateIndex].age
          )
        ) {
          newestToolResultCandidateIndex = candidates.length - 1;
        }
        continue;
      }
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        scan(block.content, messageIndex, true);
      }
    }
  };

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
    scan(message.content, messageIndex, false);
  }
  if (newestToolResultCandidateIndex >= 0) {
    candidates[newestToolResultCandidateIndex].priority = 2;
  }
}

function isResponsesUserMessage(item: Record<string, unknown>): boolean {
  return item.role === 'user' && (item.type === 'message' || item.type === undefined);
}

function collectOversizedOpenAiChatImages(
  messages: unknown[],
  candidates: OversizedImageCandidate[],
): void {
  let latestUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (isPlainObject(message) && message.role === 'user') {
      latestUserIndex = i;
      break;
    }
  }

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
    for (let index = 0; index < message.content.length; index += 1) {
      const block = message.content[index];
      if (!isPlainObject(block) || block.type !== 'image_url') continue;
      if (messageIndex === latestUserIndex) continue;
      candidates.push({
        container: message.content,
        index,
        replacement: { type: 'text', text: OVERSIZED_IMAGE_OMITTED_TEXT },
        priority: 1,
        age: messageIndex,
      });
    }
  }
}

function collectOversizedResponsesImages(
  input: unknown[],
  candidates: OversizedImageCandidate[],
): void {
  let latestUserIndex = -1;
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (isPlainObject(item) && isResponsesUserMessage(item)) {
      latestUserIndex = i;
      break;
    }
  }

  for (let itemIndex = 0; itemIndex < input.length; itemIndex += 1) {
    const item = input[itemIndex];
    if (!isPlainObject(item)) continue;
    const content = Array.isArray(item.content) ? item.content : null;
    if (!content) continue;
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index];
      if (!isPlainObject(block) || block.type !== 'input_image') continue;
      if (itemIndex === latestUserIndex) continue;
      candidates.push({
        container: content,
        index,
        replacement: { type: 'input_text', text: OVERSIZED_IMAGE_OMITTED_TEXT },
        priority: 1,
        age: itemIndex,
      });
    }
  }
}

export function compactOversizedImageHistory(
  body: Record<string, unknown>,
  targetBytes: number,
): Record<string, unknown> | null {
  if (!Number.isFinite(targetBytes) || targetBytes <= 0) return null;

  const candidates: OversizedImageCandidate[] = [];
  if (Array.isArray(body.messages)) {
    collectOversizedAnthropicImages(body.messages, candidates);
    collectOversizedOpenAiChatImages(body.messages, candidates);
  }
  if (Array.isArray(body.input)) {
    collectOversizedResponsesImages(body.input, candidates);
  }
  if (candidates.length === 0) return null;

  let estimatedBytes: number;
  try {
    estimatedBytes = jsonByteLength(body);
  } catch {
    return null;
  }
  if (estimatedBytes <= targetBytes) return null;

  candidates.sort((a, b) => a.priority - b.priority || a.age - b.age);
  let replaced = 0;
  for (const candidate of candidates) {
    const previousBytes = jsonByteLength(candidate.container[candidate.index]);
    const replacementBytes = jsonByteLength(candidate.replacement);
    candidate.container[candidate.index] = candidate.replacement;
    estimatedBytes += replacementBytes - previousBytes;
    replaced += 1;
    if (estimatedBytes <= targetBytes) break;
  }

  return replaced > 0 ? body : null;
}

const stripGlm52: ModelStripHandler = (body) => replaceToolResultImagesWithNotice(body);

const STRIP_HANDLERS: Readonly<Record<string, ModelStripHandler>> = {
  'gpt-5.4': stripGpt54,
  'gpt-5.4-mini': stripGpt54Mini,
  'codex/gpt-5.4': stripGpt54,
  'openai-codex/gpt-5.4': stripGpt54,
  'glm-5.2': stripGlm52,
  'z-ai/glm-5.2': stripGlm52,
  'glm-5.2[1m]': stripGlm52,
  'z-ai/glm-5.2[1m]': stripGlm52,
};

export const stripNonAnthropicFields: RequestTransform = (body) => {
  if (!isPlainObject(body)) return null;

  const model = body.model;
  if (typeof model !== 'string' || model.length === 0) return null;

  const handler = STRIP_HANDLERS[model];
  if (!handler) return null;

  return handler(body);
};

export function createActiveStripTransform(opts: {
  controller: ThreadStripController;
  enabled: () => boolean;
  strip: (rawBody: Buffer) => Buffer | null;
  threadIdHeaders?: readonly string[];
  scopeByUpstream?: boolean;
}): RequestTransform {
  const threadIdHeaders = opts.threadIdHeaders ?? DEFAULT_THREAD_ID_HEADERS;
  return (body: unknown, ctx: RequestTransformCtx): unknown | null => {
    if (!opts.enabled()) return null;
    if (!isPlainObject(body)) return null;

    const threadId = selectedHeaderValue(ctx.headers, threadIdHeaders);
    const model = body.model;
    if (!threadId || typeof model !== 'string' || model.length === 0) return null;
    opts.controller.reconcile(threadId, model, opts.scopeByUpstream ? ctx.upstreamBase : undefined);
    if (!opts.controller.shouldStrip(threadId)) return null;

    const stripped = opts.strip(Buffer.from(JSON.stringify(body), 'utf8'));
    if (!stripped) return null;

    try {
      return JSON.parse(stripped.toString('utf8'));
    } catch {
      return null;
    }
  };
}

const INVALID_ENCRYPTED_CONTENT_RE =
  /invalid_encrypted_content|invalid-argument[\s\S]{0,160}encrypted_content|could not decrypt(?: the provided)? encrypted_content|encrypted content(?: for item [^\r\n]{1,128})? could not be (?:decrypted|verified|parsed)/i;

const EMPTY_THINKING_RE = /each thinking block must contain (?:non-whitespace )?thinking\b/i;

const EMPTY_TEXT_RE = /text content blocks must (?:be non-empty|contain non-whitespace text)/i;

const EMPTY_ASSISTANT_MESSAGE_RE = /with role 'assistant' must not be empty/i;

const EMPTY_RESPONSES_ASSISTANT_RE =
  /text content blocks must (?:be non-empty|contain non-whitespace text)|with role ['"`]?assistant['"`]? must not be empty|assistant message(?:s)? must (?:not be empty|have (?:non-empty|non-whitespace) content)|(?:empty|blank)\s+(?:assistant\s+message|output_text|text\s+content\s+block)|(?:input|messages)\[\d+\]\.content(?:\[\d+\](?:\.text)?)?[^"\r\n]{0,80}(?:must (?:be non-empty|not be empty|contain non-whitespace)|cannot be empty|is empty)/i;

const OPAQUE_500_NON_HISTORY_ERROR_RE =
  /(?<![a-z0-9])(?:rate[_\s-]?limit|too[_\s-]+many[_\s-]+requests|usage[_\s-]?limit|quota|insufficient|budget|billing|overloaded|at[_\s-]+capacity|service[_\s-]+unavailable|bad[_\s-]+gateway|gateway[_\s-]+timeout|timed?[_\s-]*out|authentication|unauthorized|forbidden|invalid[_\s-]?api[_\s-]?key|context[_\s-]?(?:length|window)|maximum[_\s-]+context)(?![a-z0-9])/i;

const RESPONSES_ITEM_ID_PREFIX_RE =
  /Invalid\s+\\?["']input\[\d+\]\.id\\?["']:\s*\\?["']([^"'\\]+)\\?["']\.?\s+Expected an ID that begins with \\?["'](msg|rs|ctc|ctco|fc|fco)_?\\?["']/i;

const RESPONSES_ITEM_ID_LENGTH_RE =
  /input\[\d+\]\.id\\?["']?[\s\S]{0,120}?(?:string too long|string_above_max_length)|string_above_max_length[\s\S]{0,120}?input\[\d+\]\.id/i;

const RESPONSES_REASONING_CONTENT_RE =
  /Invalid\s+\\?["']input\[\d+\]\.content\\?["']:\s*array too long\.\s*Expected an array with maximum length 0, but got an array with length [1-9]\d* instead\./i;

const IMAGE_GENERATION_WITHOUT_ID_RE =
  /image generation items without [`']?id[`']? are not supported/i;

const TOOL_USE_PROVIDER_SPECIFIC_FIELDS_RE =
  /\.tool_use\.provider_specific_fields[^"\r\n|]*extra inputs are not permitted|extra inputs are not permitted[^"\r\n|]*\.tool_use\.provider_specific_fields/i;

function matchesDuplicateToolUseIdError(text: string): boolean {
  const lower = text.toLowerCase();
  const idx = lower.indexOf('tool_use');
  return idx >= 0 && lower.indexOf('ids must be unique', idx + 'tool_use'.length) >= 0;
}

const TOOL_EXCHANGE_ADJACENCY_RE =
  /tool_call_id[\s\S]*not found|unexpected\s+`?tool_use_id`?[\s\S]*tool_result|unexpected\s+`?tool_result|`?tool_use`?\s+ids were found without|tool_call_ids? did not have response messages|role\s+['"`]?tool['"`]?\s+must be a response to a preceding message/i;

export function createEncryptedContentRecoveryRule(opts: {
  enabled: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
}): RecoveryRule {
  return {
    id: 'encrypted_content',
    enabled: opts.enabled,
    matches: (text) => INVALID_ENCRYPTED_CONTENT_RE.test(text),
    strip: stripEncryptedContentFromBody,
    unrecoverableCode: (body) => {
      if (stripEncryptedContentFromBody(body)) return null;
      try {
        const input = JSON.parse(body.toString('utf8')).input;
        return Array.isArray(input) && input.some((item) => item?.type === 'compaction' &&
          typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0)
          ? 'CINDY_ENCRYPTED_COMPACTION_INCOMPATIBLE' : null;
      } catch {
        return null;
      }
    },
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createResponsesReasoningContentRecoveryRule(opts: {
  onRetry?: (threadId: string, model: string) => void;
} = {}): RecoveryRule {
  return {
    id: 'responses_reasoning_content',
    useUpstreamModel: true,
    enabled: () => true,
    matches: (text) => RESPONSES_REASONING_CONTENT_RE.test(text),
    strip: stripResponsesReasoningContentFromBody,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
    onRetry: opts.onRetry,
  };
}

function isResponsesToolOutput(item: unknown): item is { output: unknown[] } {
  return isPlainObject(item)
    && (item.type === 'custom_tool_call_output' || item.type === 'function_call_output')
    && Array.isArray(item.output);
}

function isInputAudio(part: unknown): boolean {
  return isPlainObject(part) && part.type === 'input_audio';
}

export function hasResponsesToolAudio(body: unknown): boolean {
  return isPlainObject(body) && Array.isArray(body.input)
    && body.input.some(item => isResponsesToolOutput(item) && item.output.some(isInputAudio));
}

function replaceResponsesToolAudio(input: unknown[], notice: string): boolean {
  let changed = false;
  for (const item of input) {
    if (!isResponsesToolOutput(item)) continue;
    item.output = item.output.map((part: unknown) => {
      if (!isInputAudio(part)) return part;
      changed = true;
      return { type: 'input_text', text: notice };
    });
  }
  return changed;
}

export function stripResponsesToolAudioFromBody(rawBody: Buffer): Buffer | null {
  let body: unknown;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  if (!isPlainObject(body) || !Array.isArray(body.input)) return null;
  return replaceResponsesToolAudio(body.input, '[Audio omitted: this model does not accept audio input.]')
    ? Buffer.from(JSON.stringify(body), 'utf8') : null;
}

function stripHistoricalResponsesToolAudioFromBody(rawBody: Buffer): Buffer | null {
  let body: unknown;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  if (!isPlainObject(body) || !Array.isArray(body.input)
    || body.previous_response_id != null || body.conversation != null) return null;

  for (let index = body.input.length - 1; index >= 0; index -= 1) {
    const item: unknown = body.input[index];
    if (!isPlainObject(item) || item.role !== 'user') continue;
    if (!isResponsesUserMessage(item)) return null;
    const content = item.content;
    const hasContent = typeof content === 'string' ? content.trim().length > 0
      : Array.isArray(content) && content.some(part => isPlainObject(part) && (
        (part.type === 'input_text' && typeof part.text === 'string' && part.text.trim().length > 0)
        || part.type === 'input_audio' || part.type === 'input_image' || part.type === 'input_file'
      ));
    if (!hasContent) return null;
    const changed = replaceResponsesToolAudio(body.input.slice(0, index),
      '[Historical tool audio omitted after the upstream rejected the combined audio input size. Re-read the recording if needed.]');
    return changed ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  }
  return null;
}

export function createResponsesCumulativeAudioRecoveryRule(): RecoveryRule {
  return {
    id: 'responses_cumulative_audio',
    enabled: () => true,
    matches: text => /\bThe combined audio input is too large\./i.test(text),
    strip: stripHistoricalResponsesToolAudioFromBody,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}

function isUnsupportedResponsesAudioInput(text: string): boolean {
  if (!/Audio input is not supported/i.test(text)) return false;
  const details = text.trim().replace(/^Bad request\r?\n/i, '');
  const unsupported = /^Audio input is not supported for this request\.$/i;
  if (!details.startsWith('{')) {
    return unsupported.test(details.replace(/^(?:(?:unsupported_parameter|codex_unsupported_capability)\r?\n)?(?:invalid_request_error\r?\n)?/, ''));
  }
  let frame: unknown;
  try { frame = JSON.parse(details); } catch { return false; }
  if (!isPlainObject(frame) || (frame.status != null && frame.status !== 400 && frame.status !== 422)) return false;
  const error = frame.error ?? (isPlainObject(frame.response) ? frame.response.error : frame);
  return isPlainObject(error)
    && (error.type == null || error.type === 'invalid_request_error')
    && (error.param == null || error.param === 'input')
    && (error.code == null || error.code === 'unsupported_parameter' || error.code === 'codex_unsupported_capability')
    && typeof error.message === 'string' && unsupported.test(error.message);
}

export function createResponsesToolAudioRecoveryRule(opts: {
  onRetry?: RecoveryRule['onRetry'];
} = {}): RecoveryRule {
  return {
    id: 'responses_tool_audio',
    enabled: () => true,
    matches: text => /\bAudio input is not available\./i.test(text) || isUnsupportedResponsesAudioInput(text),
    strip: stripResponsesToolAudioFromBody,
    useUpstreamModel: true,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
    onRetry: opts.onRetry,
  };
}

export function createImageGenerationIdRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'image_generation_id',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => IMAGE_GENERATION_WITHOUT_ID_RE.test(text),
    strip: stripImageGenerationItemsWithoutIdFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createResponsesItemIdPrefixRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'responses_item_id_prefix',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => {
      const match = RESPONSES_ITEM_ID_PREFIX_RE.exec(text);
      if (!match) return false;
      const [, id = '', prefix = ''] = match;
      return !TOOL_ITEM_PREFIX.test(id)
        && !(EXPECTED_TOOL_ITEM_PREFIX.test(prefix) && LEGACY_TOOL_ITEM_PREFIX.test(id));
    },
    strip: stripNonCanonicalResponsesItemIdsFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createResponsesItemIdLengthRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'responses_item_id_length',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => RESPONSES_ITEM_ID_LENGTH_RE.test(text),
    strip: shortenOversizedResponsesItemIdsFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createToolUseProviderSpecificFieldsRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'tool_use_provider_specific_fields',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => TOOL_USE_PROVIDER_SPECIFIC_FIELDS_RE.test(text),
    strip: stripToolUseProviderSpecificFieldsFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createEmptyThinkingRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'empty_thinking',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => EMPTY_THINKING_RE.test(text),
    strip: stripEmptyThinkingFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createEmptyTextRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'empty_text',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => EMPTY_TEXT_RE.test(text),
    strip: stripEmptyTextFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createEmptyAssistantMessageRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'empty_assistant_message',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => EMPTY_ASSISTANT_MESSAGE_RE.test(text),
    strip: stripEmptyAssistantMessagesFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createEmptyResponsesAssistantMessageRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: RecoveryRule['onRetry'];
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'empty_responses_assistant_message',
    enabled: opts.enabled ?? (() => true),
    statusCodes: [400, 422, 500],
    boundedErrorBody: true,
    matches: (text) => EMPTY_RESPONSES_ASSISTANT_RE.test(text),
    strip: stripEmptyResponsesAssistantMessagesFromBody,
    useUpstreamModel: true,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createEmptyResponsesAssistantOpaque500RecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: RecoveryRule['onRetry'];
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'empty_responses_assistant_opaque_500',
    enabled: opts.enabled ?? (() => true),
    statusCodes: [500],
    boundedErrorBody: true,
    matches: (text) => !OPAQUE_500_NON_HISTORY_ERROR_RE.test(text),
    strip: stripEmptyResponsesAssistantMessagesFromBody,
    useUpstreamModel: true,
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createDuplicateToolUseIdRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'duplicate_tool_use_id',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => matchesDuplicateToolUseIdError(text),
    strip: repairToolExchangeStructureFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createToolExchangeAdjacencyRecoveryRule(opts: {
  enabled?: () => boolean;
  onRetry?: (threadId: string, model: string) => void;
  threadIdHeaders?: readonly string[];
} = {}): RecoveryRule {
  return {
    id: 'tool_exchange_adjacency',
    enabled: opts.enabled ?? (() => true),
    matches: (text) => TOOL_EXCHANGE_ADJACENCY_RE.test(text),
    strip: repairToolExchangeStructureFromBody,
    onRetry: opts.onRetry,
    threadIdHeaders: opts.threadIdHeaders,
  };
}

export function createAnthropicContextManagementRecoveryRule(): RecoveryRule {
  return {
    id: 'anthropic_context_management',
    enabled: () => true,
    matches: (text) => /(?:^|[\s"'])context_management\s*:\s*extra inputs are not permitted\b/i.test(text),
    strip: (body) => {
      try {
        const parsed: unknown = JSON.parse(body.toString('utf8'));
        if (!isPlainObject(parsed) || !Array.isArray(parsed.messages) || !('context_management' in parsed)) return null;
        const next = { ...parsed };
        delete next.context_management;
        return Buffer.from(JSON.stringify(next), 'utf8');
      } catch {
        return null;
      }
    },
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}
