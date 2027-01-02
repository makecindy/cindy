import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified, type Plugin } from 'unified';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';

import { countCodePoints } from './codePointSlice';
import { htmlImgToImageNode } from './htmlImage';

export interface MarkdownPreviewTextOptions {
  includeImageAlt?: boolean;
  imageFallback?: string;
  maxChars?: number;
}

const AUTOLINK_LITERAL_CONSTRUCT_NAMES = new Set([
  'emailAutolink',
  'protocolAutolink',
  'wwwAutolink',
]);

const BOUNDED_PREVIEW_INITIAL_SOURCE_CHARS = 4_096;
const BOUNDED_PREVIEW_MAX_SOURCE_CHARS = 32_768;

export const disableGfmAutolinkLiterals: Plugin<[], string, Root> = function () {
  const data = this.data();
  if (data.micromarkExtensions) {
    data.micromarkExtensions = data.micromarkExtensions.map((extension) => {
      if (!extension.text) return extension;
      const filteredText: NonNullable<typeof extension.text> = {};
      for (const [codeKey, value] of Object.entries(extension.text)) {
        if (Array.isArray(value)) {
          const kept = value.filter(
            (construct) => !construct?.name || !AUTOLINK_LITERAL_CONSTRUCT_NAMES.has(construct.name),
          );
          if (kept.length > 0) filteredText[codeKey] = kept;
        } else if (!value?.name || !AUTOLINK_LITERAL_CONSTRUCT_NAMES.has(value.name)) {
          filteredText[codeKey] = value;
        }
      }
      return { ...extension, text: filteredText };
    });
  }
  if (data.fromMarkdownExtensions) {
    data.fromMarkdownExtensions = data.fromMarkdownExtensions.flatMap((entry) => {
      if (Array.isArray(entry)) {
        const kept = entry.filter((extension) => !(extension?.enter && 'literalAutolink' in extension.enter));
        return kept.length > 0 ? [kept] : [];
      }
      return entry?.enter && 'literalAutolink' in entry.enter ? [] : [entry];
    });
  }
};

const previewParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(disableGfmAutolinkLiterals)
  .freeze();

function sliceSafeCodeUnitPrefix(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text;
  let end = maxCodeUnits;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

function currentParagraphStart(text: string): number {
  let fence: { marker: string; length: number } | null = null;
  let paragraphStart = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/u, '');
    const nextStart = lineEnd + 1;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line);
      if (close && close[1][0] === fence.marker && close[1].length >= fence.length) {
        fence = null;
        paragraphStart = nextStart;
      }
    } else {
      const open = FENCE_OPEN_PATTERN.exec(line);
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = { marker: open[1][0], length: open[1].length };
        paragraphStart = nextStart;
      } else if (line.trim() === '') {
        paragraphStart = nextStart;
      }
    }
    if (newline === -1) break;
    lineStart = nextStart;
  }
  return fence ? text.length : paragraphStart;
}

function indexBacktickRuns(paragraph: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  let index = 0;
  while (index < paragraph.length) {
    if (paragraph[index] !== '`') {
      index += 1;
      continue;
    }
    let end = index;
    while (paragraph[end] === '`') end += 1;
    const starts = runs.get(end - index);
    if (starts) starts.push(index);
    else runs.set(end - index, [index]);
    index = end;
  }
  return runs;
}

function unclosedDestinationLabelStart(paragraph: string): number {
  const runs = indexBacktickRuns(paragraph);
  const cursors = new Map<number, number>();
  const openBrackets: number[] = [];
  let index = 0;
  while (index < paragraph.length) {
    const char = paragraph[index];
    if (char === '\\') {
      index += 2;
    } else if (char === '`') {
      let end = index;
      while (paragraph[end] === '`') end += 1;
      const length = end - index;
      const starts = runs.get(length) ?? [];
      let cursor = cursors.get(length) ?? 0;
      while (cursor < starts.length && starts[cursor] <= index) cursor += 1;
      cursors.set(length, cursor);
      index = cursor < starts.length ? starts[cursor] + length : end;
    } else if (char === '[') {
      openBrackets.push(index);
      index += 1;
    } else if (char === ']' && paragraph[index + 1] === '(' && openBrackets.length > 0) {
      const labelStart = openBrackets.pop()!;
      let cursor = index + 2;
      while (paragraph[cursor] === ' ' || paragraph[cursor] === '\t') cursor += 1;
      if (paragraph[cursor] === '\r') cursor += 1;
      if (paragraph[cursor] === '\n') cursor += 1;
      while (paragraph[cursor] === ' ' || paragraph[cursor] === '\t') cursor += 1;
      let depth = 0;
      let resolved = false;
      while (!resolved) {
        if (cursor >= paragraph.length) {
          return labelStart > 0 && paragraph[labelStart - 1] === '!' ? labelStart - 1 : labelStart;
        }
        const next = paragraph[cursor];
        if (next === '\\') cursor += 2;
        else if (/\s/u.test(next)) resolved = true;
        else if (next === ')' && depth === 0) {
          cursor += 1;
          resolved = true;
        } else {
          if (next === '(') depth += 1;
          else if (next === ')') depth -= 1;
          cursor += 1;
        }
      }
      index = cursor;
    } else if (char === ']') {
      openBrackets.pop();
      index += 1;
    } else {
      index += 1;
    }
  }
  return -1;
}

