import {
  isResponsesImageContentPartType,
  UnsupportedResponsesFeatureError,
  type ChatAssistantMessage,
  type ChatAudioInput,
  type ChatBridgeCapabilities,
  type ChatCompletionsRequest,
  type ChatDeveloperRole,
  type ChatFileInput,
  type ChatImageInput,
  type ChatMessage,
  type ChatPassthroughField,
  type ChatReasoningHistoryField,
  type ChatToolCallExtraContent,
  type ChatUserContentPart,
  type ResponsesInputItem,
  type ResponsesRequest,
} from './types.js';
import { ChatBridgeToolContext } from './tool-context.js';

const TOOL_CALL_REASONING_PLACEHOLDER = 'tool call';
const GOOGLE_THOUGHT_SIGNATURE_PLACEHOLDER = 'skip_thought_signature_validator';
const TOOL_RESULT_MEDIA_MOVED_MARKER = '[media moved to the following user message]';
const TOOL_RESULT_MEDIA_OMITTED_MARKER =
  '[media omitted: the current model route does not accept this content type]';

interface ChatMediaCapabilities {
  imageInput?: ChatImageInput;
  fileInput?: ChatFileInput;
  audioInput?: ChatAudioInput;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contentParts(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  return isPlainObject(value) && typeof value.type === 'string' ? [value] : null;
}

export function coalesceLeadingSystemMessages(messages: ChatMessage[]): ChatMessage[] {
  const systems: string[] = [];
  const rest: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      if (message.content) systems.push(message.content);
      continue;
    }
    rest.push(message);
  }
  if (systems.length === 0) return messages;
  return [{ role: 'system', content: systems.join('\n\n') }, ...rest];
}

function cloneToolCallExtraContent(value: unknown): ChatToolCallExtraContent | undefined {
  if (!isPlainObject(value)) return undefined;
  const { google, ...rest } = value;
  return {
    ...rest,
    ...(isPlainObject(google) ? { google: { ...google } } : {}),
  };
}

function normalizeRole(role: string, developerRole: ChatDeveloperRole): 'system' | 'developer' | 'user' {
  if (role === 'system' || role === 'developer') return developerRole;
  return 'user';
}

function imagePart(part: Record<string, unknown>): ChatUserContentPart | undefined {
  if (part.file_id !== undefined) {
    throw new UnsupportedResponsesFeatureError('input_image.file_id');
  }
  const imageUrl = typeof part.image_url === 'string'
    ? part.image_url
    : isPlainObject(part.image_url) && typeof part.image_url.url === 'string'
      ? part.image_url.url
      : undefined;
  if (!imageUrl) return undefined;
  const detail = typeof part.detail === 'string' && part.detail
    ? part.detail
    : isPlainObject(part.image_url) && typeof part.image_url.detail === 'string'
      ? part.image_url.detail
      : undefined;
  return {
    type: 'image_url',
    image_url: { url: imageUrl, ...(detail ? { detail } : {}) },
  };
}

function filePart(part: Record<string, unknown>): ChatUserContentPart | undefined {
  const source = isPlainObject(part.file) ? part.file : part;
  if (source.file_id !== undefined) {
    throw new UnsupportedResponsesFeatureError('input_file.file_id');
  }
  const file = {
    ...(typeof source.file_data === 'string' ? { file_data: source.file_data } : {}),
    ...(typeof source.file_url === 'string' ? { file_url: source.file_url } : {}),
    ...(typeof source.filename === 'string' ? { filename: source.filename } : {}),
  };
  return Object.keys(file).length > 0 ? { type: 'file', file } : undefined;
}

function audioPart(part: Record<string, unknown>): ChatUserContentPart | undefined {
  const source = isPlainObject(part.input_audio) ? part.input_audio : part;
  if (typeof source.data !== 'string' || typeof source.format !== 'string') return undefined;
  return { type: 'input_audio', input_audio: { data: source.data, format: source.format } };
}

function hasImageSource(part: Record<string, unknown>): boolean {
  return part.file_id !== undefined
    || (typeof part.image_url === 'string' && part.image_url.length > 0)
    || (
      isPlainObject(part.image_url)
      && typeof part.image_url.url === 'string'
      && part.image_url.url.length > 0
    );
}

function isImagePartTranslatable(
  part: Record<string, unknown>,
  capabilities: ChatMediaCapabilities,
): boolean {
  return capabilities.imageInput === 'image_url' && part.file_id === undefined;
}

function hasFileSource(part: Record<string, unknown>): boolean {
  const source = isPlainObject(part.file) ? part.file : part;
  return source.file_id !== undefined
    || typeof source.file_data === 'string'
    || typeof source.file_url === 'string';
}

