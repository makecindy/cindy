import { richAnswerText, splitRichAnswer } from '@cindy/maker-shared/rich-answer';
import { countCodePoints } from '../../shared/codePointSlice.js';
import { markdownPreviewText, streamingMarkdownPreviewText } from '../../shared/markdownPreviewText.js';

export const AGENT_ISLAND_ACTIVITY_TEXT_MAX_LENGTH = 280;
const ACTIVITY_SOURCE_MAX_LENGTH = 4_096;
const MARKDOWN_PREVIEW_TRIGGER_RE = /[*_`~<>!#|&\n\r]|\](?:\(|\[)|^\s*(?:[-+] |\d+[.)] )/;

type ActivityTextStreamMode = 'pending' | 'plain' | 'structured' | 'structured-extracted';

export interface ActivityTextStreamState {
  mode: ActivityTextStreamMode;
  rawChunks: string[];
  rawPreview: string;
  rawPreviewHasPendingWhitespace: boolean;
  rawPreviewHasPendingNewline: boolean;
  rawPreviewPendingLink: boolean;
  rawPreviewSurrogateClosed: boolean;
  jsonClosingStack: Array<'}' | ']'>;
  jsonInString: boolean;
  jsonEscapePending: boolean;
  displayText: string;
  displayTextCodePoints: number;
}

export interface ActivityTextStreamMetrics {
  classificationCodeUnits: number;
  normalizationCodeUnits: number;
  jsonSyntaxCodeUnits: number;
  jsonParseCodeUnits: number;
}

export function createActivityTextStreamState(): ActivityTextStreamState {
  return {
    mode: 'pending',
    rawChunks: [],
    rawPreview: '',
    rawPreviewHasPendingWhitespace: false,
    rawPreviewHasPendingNewline: false,
    rawPreviewPendingLink: false,
    rawPreviewSurrogateClosed: false,
    jsonClosingStack: [],
    jsonInString: false,
    jsonEscapePending: false,
    displayText: '',
    displayTextCodePoints: 0,
  };
}

export function cloneActivityTextStreamState(
  state: ActivityTextStreamState,
): ActivityTextStreamState {
  return {
    ...state,
    rawChunks: [...state.rawChunks],
    jsonClosingStack: [...state.jsonClosingStack],
  };
}

export function appendActivityTextStream(
  state: ActivityTextStreamState,
  chunk: string,
  metrics?: ActivityTextStreamMetrics,
): string {
  const previousPreview = state.rawPreview;
  const previousNewline = state.rawPreviewHasPendingNewline;
  appendRawPreview(state, chunk, metrics);
  const destinationOnly = state.rawPreviewPendingLink && !/[\s\\()[\]<>`"']/.test(chunk);
  const previewChanged = (state.rawPreview !== previousPreview || state.rawPreviewHasPendingNewline !== previousNewline)
    && !destinationOnly;

  if (state.mode === 'plain') {
    return rawPreviewText(state, previewChanged);
  }

  if (state.mode === 'structured-extracted') {
    if (firstNonWhitespaceIndex(chunk, metrics) < 0) {
      return state.displayText;
    }
    switchToPlain(state);
    return rawPreviewText(state);
  }

  if (state.mode === 'pending') {
    appendRetainedRawChunk(state, chunk);
    const firstContentIndex = firstNonWhitespaceIndex(chunk, metrics);
    if (firstContentIndex < 0) return rawPreviewText(state, previewChanged);

    const firstContent = chunk[firstContentIndex];
    if (firstContent !== '{' && firstContent !== '[') {
      switchToPlain(state);
      return rawPreviewText(state, previewChanged);
    }

    state.mode = 'structured';
    state.jsonClosingStack.push(firstContent === '{' ? '}' : ']');
    if (!scanStructuredChunk(state, chunk, firstContentIndex + 1, metrics)) {
      return rawPreviewText(state, previewChanged);
    }
  } else {
    appendRetainedRawChunk(state, chunk);
    if (!scanStructuredChunk(state, chunk, 0, metrics)) {
      return rawPreviewText(state, previewChanged);
    }
  }

  if (state.jsonClosingStack.length > 0) return rawPreviewText(state, previewChanged);

  const rawText = state.rawChunks.join('');
  if (metrics) metrics.jsonParseCodeUnits += rawText.length;
  try {
    const parsed = JSON.parse(rawText.trim()) as unknown;
    const extracted = extractTextFromStructuredContent(parsed);
    if (extracted) {
      state.mode = 'structured-extracted';
      if (metrics) metrics.normalizationCodeUnits += extracted.length;
      updateDisplayText(state, normalizePlainActivityText(extracted));
      releaseStructuredParserState(state);
      return state.displayText;
    }
  } catch {
  }

  switchToPlain(state);
  return rawPreviewText(state, previewChanged);
}

