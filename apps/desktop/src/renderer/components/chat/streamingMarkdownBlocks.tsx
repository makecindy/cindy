import { memo } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime, type Components as JsxComponents, type Jsx } from 'hast-util-to-jsx-runtime';
import { urlAttributes } from 'html-url-attributes';
import { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown';
import type { Element, ElementContent, Properties, Root, RootContent } from 'hast';
import type { Plugin } from 'unified';

import { getBlockWordFadeKeyRange } from './rehypeStreamWordFade';

const BLOCK_TAG = 'cindy-stream-block';

interface BlockSnapshot {
  signature: string;
  tree: Root;
}

interface BlockElement extends Element {
  data: NonNullable<Element['data']> & { streamBlock: BlockSnapshot };
}

interface BlockProps extends BlockSnapshot {
  components: Components;
  urlTransform?: UrlTransform;
}

interface HashState {
  h1: number;
  h2: number;
  count: number;
}

const UNIVERSAL_URL_ATTRS: string[] = [];
const TAG_URL_ATTRS = new Map<string, string[]>();

for (const [attr, tags] of Object.entries(urlAttributes)) {
  if (tags === null) UNIVERSAL_URL_ATTRS.push(attr);
}
for (const [attr, tags] of Object.entries(urlAttributes)) {
  if (!tags) continue;
  for (const tag of tags) {
    const existing = TAG_URL_ATTRS.get(tag);
    if (existing) existing.push(attr);
    else TAG_URL_ATTRS.set(tag, [...UNIVERSAL_URL_ATTRS, attr]);
  }
}

function createHashState(): HashState {
  return { h1: 0x811c9dc5, h2: 0x9e3779b1, count: 0 };
}

function mixInt(state: HashState, value: number): void {
  const v = value | 0;
  state.h1 = Math.imul(state.h1 ^ v, 0x01000193);
  state.h2 = Math.imul(state.h2 ^ (v + 0x9e3779b9), 0x85ebca6b);
  state.h2 = (state.h2 << 13) | (state.h2 >>> 19);
  state.count += 1;
}

function mixString(state: HashState, value: string): void {
  const len = value.length;
  mixInt(state, len);
  let h1 = state.h1;
  let h2 = state.h2;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x27d4eb2d);
  }
  state.h1 = h1;
  state.h2 = h2;
  state.count += len;
}

function hashPropertyValue(state: HashState, value: unknown): void {
  if (value === null) {
    mixInt(state, 1);
    return;
  }
  const valueType = typeof value;
  if (valueType === 'boolean') {
    mixInt(state, value ? 2 : 3);
    return;
  }
  if (valueType === 'number') {
    mixInt(state, 4);
    const num = value as number;
    mixInt(state, num | 0);
    if (!Number.isInteger(num)) mixString(state, String(num));
    return;
  }
  if (valueType === 'string') {
    mixInt(state, 5);
    mixString(state, value as string);
    return;
  }
  if (Array.isArray(value)) {
    mixInt(state, 6);
    mixInt(state, value.length);
    for (let i = 0; i < value.length; i++) hashPropertyValue(state, value[i]);
    mixInt(state, 7);
    return;
  }
  if (valueType === 'object') {
    mixInt(state, 8);
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const entry = record[key];
      if (entry === undefined) continue;
      mixString(state, key);
      hashPropertyValue(state, entry);
    }
    mixInt(state, 9);
  }
}

function hashNode(state: HashState, node: RootContent): void {
  if (node.type === 'text') {
    mixInt(state, 11);
    mixString(state, node.value);
    return;
  }
  if (node.type === 'element') {
    mixInt(state, 12);
    mixString(state, node.tagName);
    const props = node.properties;
    if (props) {
      for (const key in props) {
        if (!Object.hasOwn(props, key)) continue;
        const value = props[key];
        if (value === undefined) continue;
        mixString(state, key);
        hashPropertyValue(state, value);
      }
    }
    mixInt(state, 13);
    const pos = node.position;
    if (pos) {
      mixInt(state, pos.start.line);
      mixInt(state, pos.start.column);
      mixInt(state, pos.start.offset ?? -1);
      mixInt(state, pos.end.line);
      mixInt(state, pos.end.column);
      mixInt(state, pos.end.offset ?? -1);
    }
    const children = node.children;
    mixInt(state, children.length);
    for (let i = 0; i < children.length; i++) hashNode(state, children[i]);
    mixInt(state, 14);
    return;
  }
  if (node.type === 'comment') {
    mixInt(state, 15);
    mixString(state, node.value);
    return;
  }
  const rawType = (node as { type: string }).type;
  mixInt(state, rawType === 'raw' ? 16 : 17);
  const rawValue = (node as { value?: unknown }).value;
  if (typeof rawValue === 'string') mixString(state, rawValue);
}

function hashFallbackKeys(state: HashState, element: Element): void {
  const key = element.properties?.dataWfKey;
  if (typeof key === 'string') mixString(state, key);
  const children = element.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === 'element') hashFallbackKeys(state, child);
  }
}