function dropUnclosedLinkTail(text: string): string {
  const paragraphStart = currentParagraphStart(text);
  if (paragraphStart >= text.length) return text;
  const labelStart = unclosedDestinationLabelStart(text.slice(paragraphStart));
  return labelStart < 0 ? text : text.slice(0, paragraphStart + labelStart);
}

function sliceBoundedSourcePrefix(text: string, maxCodeUnits: number): string {
  const prefix = sliceSafeCodeUnitPrefix(text, maxCodeUnits);
  return prefix.length < text.length ? dropUnclosedLinkTail(prefix) : prefix;
}

function projectBoundedText(
  source: string,
  options: MarkdownPreviewTextOptions,
  transform: (input: string) => string,
): string {
  const maxChars = options.maxChars;
  if (
    typeof maxChars === 'number'
    && Number.isFinite(maxChars)
    && maxChars > 0
    && source.length > BOUNDED_PREVIEW_MAX_SOURCE_CHARS
  ) {
    const initialBudget = Math.min(
      BOUNDED_PREVIEW_MAX_SOURCE_CHARS,
      Math.max(BOUNDED_PREVIEW_INITIAL_SOURCE_CHARS, Math.ceil(maxChars * 8)),
    );
    const initial = projectMarkdownPreview(
      transform(sliceBoundedSourcePrefix(source, initialBudget)),
      options,
    );
    if (countCodePoints(initial.text) >= maxChars || initialBudget >= BOUNDED_PREVIEW_MAX_SOURCE_CHARS) {
      return initial.text;
    }
    return projectMarkdownPreview(
      transform(sliceBoundedSourcePrefix(source, BOUNDED_PREVIEW_MAX_SOURCE_CHARS)),
      options,
    ).text;
  }
  return projectMarkdownPreview(transform(source), options).text;
}

export function markdownPreviewText(
  markdown: string,
  options: MarkdownPreviewTextOptions = {},
): string {
  return projectBoundedText(markdown, options, richAnswerText);
}

export function markdownTextPreview(
  markdown: string,
  options: MarkdownPreviewTextOptions = {},
): string {
  return projectBoundedText(markdown, options, (input) => input);
}

export function streamingMarkdownPreviewText(markdown: string): { text: string; pendingLink: boolean } {
  return projectMarkdownPreview(markdown, {}, true);
}

function projectMarkdownPreview(
  markdown: string,
  options: MarkdownPreviewTextOptions,
  streaming = false,
): { text: string; pendingLink: boolean } {
  const source = markdown;
  let root = previewParser.parse(source);
  let pendingLink = false;
  if (streaming && source.includes('](')) {
    for (const closing of [')'.repeat(32), '>)', '")', "')"]) {
      const continued = previewParser.parse(source + closing);
      const candidates: Nodes[] = [continued];
      while (candidates.length > 0) {
        const node = candidates.pop()!;
        if ((node.type === 'link' || node.type === 'image')
          && (node.position?.start.offset ?? source.length) < source.length
          && (node.position?.end.offset ?? 0) > source.length) {
          root = continued;
          pendingLink = true;
          break;
        }
        if ('children' in node) {
          for (const child of node.children) candidates.push(child);
        }
      }
      if (pendingLink) break;
    }
  }
  const stack: Array<Nodes | string> = [root];
  const parts: string[] = [];
  const includeImageAlt = options.includeImageAlt !== false;
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (typeof node === 'string') {
      parts.push(node);
      continue;
    }
    if (pendingLink && (node.position?.start.offset ?? 0) >= source.length) continue;
    switch (node.type) {
      case 'text':
      case 'inlineCode':
        parts.push(node.value);
        break;
      case 'code':
        parts.push(' ', node.value, ' ');
        break;
      case 'image':
      case 'imageReference':
        if (includeImageAlt) parts.push(node.alt?.trim() || options.imageFallback || '');
        break;
      case 'html':
        if (includeImageAlt) {
          const image = htmlImgToImageNode(node);
          if (image) parts.push(image.alt?.trim() || options.imageFallback || '', ' ');
        }
        break;
      case 'definition':
        break;
      case 'break':
      case 'thematicBreak':
        parts.push(' ');
        break;
      default:
        if ('children' in node) {
          const block = node.type !== 'emphasis' && node.type !== 'strong'
            && node.type !== 'delete' && node.type !== 'link' && node.type !== 'linkReference';
          if (block) {
            parts.push(' ');
            stack.push(' ');
          }
          for (let index = node.children.length - 1; index >= 0; index--) {
            stack.push(node.children[index]);
          }
        }
    }
  }
  return { text: parts.join('').replace(/\s+/gu, ' ').trim(), pendingLink };
}