function hasAudioSource(part: Record<string, unknown>): boolean {
  const source = isPlainObject(part.input_audio) ? part.input_audio : part;
  return typeof source.data === 'string' && typeof source.format === 'string';
}

function mediaPart(
  part: Record<string, unknown>,
  capabilities: ChatMediaCapabilities,
): ChatUserContentPart | undefined {
  if (isResponsesImageContentPartType(part.type)) {
    if (!hasImageSource(part)) return undefined;
    if (capabilities.imageInput !== 'image_url') return undefined;
    return imagePart(part);
  }
  if (part.type === 'input_file' || part.type === 'file') {
    if (!hasFileSource(part)) return undefined;
    if (capabilities.fileInput !== 'file') return undefined;
    return filePart(part);
  }
  if (part.type === 'input_audio') {
    if (!hasAudioSource(part)) return undefined;
    if (capabilities.audioInput !== 'input_audio') return undefined;
    return audioPart(part);
  }
  return undefined;
}

function isSupportedEmptyAssistantMetadata(item: Record<string, unknown>, allowReasoning = false): boolean {
  if (item.role !== 'assistant') return false;
  if (item.type !== undefined && item.type !== 'message') return false;
  if (['id', 'status', 'phase'].some((fieldName) => (
    item[fieldName] !== undefined && typeof item[fieldName] !== 'string'
  ))) return false;
  if (item.end_turn !== undefined && typeof item.end_turn !== 'boolean') return false;
  return Object.keys(item).every((fieldName) => (
    fieldName === 'type'
    || fieldName === 'id'
    || fieldName === 'role'
    || fieldName === 'content'
    || fieldName === 'status'
    || fieldName === 'phase'
    || fieldName === 'end_turn'
    || (allowReasoning && (fieldName === 'reasoning_content' || fieldName === 'reasoning'))
  ));
}

function isEmptyAssistantMessageWithSupportedMetadata(item: Record<string, unknown>): boolean {
  return item.content === null && isSupportedEmptyAssistantMetadata(item, false);
}

