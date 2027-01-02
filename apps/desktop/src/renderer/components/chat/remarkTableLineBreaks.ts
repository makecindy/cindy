import type { Nodes, Root } from 'mdast';

const TABLE_LINE_BREAK_TAG = /^<br\s*\/?>$/i;

function replaceTableCellBreaks(node: Nodes, inCell: boolean): void {
  if (!('children' in node)) return;
  const withinCell = inCell || node.type === 'tableCell';
  node.children.forEach((child, index) => {
    if (withinCell && child.type === 'html' && TABLE_LINE_BREAK_TAG.test(child.value)) {
      (node.children as Nodes[])[index] = { type: 'break', position: child.position };
    } else {
      replaceTableCellBreaks(child, withinCell);
    }
  });
}

export function remarkTableLineBreaks() {
  return (tree: Root) => replaceTableCellBreaks(tree, false);
}
