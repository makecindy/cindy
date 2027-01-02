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

function dropUnclosedLinkTail(text: string): string {
  const destinationStart = text.lastIndexOf('](');
  if (destinationStart < 0 || text.indexOf(')', destinationStart) !== -1) return text;
  const labelStart = text.lastIndexOf('[', destinationStart);
  if (labelStart < 0) return text;
  return text.slice(0, labelStart > 0 && text[labelStart - 1] === '!' ? labelStart - 1 : labelStart);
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
