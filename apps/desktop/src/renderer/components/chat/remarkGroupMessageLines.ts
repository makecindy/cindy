import type { PhrasingContent, Root } from 'mdast';
import { visit } from 'unist-util-visit';

/** Preserve authored breaks while paragraph text is still distinct from list layout. */
export function remarkGroupMessageLines() {
  return (tree: Root) => {
    let precedingParagraphEnd: number | undefined;
    for (const block of tree.children) {
      if (block.type === 'paragraph' && block.position) {
        if (precedingParagraphEnd !== undefined) {
          const blankLines = block.position.start.line - precedingParagraphEnd - 1;
          if (blankLines > 0) {
            block.data ??= {};
            block.data.hProperties = { ...block.data.hProperties, style: `margin-top: ${blankLines}lh` };
          }
        }
        precedingParagraphEnd = block.position.end.line;
      } else {
        precedingParagraphEnd = undefined;
      }
    }
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || index === undefined || !node.value.includes('\n')) return;
      const parts: PhrasingContent[] = [];
      for (const line of node.value.split(/\r?\n/)) {
        if (parts.length) parts.push({ type: 'break' });
        parts.push({ type: 'text', value: line });
      }
      parent.children.splice(index, 1, ...parts);
      return index + parts.length;
    });
  };
}
