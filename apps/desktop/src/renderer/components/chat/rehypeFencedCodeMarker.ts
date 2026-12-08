import type { Plugin } from 'unified';
import type { Element, Root } from 'hast';
import { visit } from 'unist-util-visit';

export const FENCED_CODE_PROP = 'dataFencedCode';

export const FENCED_CODE_ATTR = 'data-fenced-code';

export const rehypeFencedCodeMarker: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, 'element', (node: Element) => {
      if (node.tagName !== 'pre') return;
      for (const child of node.children) {
        if (child.type !== 'element' || child.tagName !== 'code') continue;
        child.properties = { ...child.properties, [FENCED_CODE_PROP]: '' };
      }
    });
  };
};