function messageContent(
  item: Extract<ResponsesInputItem, { role: string }>,
  itemIndex: number,
  developerRole: ChatDeveloperRole,
  mediaCapabilities: ChatMediaCapabilities,
  dropUnsupportedHistoricalImages = false,
): string | ChatUserContentPart[] {
  if (typeof item.content === 'string') return item.content;
  const rawParts = contentParts(item.content);
  if (!rawParts) {
    throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content`);
  }

  const normalizedRole = item.role === 'assistant'
    ? 'assistant'
    : normalizeRole(item.role, developerRole);
  let text = '';
  let hasMedia = false;
  const content: ChatUserContentPart[] = [];
  for (const rawPart of rawParts) {
    if (!isPlainObject(rawPart) || typeof rawPart.type !== 'string') {
      throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content`);
    }
    if (rawPart.type === 'input_text' || rawPart.type === 'output_text' || rawPart.type === 'text') {
      if (typeof rawPart.text !== 'string') {
        throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content.${rawPart.type}`);
      }
      text += rawPart.text;
      content.push({ type: 'text', text: rawPart.text });
      continue;
    }
    if (rawPart.type === 'refusal' && typeof rawPart.refusal === 'string') {
      text += rawPart.refusal;
      content.push({ type: 'text', text: rawPart.refusal });
      continue;
    }
    if (
      dropUnsupportedHistoricalImages
      && normalizedRole === 'user'
      && isResponsesImageContentPartType(rawPart.type)
      && hasImageSource(rawPart)
      && !isImagePartTranslatable(rawPart, mediaCapabilities)
    ) {
      continue;
    }
    const translatedMedia = mediaPart(rawPart, mediaCapabilities);
    if (normalizedRole !== 'user' || !translatedMedia) {
      throw new UnsupportedResponsesFeatureError(`input content part '${rawPart.type}'`);
    }
    hasMedia = true;
    content.push(translatedMedia);
  }
  return hasMedia ? content : text;
}

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const textParts = output.map((part) => {
      if (typeof part === 'string') return part;
      if (!isPlainObject(part)) return null;
      if (typeof part.text === 'string') return part.text;
      if (typeof part.input_text === 'string') return part.input_text;
      if (typeof part.output_text === 'string') return part.output_text;
      return null;
    });
    if (textParts.every((part): part is string => part !== null)) return textParts.join('\n');
  }
  try {
    const serialized = JSON.stringify(output);
    return typeof serialized === 'string' ? serialized : String(output ?? '');
  } catch {
    return String(output);
  }
}

function isUntranslatableMediaPart(
  part: Record<string, unknown>,
  capabilities: ChatMediaCapabilities,
): boolean {
  if (isResponsesImageContentPartType(part.type)) {
    return hasImageSource(part) && !isImagePartTranslatable(part, capabilities);
  }
  if (part.type === 'input_file' || part.type === 'file') {
    return hasFileSource(part) && capabilities.fileInput !== 'file';
  }
  if (part.type === 'input_audio') {
    return hasAudioSource(part) && capabilities.audioInput !== 'input_audio';
  }
  return false;
}

interface ToolMediaSink {
  media: ChatUserContentPart[];
  substituted: boolean;
}

function replaceToolMedia(
  value: unknown,
  sink: ToolMediaSink,
  mediaCapabilities: ChatMediaCapabilities,
): unknown {
  if (Array.isArray(value)) {
    return value.map((part) => replaceToolMedia(part, sink, mediaCapabilities));
  }
  if (!isPlainObject(value)) return value;
  const translated = mediaPart(value, mediaCapabilities);
  if (translated) {
    sink.media.push(translated);
    sink.substituted = true;
    return { type: 'text', text: TOOL_RESULT_MEDIA_MOVED_MARKER };
  }
  if (isUntranslatableMediaPart(value, mediaCapabilities)) {
    sink.substituted = true;
    return { type: 'text', text: TOOL_RESULT_MEDIA_OMITTED_MARKER };
  }
  return Object.fromEntries(
    Object.entries(value).map(
      ([key, child]) => [key, replaceToolMedia(child, sink, mediaCapabilities)],
    ),
  );
}

function splitToolOutput(
  output: unknown,
  mediaCapabilities: ChatMediaCapabilities,
): { content: string; media: ChatUserContentPart[] } {
  const sink: ToolMediaSink = { media: [], substituted: false };
  const replaced = replaceToolMedia(output, sink, mediaCapabilities);
  return {
    content: stringifyToolOutput(sink.substituted ? replaced : output),
    media: sink.media,
  };
}

function customToolArguments(input: unknown): string {
  let rawInput: string;
  if (typeof input === 'string') rawInput = input;
  else {
    try {
      rawInput = JSON.stringify(input ?? '');
    } catch {
      rawInput = String(input ?? '');
    }
  }
  return JSON.stringify({ input: rawInput });
}

function toolArguments(value: unknown): string {
  if (typeof value === 'string') {
    if (!value.trim()) return '{}';
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify({ input: value });
    }
  }
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

function reasoningText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(reasoningText).filter(Boolean).join('');
  if (!isPlainObject(value)) return '';
  for (const key of ['reasoning_content', 'content', 'text', 'summary']) {
    const text = reasoningText(value[key]);
    if (text) return text;
  }
  return '';
}

function agentMessageText(item: Record<string, unknown>, itemIndex: number): string {
  const normalizedAuthor = typeof item.author === 'string'
    ? item.author.replace(/\s*[\r\n]+\s*/g, ' ').trim()
    : '';
  const author = normalizedAuthor || 'agent';
  let body = '';
  let omittedEncryptedContent = false;
  const rawParts = contentParts(item.content);
  if (typeof item.content === 'string') {
    body = item.content;
  } else if (rawParts) {
    const parts: string[] = [];
    for (const part of rawParts) {
      if (!isPlainObject(part) || typeof part.type !== 'string') {
        throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content`);
      }
      if (part.type === 'encrypted_content') {
        omittedEncryptedContent = true;
        continue;
      }
      if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
        if (typeof part.text !== 'string') {
          throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content.${part.type}`);
        }
        parts.push(part.text);
        continue;
      }
      throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content.${part.type}`);
    }
    body = parts.join('\n');
  } else if (item.content === null || item.content === undefined) {
    body = '';
  } else {
    throw new UnsupportedResponsesFeatureError(`input[${itemIndex}].content`);
  }
  return body.trim()
    ? `[collab ${author}]\n${body}`
    : omittedEncryptedContent
      ? `[collab message from ${author}; encrypted payload omitted]`
      : `[collab message from ${author}; empty content]`;
}

interface TranslateInputOptions {
  developerRole: ChatDeveloperRole;
  mediaCapabilities: ChatMediaCapabilities;
  reasoningHistoryField?: ChatReasoningHistoryField;
  toolCallReasoningPlaceholder: boolean;
  googleThoughtSignaturePlaceholder: boolean;
  toolContext: ChatBridgeToolContext;
}

