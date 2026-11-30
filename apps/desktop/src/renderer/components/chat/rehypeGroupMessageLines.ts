import type { ElementContent, Root } from 'hast';
import { visit } from 'unist-util-visit';

/** Preserve authored prose spacing after Markdown has identified its blocks. */
export function rehypeGroupMessageLines() {
  return (tree: Root) => {
    let precedingParagraphEnd: number | undefined;
    for (const block of tree.children) {
      if (block.type === 'text') continue;
      if (block.type === 'element' && block.tagName === 'p' && block.position) {
        if (precedingParagraphEnd !== undefined) {
          const blankLines = block.position.start.line - precedingParagraphEnd - 1;
          if (blankLines > 0) block.properties.style = `margin-top: ${blankLines}lh`;
        }
        precedingParagraphEnd = block.position.end.line;
      } else {
        precedingParagraphEnd = undefined;
      }
    }
    visit(tree, 'text', (node, index, parent) => {
      // Generated separators between blocks or after explicit <br> have no source position.
      if (!node.position || !node.value.includes('\n') || parent?.type !== 'element' ||
        parent.tagName === 'code' || index === undefined) return;
      const lines: ElementContent[] = [];
      for (const line of node.value.split(/\r?\n/)) {
        if (lines.length) lines.push({ type: 'element', tagName: 'br', properties: {}, children: [] });
        lines.push({ type: 'text', value: line });
      }
      parent.children.splice(index, 1, ...lines);
      return index + lines.length;
    });
  };
}