function appendRetainedRawChunk(state: ActivityTextStreamState, chunk: string): void {
  if (!chunk) return;
  state.rawChunks.push(chunk);

  while (state.rawChunks.length >= 2) {
    const newest = state.rawChunks.at(-1) ?? '';
    const previous = state.rawChunks.at(-2) ?? '';
    if (previous.length > newest.length * 2) return;
    state.rawChunks.pop();
    state.rawChunks.pop();
    state.rawChunks.push(previous + newest);
  }
}

export function normalizeActivityText(text: string): string {
  return normalizePlainActivityText(extractActivityDisplayText(text));
}

export function normalizeRemoteActivityText(text: string, summaryFormat?: 'plain-text'): string {
  if (summaryFormat === 'plain-text') return boundActivityText(text);
  const collapsedRich = /(^|\s)(`{3,}|~{3,})cindy-ui[ \t]+\{\s*"(?:version|seq|op)"\s*:/g;
  for (const match of text.matchAll(collapsedRich)) {
    const start = match.index! + match[1].length;
    const prefix = text.slice(0, start);
    const boundary = prefix && !prefix.endsWith('\n') ? '\n' : '';
    const key = prefix.length + boundary.length;
    const candidate = prefix + boundary + match[2] + 'cindy-ui\n';
    if (splitRichAnswer(candidate).some(part => part.kind === 'rich' && part.key === key)) {
      return normalizeActivityText(prefix);
    }
  }
  return normalizeActivityText(text);
}

function appendRawPreview(
  state: ActivityTextStreamState,
  chunk: string,
  metrics?: ActivityTextStreamMetrics,
): void {
  if (
    (state.displayTextCodePoints >= AGENT_ISLAND_ACTIVITY_TEXT_MAX_LENGTH && !state.rawPreviewPendingLink)
    || state.rawPreview.length >= ACTIVITY_SOURCE_MAX_LENGTH
  ) {
    if (
      chunk.length > 0
      && !state.rawPreviewSurrogateClosed
      && !state.rawPreviewHasPendingWhitespace
      && endsWithHighSurrogate(state.rawPreview)
    ) {
      if (isLowSurrogateCodeUnit(chunk.charCodeAt(0))) {
        if (metrics) metrics.normalizationCodeUnits += 1;
        state.rawPreview += chunk[0];
      }
      state.rawPreviewSurrogateClosed = true;
    }
    return;
  }

  for (let index = 0; index < chunk.length; index += 1) {
    if (metrics) metrics.normalizationCodeUnits += 1;
    const codeUnit = chunk[index] ?? '';
    if (/\s/.test(codeUnit)) {
      if (state.rawPreview) {
        state.rawPreviewHasPendingWhitespace = true;
        if (codeUnit === '\n' || codeUnit === '\r') state.rawPreviewHasPendingNewline = true;
      }
      continue;
    }

    if (state.rawPreviewHasPendingWhitespace) {
      state.rawPreview += state.rawPreviewHasPendingNewline ? '\n' : ' ';
      state.rawPreviewHasPendingWhitespace = false;
      state.rawPreviewHasPendingNewline = false;
      if (state.rawPreview.length >= ACTIVITY_SOURCE_MAX_LENGTH) return;
    }

    state.rawPreview += codeUnit;
    if (state.rawPreview.length >= ACTIVITY_SOURCE_MAX_LENGTH) {
      if (isHighSurrogateCodeUnit(codeUnit.charCodeAt(0)) && index + 1 < chunk.length) {
        if (isLowSurrogateCodeUnit(chunk.charCodeAt(index + 1))) {
          if (metrics) metrics.normalizationCodeUnits += 1;
          state.rawPreview += chunk[index + 1];
        }
        state.rawPreviewSurrogateClosed = true;
      }
      return;
    }
  }
}

function firstNonWhitespaceIndex(value: string, metrics?: ActivityTextStreamMetrics): number {
  for (let index = 0; index < value.length; index += 1) {
    if (metrics) metrics.classificationCodeUnits += 1;
    if (!/\s/.test(value[index] ?? '')) return index;
  }
  return -1;
}

function scanStructuredChunk(
  state: ActivityTextStreamState,
  chunk: string,
  startIndex: number,
  metrics?: ActivityTextStreamMetrics,
): boolean {
  for (let index = startIndex; index < chunk.length; index += 1) {
    if (metrics) metrics.jsonSyntaxCodeUnits += 1;
    const codeUnit = chunk[index] ?? '';

    if (state.jsonClosingStack.length === 0) {
      if (!/\s/.test(codeUnit)) {
        switchToPlain(state);
        return false;
      }
      continue;
    }

    if (state.jsonInString) {
      if (state.jsonEscapePending) {
        state.jsonEscapePending = false;
      } else if (codeUnit === '\\') {
        state.jsonEscapePending = true;
      } else if (codeUnit === '"') {
        state.jsonInString = false;
      }
      continue;
    }

    if (codeUnit === '"') {
      state.jsonInString = true;
      continue;
    }
    if (codeUnit === '{') {
      state.jsonClosingStack.push('}');
      continue;
    }
    if (codeUnit === '[') {
      state.jsonClosingStack.push(']');
      continue;
    }
    if (codeUnit !== '}' && codeUnit !== ']') continue;

    if (state.jsonClosingStack.at(-1) !== codeUnit) {
      switchToPlain(state);
      return false;
    }
    state.jsonClosingStack.pop();
  }
  return true;
}

function switchToPlain(state: ActivityTextStreamState): void {
  state.mode = 'plain';
  releaseStructuredParserState(state);
}

function releaseStructuredParserState(state: ActivityTextStreamState): void {
  state.rawChunks = [];
  state.jsonClosingStack = [];
  state.jsonInString = false;
  state.jsonEscapePending = false;
}

function rawPreviewText(state: ActivityTextStreamState, changed = true): string {
  if (!changed) return state.displayText;
  let source = state.rawPreview + (state.rawPreviewHasPendingNewline ? '\n' : '');
  const tail = source.match(/(^|\n)(`+|~+)([^\n]*)$/);
  if (tail && 'cindy-ui'.startsWith(tail[3].trim())) {
    const start = tail.index! + tail[1].length;
    const opening = tail[2][0].repeat(Math.max(3, tail[2].length)) + 'cindy-ui\n';
    const candidate = source.slice(0, start) + opening;
    if ((tail[3].trim() || start === 0)
      && splitRichAnswer(candidate).some(part => part.kind === 'rich' && part.key === start)) {
      source = source.slice(0, start);
    }
  }
  const readable = richAnswerText(source);
  const projection = MARKDOWN_PREVIEW_TRIGGER_RE.test(readable)
    ? streamingMarkdownPreviewText(readable)
    : { text: readable, pendingLink: false };
  state.rawPreviewPendingLink = projection.pendingLink;
  updateDisplayText(state, boundActivityText(projection.text));
  return state.displayText;
}