interface PendingToolCall {
  id: string;
  name: string;
}

function ensureToolCallCompatibility(message: ChatAssistantMessage, opts: TranslateInputOptions): void {
  const hasToolCalls = (message.tool_calls?.length ?? 0) > 0;
  if (hasToolCalls && opts.toolCallReasoningPlaceholder && !message.reasoning_content?.trim()) {
    message.reasoning_content = TOOL_CALL_REASONING_PLACEHOLDER;
  }
  if (!hasToolCalls || !opts.googleThoughtSignaturePlaceholder) return;
  const firstCall = message.tool_calls?.[0];
  const signature = firstCall?.extra_content?.google?.thought_signature;
  if (!firstCall || (typeof signature === 'string' && signature.trim())) return;
  firstCall.extra_content = {
    ...firstCall.extra_content,
    google: {
      ...firstCall.extra_content?.google,
      thought_signature: GOOGLE_THOUGHT_SIGNATURE_PLACEHOLDER,
    },
  };
}

function translateInput(input: ResponsesRequest['input'], opts: TranslateInputOptions): ChatMessage[] {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input)) throw new UnsupportedResponsesFeatureError('input');

  let newestNormalizedUserMessageIndex = -1;
  let newestUserMessageIndex = -1;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (!isPlainObject(item)) continue;
    if ((item as Record<string, unknown>).type === 'additional_tools') continue;
    const role = (item as Record<string, unknown>).role;
    if (typeof role !== 'string') continue;
    if (role === 'user') {
      newestUserMessageIndex = index;
      break;
    }
    if (
      newestNormalizedUserMessageIndex < 0
      && role !== 'assistant'
      && normalizeRole(role, opts.developerRole) === 'user'
    ) newestNormalizedUserMessageIndex = index;
  }
  if (newestUserMessageIndex < 0) newestUserMessageIndex = newestNormalizedUserMessageIndex;

  const messages: ChatMessage[] = [];
  let assistant: ChatAssistantMessage | null = null;
  let pendingReasoning = '';
  let pendingToolCalls: PendingToolCall[] = [];
  const resolvedToolCallIds = new Set<string>();
  let deferredBarriers: ChatMessage[] = [];
  let pendingMedia: ChatUserContentPart[] = [];
  let mintedCallId = 0;

  const mintCallId = (prefix: string): string => `call_bridge_${prefix}_${++mintedCallId}`;

  const attachReasoningToLastAssistant = (): void => {
    const text = pendingReasoning;
    pendingReasoning = '';
    if (!text.trim()) return;
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== 'assistant') return;
    lastMessage.reasoning_content = lastMessage.reasoning_content
      ? `${lastMessage.reasoning_content}${text}`
      : text;
  };

  const flushPendingMedia = (): void => {
    if (pendingMedia.length === 0) return;
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: 'Media returned by the preceding tool result:' },
        ...pendingMedia,
      ],
    });
    pendingMedia = [];
  };

  const releaseDeferredBarriers = (): void => {
    flushPendingMedia();
    if (deferredBarriers.length === 0) return;
    messages.push(...deferredBarriers);
    deferredBarriers = [];
  };

  const closeUnresolvedToolRound = (): void => {
    if (pendingToolCalls.length === 0) {
      releaseDeferredBarriers();
      return;
    }
    for (const call of pendingToolCalls) {
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content:
          `No tool result was recorded for "${call.name}"; execution status is unknown. `
          + 'Do not treat this as success, failure, or user-provided input.',
      });
      resolvedToolCallIds.add(call.id);
    }
    pendingToolCalls = [];
    releaseDeferredBarriers();
  };

  const flushAssistant = (): void => {
    if (!assistant) return;
    const reasoning = pendingReasoning;
    pendingReasoning = '';
    if (reasoning.trim()) {
      assistant.reasoning_content = assistant.reasoning_content
        ? `${assistant.reasoning_content}${reasoning}`
        : reasoning;
    }
    if (typeof assistant.content === 'string' && assistant.content.trim().length === 0) {
      assistant.content = null;
    }
    const hasToolCalls = (assistant.tool_calls?.length ?? 0) > 0;
    const hasMeaningfulContent = typeof assistant.content === 'string' && assistant.content.trim().length > 0;
    if (!hasMeaningfulContent && !hasToolCalls) {
      assistant = null;
      return;
    }
    ensureToolCallCompatibility(assistant, opts);
    messages.push(assistant);
    if (hasToolCalls) {
      for (const call of assistant.tool_calls ?? []) resolvedToolCallIds.delete(call.id);
    }
    pendingToolCalls = (assistant.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function.name,
    }));
    assistant = null;
  };

  const pushBarrier = (message: ChatMessage): void => {
    flushAssistant();
    if (pendingReasoning) attachReasoningToLastAssistant();
    if (pendingToolCalls.length > 0) deferredBarriers.push(message);
    else {
      releaseDeferredBarriers();
      messages.push(message);
    }
  };

  const pushToolOutput = (item: Record<string, unknown>, output: unknown): void => {
    let callId = typeof item.call_id === 'string' && item.call_id
      ? item.call_id
      : typeof item.id === 'string' && item.id
        ? item.id
        : '';
    const bufferedAssistantReusesCallId = callId
      ? assistant?.tool_calls?.some((call) => call.id === callId) === true
      : false;
    if (callId && resolvedToolCallIds.has(callId) && !bufferedAssistantReusesCallId) return;
    flushAssistant();
    if (callId && resolvedToolCallIds.has(callId)) return;
    let matchIndex = callId
      ? pendingToolCalls.findIndex((call) => call.id === callId)
      : -1;
    if (matchIndex < 0) {
      closeUnresolvedToolRound();
      if (!callId) callId = mintCallId('orphan');
      const fallbackName = typeof item.name === 'string' && item.name ? item.name : 'unknown_tool';
      const synthesizedAssistant: ChatAssistantMessage = {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: callId,
          type: 'function',
          function: { name: fallbackName, arguments: '{}' },
        }],
      };
      ensureToolCallCompatibility(synthesizedAssistant, opts);
      messages.push(synthesizedAssistant);
      pendingToolCalls = [{ id: callId, name: fallbackName }];
      matchIndex = 0;
    }
    const transformed = splitToolOutput(output, opts.mediaCapabilities);
    messages.push({ role: 'tool', tool_call_id: callId, content: transformed.content });
    pendingMedia.push(...transformed.media);
    pendingToolCalls.splice(matchIndex, 1);
    resolvedToolCallIds.add(callId);
    if (pendingToolCalls.length === 0) releaseDeferredBarriers();
  };

  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!isPlainObject(item)) throw new UnsupportedResponsesFeatureError(`input[${index}]`);
    const record = item as Record<string, unknown>;

    if (item.type === 'additional_tools') {
      if (Array.isArray(record.tools)) continue;
      throw new UnsupportedResponsesFeatureError(`input[${index}].tools`);
    }

    if ('role' in item && typeof item.role === 'string') {
      if (isEmptyAssistantMessageWithSupportedMetadata(record)) continue;
      const content = messageContent(
        item as Extract<ResponsesInputItem, { role: string }>,
        index,
        opts.developerRole,
        opts.mediaCapabilities,
        index < newestUserMessageIndex,
      );
      if (item.role === 'assistant') {
        if (typeof content !== 'string') {
          throw new UnsupportedResponsesFeatureError(`input[${index}].content`);
        }
        const embeddedReasoning = opts.reasoningHistoryField === 'reasoning_content'
          ? reasoningText({
            reasoning_content: record.reasoning_content,
            reasoning: record.reasoning,
          })
          : '';
        const hasMeaningfulContent = content.trim().length > 0;
        const hasEmbeddedReasoning = embeddedReasoning.trim().length > 0;
        if (!hasMeaningfulContent) {
          if (!isSupportedEmptyAssistantMetadata(record, true)) {
            throw new UnsupportedResponsesFeatureError(`input[${index}].content`);
          }
          if (hasEmbeddedReasoning) {
            pendingReasoning += embeddedReasoning;
          }
          continue;
        }
        if (!assistant && pendingToolCalls.length > 0) closeUnresolvedToolRound();
        assistant ??= { role: 'assistant', content: null };
        assistant.content = `${assistant.content ?? ''}${content}`;
        if (hasEmbeddedReasoning) {
          assistant.reasoning_content = `${assistant.reasoning_content ?? ''}${embeddedReasoning}`;
        }
      } else {
        const role = normalizeRole(item.role, opts.developerRole);
        if (role === 'user') {
          const isEmptyUser =
            (typeof content === 'string' && content.trim().length === 0)
            || (Array.isArray(content) && content.length === 0);
          if (!isEmptyUser) pushBarrier({ role, content });
        } else {
          if (typeof content !== 'string') {
            throw new UnsupportedResponsesFeatureError(`input[${index}].content`);
          }
          pushBarrier({ role, content });
        }
      }
      continue;
    }

    if (item.type === 'agent_message') {
      const content = agentMessageText(record, index);
      if ((assistant?.tool_calls?.length ?? 0) > 0 || pendingToolCalls.length > 0) {
        pushBarrier({ role: 'assistant', content });
      } else {
        assistant ??= { role: 'assistant', content: null };
        assistant.content = assistant.content ? `${assistant.content}\n${content}` : content;
        const nextItem = input[index + 1];
        if (!isPlainObject(nextItem) || nextItem.type !== 'agent_message') flushAssistant();
      }
      continue;
    }

    if (item.type === 'reasoning') {
      if (opts.reasoningHistoryField === 'reasoning_content') {
        pendingReasoning += reasoningText(item);
      }
      continue;
    }

    if (item.type === 'web_search_call') {
      if (
        record.status !== 'completed'
        || !isPlainObject(record.action)
        || typeof record.action.type !== 'string'
        || !record.action.type.trim()
      ) throw new UnsupportedResponsesFeatureError("input item 'web_search_call'");
      const message: ChatMessage = {
        role: 'assistant',
        content: '[completed web search]\n' + JSON.stringify(record.action),
      };
      if ((assistant?.tool_calls?.length ?? 0) > 0 || pendingToolCalls.length > 0) {
        deferredBarriers.push(message);
      } else {
        pushBarrier(message);
      }
      continue;
    }

    if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'tool_search_call') {
      if (!assistant && pendingToolCalls.length > 0) closeUnresolvedToolRound();
      const callId = typeof record.call_id === 'string' && record.call_id
        ? record.call_id
        : typeof record.id === 'string' && record.id
          ? record.id
          : mintCallId('missing');
      let name: string;
      let args: string;
      if (item.type === 'tool_search_call') {
        name = opts.toolContext.chatNameForResponse('tool_search', undefined, 'tool_search');
        args = toolArguments(record.arguments ?? {
          ...(typeof record.query === 'string' ? { query: record.query } : {}),
          ...(typeof record.limit === 'number' ? { limit: record.limit } : {}),
        });
      } else {
        if (typeof item.name !== 'string' || !item.name) {
          throw new UnsupportedResponsesFeatureError(`input[${index}].${item.type}`);
        }
        name = opts.toolContext.chatNameForResponse(
          String(record.name),
          typeof record.namespace === 'string' ? record.namespace : undefined,
          item.type === 'custom_tool_call' ? 'custom' : 'function',
        );
        args = item.type === 'custom_tool_call'
          ? customToolArguments(record.input)
          : toolArguments(record.arguments);
      }
      assistant ??= { role: 'assistant', content: null, tool_calls: [] };
      assistant.tool_calls ??= [];
      const extraContent = cloneToolCallExtraContent(item.extra_content);
      assistant.tool_calls.push({
        id: callId,
        type: 'function',
        function: { name, arguments: args },
        ...(extraContent ? { extra_content: extraContent } : {}),
      });
      continue;
    }

    if (
      item.type === 'function_call_output'
      || item.type === 'custom_tool_call_output'
      || item.type === 'tool_search_output'
      || item.type === 'tool_search_call_output'
    ) {
      const output = record.output !== undefined
        ? record.output
        : item.type === 'tool_search_output' || item.type === 'tool_search_call_output'
          ? record.tools
          : undefined;
      pushToolOutput(record, output);
      continue;
    }

    throw new UnsupportedResponsesFeatureError(`input item '${String(item.type)}'`);
  }

  flushAssistant();
  if (pendingReasoning) attachReasoningToLastAssistant();
  closeUnresolvedToolRound();
  return messages;
}

