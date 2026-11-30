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
      if (!node.value.includes('\n') || parent?.type !== 'element' || index === undefined ||
        !['p', 'strong', 'em', 'del', 'a', 'li'].includes(parent.tagName)) return;
      // The Markdown converter also formats block siblings and explicit hard breaks with LF.
      const previous = parent.children[index - 1];
      if (!node.position && node.value === '\n' && (parent.tagName === 'li' ||
        (previous?.type === 'element' && previous.tagName === 'br'))) return;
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
