import type { Element, ElementContent, Properties, Root } from 'hast';
import rehypeHighlight from 'rehype-highlight';
import { common, createLowlight } from 'lowlight';
import { visit } from 'unist-util-visit';
import protobuf from 'highlight.js/lib/languages/protobuf';
import powershell from 'highlight.js/lib/languages/powershell';
import fsharp from 'highlight.js/lib/languages/fsharp';
import http from 'highlight.js/lib/languages/http';
import solidity from 'highlightjs-solidity/src/languages/solidity.js';

type HighlightTransformer = ReturnType<typeof rehypeHighlight>;

interface HighlightEntry {
  children: Element['children'];
  classes: string[];
  classesKey: string;
  codeText: string;
  bytes: number;
  hitCount: number;
}

const HIGHLIGHT_LANGUAGES = {
  ...common,
  protobuf,
  powershell,
  fsharp,
  http,
  solidity,
};

const PLAIN_LANGUAGE_NAMES = new Set(['plaintext', 'text', 'txt', 'plain', 'nohighlight', 'no-highlight']);
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
export const DEFER_STREAMING_CODE_LENGTH = 8 * 1024;
export const VIEWPORT_HIGHLIGHT_MIN_CHARS = 24 * 1024;
export const VIEWPORT_HIGHLIGHT_PROP = 'dataViewportHighlight';
export const VIEWPORT_HIGHLIGHT_ATTR = 'data-viewport-highlight';

const cache = new Map<string, HighlightEntry>();
const latestUnreusedByClasses = new Map<string, string>();
let cacheBytes = 0;
let sharedTransformer: HighlightTransformer | undefined;
let sharedLowlight: ReturnType<typeof createLowlight> | undefined;

function getSharedLowlight(): ReturnType<typeof createLowlight> {
  if (!sharedLowlight) {
    sharedLowlight = createLowlight(HIGHLIGHT_LANGUAGES);
  }
  return sharedLowlight;
}

export function resolveViewportHighlightLanguage(classes: readonly unknown[]): string | null {
  for (const value of classes) {
    if (typeof value !== 'string') continue;
    const match = /^(?:lang|language)-(.+)$/i.exec(value);
    if (!match) continue;
    const lang = match[1].toLowerCase();
    if (PLAIN_LANGUAGE_NAMES.has(lang)) return null;
    if (getSharedLowlight().registered(lang)) return lang;
    return null;
  }
  return null;
}

export function highlightCodeToHast(language: string, code: string): Root | null {
  const normalized = language.trim().toLowerCase();
  if (!normalized || PLAIN_LANGUAGE_NAMES.has(normalized)) return null;
  const lowlight = getSharedLowlight();
  if (!lowlight.registered(normalized)) return null;
  try {
    return lowlight.highlight(normalized, code);
  } catch {
    return null;
  }
}

function cloneProperties(properties: Properties | undefined): Properties {
  if (!properties) return {};
  const cloned: Properties = {};
  for (const key in properties) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = properties[key];
    cloned[key] = Array.isArray(value) ? [...value] : value;
  }
  return cloned;
}

function cloneHastNode(node: ElementContent): ElementContent {
  if (node.type === 'text') return { type: 'text', value: node.value };
  if (node.type === 'element') {
    return {
      type: 'element',
      tagName: node.tagName,
      properties: cloneProperties(node.properties),
      children: cloneHastChildren(node.children),
    };
  }
  if (node.type === 'comment') return { type: 'comment', value: node.value };
  return { ...node };
}

function cloneHastChildren(children: readonly ElementContent[]): ElementContent[] {
  const cloned = new Array<ElementContent>(children.length);
  for (let i = 0; i < children.length; i++) {
    cloned[i] = cloneHastNode(children[i]);
  }
  return cloned;
}

function estimateHastBytes(children: readonly ElementContent[]): number {
  let total = 32;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type === 'text') {
      total += 32 + node.value.length * 2;
    } else if (node.type === 'element') {
      total += 64 + node.tagName.length * 2;
      const className = node.properties?.className;
      if (Array.isArray(className)) {
        for (let j = 0; j < className.length; j++) {
          total += 16 + String(className[j]).length * 2;
        }
      }
      total += estimateHastBytes(node.children);
    } else if (node.type === 'comment') {
      total += 32 + node.value.length * 2;
    } else {
      total += 64;
    }
  }
  return total;
}