function reportDroppedTools(
  tools: ResponsesRequest['tools'],
  onDropped?: (type: string, index: number) => void,
): void {
  tools?.forEach((tool, index) => {
    if (typeof tool === 'string') return;
    if (
      isPlainObject(tool)
      && ['function', 'custom', 'namespace', 'tool_search'].includes(String(tool.type))
    ) return;
    onDropped?.(isPlainObject(tool) ? String(tool.type) : typeof tool, index);
  });
}

function currentTurnInlineTools(input: ResponsesRequest['input']): unknown[] {
  if (!Array.isArray(input)) return [];
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (
      isPlainObject(item)
      && item.type === 'additional_tools'
      && Array.isArray(item.tools)
    ) return item.tools;
  }
  return [];
}

function hasDroppedWebSearchTool(tools: ResponsesRequest['tools']): boolean {
  return (tools ?? []).some((tool) => (
    isPlainObject(tool) && tool.type === 'web_search'
  ));
}

function hasRetainedTool(
  tools: ResponsesRequest['tools'],
  kind: 'function' | 'custom',
  name: string,
  namespace: string | undefined,
  context: ChatBridgeToolContext,
): boolean {
  for (const tool of tools ?? []) {
    if (typeof tool === 'string') {
      if (kind === 'custom' && namespace === undefined && tool === name) return true;
      continue;
    }
    if (!isPlainObject(tool)) continue;
    const nested = isPlainObject(tool.function) ? tool.function : undefined;
    const toolName = typeof tool.name === 'string'
      ? tool.name
      : typeof nested?.name === 'string'
        ? nested.name
        : undefined;
    if (tool.type === kind && toolName === name && namespace === undefined) return true;
    if (tool.type === 'namespace' && tool.name === namespace) {
      const children = Array.isArray(tool.tools) ? tool.tools : tool.children;
      if (Array.isArray(children) && children.some((child) => (
        isPlainObject(child) && child.type === kind && child.name === name
      ))) return true;
    }
  }
  if (context.chatTools !== undefined) {
    const resolved = context.chatNameForToolChoice(name, namespace, kind);
    if (context.lookupChatName(resolved) !== undefined) return true;
  }
  return false;
}