function sanitizeElement(node: Element, urlTransform: UrlTransform): Element {
  let nextProperties: Properties | undefined;
  const props = node.properties;
  if (props) {
    const urlKeys = TAG_URL_ATTRS.get(node.tagName) ?? UNIVERSAL_URL_ATTRS;
    for (let i = 0; i < urlKeys.length; i++) {
      const key = urlKeys[i];
      if (!Object.hasOwn(props, key)) continue;
      const raw = props[key];
      const transformed = urlTransform(String(raw || ''), key, node);
      if (transformed !== raw) {
        if (!nextProperties) nextProperties = { ...props };
        nextProperties[key] = transformed as Properties[string];
      }
    }
  }

  const children = node.children;
  let nextChildren: ElementContent[] | undefined;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if ((child as { type: string }).type === 'raw') {
      if (!nextChildren) nextChildren = children.slice(0, i);
      continue;
    }
    const sanitized = child.type === 'element' ? sanitizeElement(child, urlTransform) : child;
    if (sanitized !== child && !nextChildren) {
      nextChildren = children.slice(0, i);
    }
    if (nextChildren) nextChildren.push(sanitized);
  }

  if (!nextProperties && !nextChildren) return node;
  return {
    ...node,
    properties: nextProperties ?? node.properties,
    children: nextChildren ?? node.children,
  };
}

function sanitizeBlockTree(tree: Root, urlTransform: UrlTransform): Root {
  const children = tree.children;
  let nextChildren: RootContent[] | undefined;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if ((child as { type: string }).type === 'raw') {
      if (!nextChildren) nextChildren = children.slice(0, i);
      continue;
    }
    const sanitized = child.type === 'element' ? sanitizeElement(child, urlTransform) : child;
    if (sanitized !== child && !nextChildren) {
      nextChildren = children.slice(0, i);
    }
    if (nextChildren) nextChildren.push(sanitized);
  }
  return nextChildren ? { ...tree, children: nextChildren } : tree;
}

function resolveElementKey(
  type: Parameters<Jsx>[0],
  props: Parameters<Jsx>[1],
  fallbackKey: string | undefined,
): string | undefined {
  const wfKey = props['data-wf-key'];
  if (typeof wfKey === 'string') {
    const node = props.node as Element | undefined;
    if (type === 'span' || node?.tagName === 'span') return wfKey;
  }
  return fallbackKey;
}

const keyedJsx: Jsx = (type, props, key) => jsx(type, props, resolveElementKey(type, props, key));
const keyedJsxs: Jsx = (type, props, key) => jsxs(type, props, resolveElementKey(type, props, key));

// memo-ignore-prop: tree
const StreamingMarkdownBlock = memo(
  function StreamingMarkdownBlock({ tree, components, urlTransform }: BlockProps) {
    const sanitized = sanitizeBlockTree(tree, urlTransform ?? defaultUrlTransform);
    return toJsxRuntime(sanitized, {
      Fragment,
      components: components as Partial<JsxComponents>,
      ignoreInvalidStyle: true,
      jsx: keyedJsx,
      jsxs: keyedJsxs,
      passKeys: true,
      passNode: true,
    });
  },
  (previous, next) =>
    previous.signature === next.signature &&
    previous.components === next.components &&
    previous.urlTransform === next.urlTransform,
);

export function createStreamingMarkdownBlockCache() {
  const signatures = new WeakMap<Element, HashState>();
  const capture: Plugin<[], Root> = () => (tree) => {
    for (const node of tree.children) {
      if (node.type === 'element') {
        const state = createHashState();
        hashNode(state, node);
        signatures.set(node, state);
      }
    }
  };
  const wrap: Plugin<[], Root> = () => (tree) => {
    tree.children = tree.children.map((node) => {
      if (node.type !== 'element') return node;
      const state = signatures.get(node);
      if (state === undefined) return node;
      mixInt(state, 0x55aa55aa);
      const keyRange = getBlockWordFadeKeyRange(node);
      if (keyRange) {
        mixInt(state, keyRange.end - keyRange.start);
        for (let i = keyRange.start; i < keyRange.end; i++) {
          mixString(state, keyRange.keys[i]);
        }
      } else {
        hashFallbackKeys(state, node);
      }
      const signature = `${(state.h1 >>> 0).toString(36)}:${(state.h2 >>> 0).toString(36)}:${state.count}`;
      const block: BlockElement = {
        type: 'element',
        tagName: BLOCK_TAG,
        properties: {},
        children: [],
        data: {
          streamBlock: {
            signature,
            tree: { type: 'root', children: [node] },
          },
        },
      };
      return block;
    });
  };
  return { capture, wrap };
}

export function withStreamingMarkdownBlocks(
  components: Components,
  urlTransform?: UrlTransform,
): Components {
  const blockComponents = {
    [BLOCK_TAG]: ({ node }: { node: BlockElement }) => (
      <StreamingMarkdownBlock
        {...node.data.streamBlock}
        components={components}
        urlTransform={urlTransform}
      />
    ),
  };
  return { ...components, ...blockComponents };
}
