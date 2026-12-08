import type { Element } from 'hast';
import rehypeHighlight from 'rehype-highlight';
import { common } from 'lowlight';
import { visit } from 'unist-util-visit';
import protobuf from 'highlight.js/lib/languages/protobuf';
import powershell from 'highlight.js/lib/languages/powershell';
import fsharp from 'highlight.js/lib/languages/fsharp';
import http from 'highlight.js/lib/languages/http';
import solidity from 'highlightjs-solidity/src/languages/solidity.js';

type HighlightTransformer = ReturnType<typeof rehypeHighlight>;
interface HighlightEntry {
  children: string;
  classes: string[];
  classesKey: string;
  codeText: string;
  bytes: number;
}

const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;
export const DEFER_STREAMING_CODE_LENGTH = 8 * 1024;
const cache = new Map<string, HighlightEntry>();
let cacheBytes = 0;
let sharedTransformer: HighlightTransformer | undefined;

function remember(key: string, classesKey: string, codeText: string, node: Element): void {
  const children = JSON.stringify(node.children);
  const classes = node.properties.className;
  if (!Array.isArray(classes)) return;
  const bytes = 2 * (key.length + children.length + JSON.stringify(classes).length);
  if (bytes > MAX_CACHE_BYTES) return;
  const previous = cache.get(key);
  if (previous) {
    cacheBytes -= previous.bytes;
    cache.delete(key);
  } else {
    for (const [existingKey, existing] of cache) {
      if (
        existing.classesKey === classesKey &&
        existing.codeText.length < codeText.length &&
        codeText.startsWith(existing.codeText)
      ) {
        cacheBytes -= existing.bytes;
        cache.delete(existingKey);
        break;
      }
    }
  }
  cache.set(key, { children, classes: [...classes], classesKey, codeText, bytes });
  cacheBytes += bytes;
  while (cacheBytes > MAX_CACHE_BYTES || cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value!;
    cacheBytes -= cache.get(oldest)!.bytes;
    cache.delete(oldest);
  }
}

export function rehypeHighlightShared(): HighlightTransformer {
  if (sharedTransformer) return sharedTransformer;
  const highlight = rehypeHighlight({ languages: { ...common, protobuf, powershell, fsharp, http, solidity } });
  sharedTransformer = (tree, file) => {
    const misses: Array<{ key: string; classesKey: string; codeText: string; node: Element }> = [];
    const hits: Array<{ node: Element; entry: HighlightEntry }> = [];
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
      if (
        node.children.length !== 1 ||
        node.children[0].type !== 'text' ||
        node.children[0].value.length > 64 * 1024
      )
        return;
      const codeText = node.children[0].value;
      const classesKey = JSON.stringify(classes);
      const key = `${classesKey}\0${codeText}`;
      const entry = cache.get(key);
      if (!entry) {
        misses.push({ key, classesKey, codeText, node });
        return;
      }
      cache.delete(key);
      cache.set(key, entry);
      hits.push({ node, entry });
      node.properties.className = [...entry.classes, 'no-highlight'];
    });
    const messagesBefore = file.messages.length;
    try {
      highlight(tree, file);
    } finally {
      for (const { node, entry } of hits) {
        node.children = JSON.parse(entry.children) as Element['children'];
        node.properties.className = [...entry.classes];
      }
    }
    if (file.messages.length === messagesBefore) {
      for (const { key, classesKey, codeText, node } of misses) remember(key, classesKey, codeText, node);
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