function explicitlySelectsDroppedWebSearch(
  tools: ResponsesRequest['tools'],
  choice: unknown,
  context: ChatBridgeToolContext,
): boolean {
  if (!isPlainObject(choice)) return false;
  if (choice.type === 'web_search') return true;
  if (choice.type !== 'function' && choice.type !== 'custom') return false;
  const nestedFunction = isPlainObject(choice.function) ? choice.function : undefined;
  const name = typeof choice.name === 'string' ? choice.name : nestedFunction?.name;
  if (name !== 'web_search') return false;
  const namespace = typeof choice.namespace === 'string' ? choice.namespace : undefined;
  return !hasRetainedTool(tools, choice.type, name, namespace, context);
}

function translateToolChoice(
  choice: unknown,
  forceAuto: boolean,
  context: ChatBridgeToolContext,
): unknown {
  if (choice === undefined || choice === 'auto' || choice === 'none') return choice;
  if (choice === 'required') return forceAuto ? 'auto' : choice;
  if (!isPlainObject(choice)) throw new UnsupportedResponsesFeatureError('tool_choice');
  if (forceAuto) return 'auto';
  if (
    (choice.type === 'function' || choice.type === 'custom')
    && typeof choice.name === 'string'
  ) {
    if ('namespace' in choice && typeof choice.namespace !== 'string') {
      throw new UnsupportedResponsesFeatureError('tool_choice.namespace');
    }
    return {
      type: 'function',
      function: {
        name: context.chatNameForToolChoice(
          choice.name,
          typeof choice.namespace === 'string' ? choice.namespace : undefined,
          choice.type,
        ),
      },
    };
  }
  if (choice.type === 'tool_search') {
    return {
      type: 'function',
      function: { name: context.chatNameForResponse('tool_search', undefined, 'tool_search') },
    };
  }
  throw new UnsupportedResponsesFeatureError('tool_choice');
}

