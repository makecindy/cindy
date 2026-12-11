import { memo, useMemo } from 'react';
import ReactMarkdown, { type Components, type UrlTransform } from 'react-markdown';
import type { Element, Root } from 'hast';
import type { Plugin, PluggableList } from 'unified';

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

const StreamingMarkdownBlock = memo(function StreamingMarkdownBlock({
  tree,
  components,
  urlTransform,
}: BlockProps) {
  const plugins = useMemo<PluggableList>(() => [
    (() => () => structuredClone(tree)) as Plugin<[], Root>,
  ], [tree]);
  return (
    <ReactMarkdown rehypePlugins={plugins} components={components} urlTransform={urlTransform} skipHtml>
      {''}
    </ReactMarkdown>
  );
}, (previous, next) =>
  previous.signature === next.signature &&
  previous.components === next.components &&
  previous.urlTransform === next.urlTransform,
);

export function createStreamingMarkdownBlockCache() {
  const signatures = new WeakMap<Element, string>();
  const capture: Plugin<[], Root> = () => (tree) => {
    for (const node of tree.children) {
      if (node.type === 'element') signatures.set(node, JSON.stringify(node));
    }
  };
  const wrap: Plugin<[], Root> = () => (tree) => {
    tree.children = tree.children.map((node) => {
      if (node.type !== 'element') return node;
      const signature = signatures.get(node);
      if (signature === undefined) return node;
      const keys: string[] = [];
      const collectKeys = (element: Element) => {
        const key = element.properties.dataWfKey;
        if (typeof key === 'string') keys.push(key);
        for (const child of element.children) {
          if (child.type === 'element') collectKeys(child);
        }
      };
      collectKeys(node);
      const block: BlockElement = {
        type: 'element',
        tagName: BLOCK_TAG,
        properties: {},
        children: [],
        data: { streamBlock: {
          signature: `${signature}\n${JSON.stringify(keys)}`,
          tree: { type: 'root', children: [node] },
        } },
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
