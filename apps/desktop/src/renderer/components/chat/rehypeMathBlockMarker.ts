import type { Plugin } from 'unified';
import type { Element, Root } from 'hast';
import { visit } from 'unist-util-visit';

function isKatexDisplay(node: Element): boolean {
  if (node.tagName !== 'span') return false;
  const cls = node.properties?.className;
  return Array.isArray(cls) && cls.includes('katex-display');
}

export const rehypeMathBlockMarker: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, 'element', (node: Element, index, parent) => {
      if (index === undefined || parent === undefined) return;
      if (parent.type === 'element' && (parent as Element).properties?.dataMathBlock !== undefined) {
        return;
      }
      if (!isKatexDisplay(node)) return;
      const wrapper: Element = {
        type: 'element',
        tagName: 'div',
        properties: { dataMathBlock: '' },
        children: [node],
      };
      parent.children[index] = wrapper;
    });
  };
};