function applyReasoning(
  out: ChatCompletionsRequest,
  input: ResponsesRequest,
  capabilities: ChatBridgeCapabilities,
): void {
  const effort = input.reasoning?.effort;
  const field = capabilities.reasoningField ?? 'none';
  if (typeof effort !== 'string' || field === 'none') return;
  const mapped = capabilities.reasoningEffortMap?.[effort] ?? effort;
  const mappedString = typeof mapped === 'string' ? mapped : effort;
  switch (field) {
    case 'reasoning_effort':
      out.reasoning_effort = mappedString;
      break;
    case 'reasoning.effort':
      out.reasoning = { effort: mappedString };
      break;
    case 'thinking.type':
      out.thinking = { type: mappedString };
      break;
    case 'enable_thinking':
      out.enable_thinking = typeof mapped === 'boolean'
        ? mapped
        : !['none', 'off', 'disabled', 'minimal'].includes(String(mapped).toLowerCase());
      break;
    case 'reasoning_split':
      out.reasoning_split = typeof mapped === 'boolean'
        ? mapped
        : !['none', 'off', 'disabled'].includes(String(mapped).toLowerCase());
      break;
  }
}

function chatResponseFormat(value: unknown): unknown {
  if (!isPlainObject(value) || value.type !== 'json_schema' || value.json_schema !== undefined) {
    return value;
  }
  const { type: _type, ...jsonSchema } = value;
  return { type: 'json_schema', json_schema: jsonSchema };
}