function updateDisplayText(state: ActivityTextStreamState, text: string): void {
  state.displayText = text;
  state.displayTextCodePoints = countCodePoints(text);
}

function isHighSurrogateCodeUnit(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateCodeUnit(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function endsWithHighSurrogate(text: string): boolean {
  return text.length > 0 && isHighSurrogateCodeUnit(text.charCodeAt(text.length - 1));
}

function normalizePlainActivityText(text: string): string {
  const plain = MARKDOWN_PREVIEW_TRIGGER_RE.test(text)
    ? markdownPreviewText(text, { maxChars: AGENT_ISLAND_ACTIVITY_TEXT_MAX_LENGTH })
    : text;
  return boundActivityText(plain);
}

function boundActivityText(text: string): string {
  let result = '';
  let count = 0;
  let pendingSpace = false;
  for (let index = 0; index < text.length && count < AGENT_ISLAND_ACTIVITY_TEXT_MAX_LENGTH; ) {
    const codePoint = text.codePointAt(index)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const char = text.slice(index, index + step);
    index += step;
    if (/\s/.test(char)) {
      if (count > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (count + 1 >= AGENT_ISLAND_ACTIVITY_TEXT_MAX_LENGTH) break;
      result += ' ';
      count += 1;
      pendingSpace = false;
    }
    result += char;
    count += 1;
  }
  return result;
}

function extractActivityDisplayText(rawText: string): string {
  const firstIndex = firstNonWhitespaceIndex(rawText);
  if (firstIndex < 0) return rawText;
  const firstChar = rawText[firstIndex];
  if (firstChar !== '{' && firstChar !== '[') return rawText;

  try {
    const parsed = JSON.parse(rawText.slice(firstIndex).trimEnd()) as unknown;
    return extractTextFromStructuredContent(parsed) ?? rawText;
  } catch {
    return rawText;
  }
}

function extractTextFromStructuredContent(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;

  if (Array.isArray(value)) {
    const parts = value
      .map(extractTextFromStructuredContent)
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join(' ') : null;
  }

  const record = asRecord(value);
  if (!record) return null;

  for (const key of ['text', 'message', 'prompt']) {
    const text = record[key];
    if (typeof text === 'string' && text.trim()) return text.trim();
  }

  const content = record.content;
  if (typeof content === 'string' && content.trim()) return content.trim();
  return extractTextFromStructuredContent(content);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}