function isUnclosedFencedCodeBlock(preNode: Element, fileValue: unknown): boolean {
  if (typeof fileValue !== 'string') return false;
  const startOffset = preNode.position?.start?.offset;
  const endOffset = preNode.position?.end?.offset;
  if (typeof startOffset !== 'number' || typeof endOffset !== 'number') return false;
  if (endOffset < fileValue.length) return false;
  const firstNewline = fileValue.indexOf('\n', startOffset);
  const openEnd = firstNewline === -1 || firstNewline > endOffset ? endOffset : firstNewline;
  let openLine = fileValue.slice(startOffset, openEnd);
  if (openLine.endsWith('\r')) openLine = openLine.slice(0, -1);
  const openMatch = OPEN_FENCE_RE.exec(openLine);
  if (!openMatch) return false;
  if (firstNewline === -1 || firstNewline >= endOffset) return true;
  const lastNewline = fileValue.lastIndexOf('\n', endOffset - 1);
  if (lastNewline < firstNewline) return true;
  let closeLine = fileValue.slice(lastNewline + 1, endOffset);
  if (closeLine.endsWith('\r')) closeLine = closeLine.slice(0, -1);
  const closeMatch = OPEN_FENCE_RE.exec(closeLine);
  if (!closeMatch) return true;
  if (closeMatch[1][0] !== openMatch[1][0] || closeMatch[1].length < openMatch[1].length) {
    return true;
  }
  return closeLine.slice(closeMatch[0].length).trim().length > 0;
}

function deleteEntry(key: string, entry: HighlightEntry): void {
  cacheBytes -= entry.bytes;
  cache.delete(key);
  if (latestUnreusedByClasses.get(entry.classesKey) === key) {
    latestUnreusedByClasses.delete(entry.classesKey);
  }
}

function remember(
  key: string,
  classesKey: string,
  codeText: string,
  node: Element,
  seenKeys: Set<string>,
): void {
  const classes = node.properties.className;
  if (!Array.isArray(classes)) return;
  const children = cloneHastChildren(node.children);
  const bytes = 2 * (key.length + classesKey.length) + estimateHastBytes(children);
  if (bytes > MAX_CACHE_BYTES) return;
  const previous = cache.get(key);
  if (previous) {
    deleteEntry(key, previous);
  } else {
    const latestKey = latestUnreusedByClasses.get(classesKey);
    if (latestKey !== undefined && latestKey !== key && !seenKeys.has(latestKey)) {
      const latestEntry = cache.get(latestKey);
      if (
        latestEntry &&
        latestEntry.hitCount === 0 &&
        latestEntry.codeText.length < codeText.length &&
        codeText.startsWith(latestEntry.codeText)
      ) {
        deleteEntry(latestKey, latestEntry);
      }
    }
  }
  cache.set(key, {
    children,
    classes: classes.map(String),
    classesKey,
    codeText,
    bytes,
    hitCount: 0,
  });
  latestUnreusedByClasses.set(classesKey, key);
  cacheBytes += bytes;
  while (cacheBytes > MAX_CACHE_BYTES || cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value!;
    deleteEntry(oldest, cache.get(oldest)!);
  }
}

function withHljsClass(classes: readonly unknown[]): string[] {
  const normalized = classes.map(String);
  return normalized.includes('hljs') ? normalized : ['hljs', ...normalized];
}