function applyPassthrough(
  out: ChatCompletionsRequest,
  input: ResponsesRequest,
  fields: readonly ChatPassthroughField[] | undefined,
): void {
  for (const field of fields ?? []) {
    const value = field === 'response_format'
      ? chatResponseFormat(input.response_format ?? input.text?.format)
      : input[field];
    if (value !== undefined) {
      (out as unknown as Record<string, unknown>)[field] = value;
    }
  }
}

export interface TranslateResponsesRequestOptions {
  model?: string;
  capabilities?: ChatBridgeCapabilities;
  onDroppedTool?: (type: string, index: number) => void;
  onDroppedInputItem?: (type: string, index: number) => void;
}

export interface TranslatedResponsesChatRequest {
  request: ChatCompletionsRequest;
  toolContext: ChatBridgeToolContext;
}

export function translateResponsesRequestWithContext(
  input: ResponsesRequest,
  opts: TranslateResponsesRequestOptions = {},
): TranslatedResponsesChatRequest {
  if (!input || typeof input.model !== 'string' || input.model.length === 0) {
    throw new UnsupportedResponsesFeatureError('model');
  }
  const capabilities = opts.capabilities ?? {};
  const developerRole = capabilities.developerRole ?? 'system';
  const toolContext = ChatBridgeToolContext.fromRequest(input);
  const inlineTools = currentTurnInlineTools(input.input);
  const declaredTools = [
    ...(input.tools ?? []),
    ...inlineTools,
  ] as NonNullable<ResponsesRequest['tools']>;
  reportDroppedTools(input.tools, opts.onDroppedTool);
  if (hasDroppedWebSearchTool(declaredTools)) {
    const requiresDroppedWebSearch =
      explicitlySelectsDroppedWebSearch(declaredTools, input.tool_choice, toolContext)
      || (
        input.tool_choice === 'required'
        && capabilities.forceAutoToolChoice !== true
        && toolContext.chatTools === undefined
      );
    if (requiresDroppedWebSearch) {
      throw new UnsupportedResponsesFeatureError('tool_choice.web_search');
    }
  }
  const messages = translateInput(input.input, {
    developerRole,
    mediaCapabilities: capabilities,
    reasoningHistoryField: capabilities.reasoningHistoryField,
    toolCallReasoningPlaceholder: capabilities.toolCallReasoningPlaceholder === true,
    googleThoughtSignaturePlaceholder: capabilities.googleThoughtSignaturePlaceholder === true,
    toolContext,
  });
  if (input.instructions) {
    const instructions = typeof input.instructions === 'string'
      ? input.instructions
      : input.instructions.map((part, index) => {
        if (!isPlainObject(part) || typeof part.type !== 'string') {
          throw new UnsupportedResponsesFeatureError(`instructions[${index}]`);
        }
        if (
          (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text')
          && typeof part.text === 'string'
        ) {
          return part.text;
        }
        if (part.type === 'refusal' && typeof part.refusal === 'string') {
          return part.refusal;
        }
        throw new UnsupportedResponsesFeatureError(`instructions[${index}].${part.type}`);
      }).join('');
    if (instructions) messages.unshift({ role: developerRole, content: instructions });
  }
  if (capabilities.systemMessagePolicy === 'coalesce-leading') {
    const coalesced = coalesceLeadingSystemMessages(messages);
    messages.splice(0, messages.length, ...coalesced);
  }

  const request: ChatCompletionsRequest = {
    model: opts.model ?? input.model,
    messages,
    stream: input.stream !== false,
  };
  const tools = toolContext.chatTools;
  if (tools) {
    request.tools = tools;
    const toolChoice = translateToolChoice(
      input.tool_choice,
      capabilities.forceAutoToolChoice === true,
      toolContext,
    );
    if (toolChoice !== undefined) request.tool_choice = toolChoice;
    if (capabilities.parallelToolCalls !== false && typeof input.parallel_tool_calls === 'boolean') {
      request.parallel_tool_calls = input.parallel_tool_calls;
    }
  }
  if (typeof input.max_output_tokens === 'number') {
    switch (capabilities.maxTokensField ?? 'omit') {
      case 'max_tokens': request.max_tokens = input.max_output_tokens; break;
      case 'max_completion_tokens': request.max_completion_tokens = input.max_output_tokens; break;
      case 'omit': break;
    }
  }
  applyReasoning(request, input, capabilities);
  applyPassthrough(request, input, capabilities.passthroughFields);
  if (request.stream && capabilities.streamUsage === true) {
    request.stream_options = { include_usage: true };
  }
  return { request, toolContext };
}

export function translateResponsesRequest(
  input: ResponsesRequest,
  opts: TranslateResponsesRequestOptions = {},
): ChatCompletionsRequest {
  return translateResponsesRequestWithContext(input, opts).request;
}