export function rehypeHighlightShared(): HighlightTransformer {
  if (sharedTransformer) return sharedTransformer;
  const highlight = rehypeHighlight({
    languages: HIGHLIGHT_LANGUAGES,
  });
  sharedTransformer = (tree, file) => {
    const misses: Array<{ key: string; classesKey: string; codeText: string; node: Element }> = [];
    const hits: Array<{ node: Element; entry: HighlightEntry }> = [];
    const viewportDeferred: Array<{ node: Element; classes: string[]; language: string | null }> = [];
    const seenKeys = new Set<string>();
    let needsHighlight = false;

    visit(tree, 'element', (node, _index, parent) => {
      if (node.tagName !== 'code' || parent?.type !== 'element' || parent.tagName !== 'pre') return;
      const classes = node.properties.className;
      if (
        !Array.isArray(classes) ||
        classes.includes('no-highlight') ||
        classes.includes('nohighlight')
      )
        return;
      if (!classes.some((value) => typeof value === 'string' && /^(lang|language)-./.test(value)))
        return;
      if (node.children.length !== 1 || node.children[0].type !== 'text') {
        needsHighlight = true;
        return;
      }
      const codeText = node.children[0].value;
      if (codeText.length >= VIEWPORT_HIGHLIGHT_MIN_CHARS) {
        const language = resolveViewportHighlightLanguage(classes);
        viewportDeferred.push({
          node,
          classes: withHljsClass(classes),
          language,
        });
        return;
      }
      const classesKey = classes.join('\0');
      const key = `${classesKey}\0${codeText}`;
      seenKeys.add(key);
      const entry = cache.get(key);
      if (!entry) {
        needsHighlight = true;
        if (!isUnclosedFencedCodeBlock(parent, file.value)) {
          misses.push({ key, classesKey, codeText, node });
        }
        return;
      }
      entry.hitCount += 1;
      if (latestUnreusedByClasses.get(entry.classesKey) === key) {
        latestUnreusedByClasses.delete(entry.classesKey);
      }
      cache.delete(key);
      cache.set(key, entry);
      hits.push({ node, entry });
    });

    const finalizeViewportDeferred = () => {
      for (const { node, classes, language } of viewportDeferred) {
        node.properties.className = classes;
        if (language) {
          node.properties[VIEWPORT_HIGHLIGHT_PROP] = language;
        }
      }
    };

    if (!needsHighlight) {
      for (const { node, entry } of hits) {
        node.children = cloneHastChildren(entry.children);
        node.properties.className = [...entry.classes];
      }
      finalizeViewportDeferred();
      return;
    }

    for (const { node, entry } of hits) {
      node.properties.className = [...entry.classes, 'no-highlight'];
    }
    for (const { node, classes } of viewportDeferred) {
      node.properties.className = [...classes, 'no-highlight'];
    }
    const messagesBefore = file.messages.length;
    try {
      highlight(tree, file);
    } finally {
      for (const { node, entry } of hits) {
        node.children = cloneHastChildren(entry.children);
        node.properties.className = [...entry.classes];
      }
      finalizeViewportDeferred();
    }
    if (file.messages.length === messagesBefore) {
      for (const { key, classesKey, codeText, node } of misses) {
        remember(key, classesKey, codeText, node, seenKeys);
      }
    }
  };
  return sharedTransformer;
}

function endsInOpenFence(source: string, node: Element, code: string, syntheticCloser: boolean): boolean {
  const start = node.position?.start.offset;
  if (start === undefined || node.position?.end.offset !== source.length) return false;
  const marker = source[start];
  if (marker !== '`' && marker !== '~') return false;
  if (syntheticCloser || node.position.end.column === 1 || !source.trimEnd().endsWith(marker)) return true;
  const bodyLines = code.match(/\r\n|[\r\n]/g)?.length ?? 0;
  return bodyLines === node.position.end.line - node.position.start.line;
}

export function rehypeHighlightStreaming({ syntheticCloser = false } = {}): HighlightTransformer {
  const highlight = rehypeHighlightShared();
  return (tree, file) => {
    const source = file.value;
    if (typeof source !== 'string' || source.length < DEFER_STREAMING_CODE_LENGTH) {
      return highlight(tree, file);
    }
    let deferred: Element | undefined;
    visit(tree, 'element', (node, _index, parent) => {
      if (node.tagName !== 'code' || parent?.type !== 'element' || parent.tagName !== 'pre') return;
      const classes = node.properties.className;
      if (!Array.isArray(classes) || !classes.some(value => /^language-./.test(String(value))) ||
        classes.includes('no-highlight') || classes.includes('nohighlight')) return;
      const [child] = node.children;
      if (node.children.length !== 1 || child?.type !== 'text' ||
        child.value.length < DEFER_STREAMING_CODE_LENGTH || !endsInOpenFence(source, node, child.value, syntheticCloser)) return;
      deferred = node;
      node.properties.className = ['no-highlight', ...classes];
      return false;
    });
    try {
      highlight(tree, file);
    } finally {
      if (deferred && Array.isArray(deferred.properties.className)) deferred.properties.className[0] = 'hljs';
    }
  };
}
