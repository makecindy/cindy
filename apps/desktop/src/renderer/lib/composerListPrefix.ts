export type OrderedMarker = '.' | ')' | '、';

const TAB_SIZE = 4;

export interface ComposerListMarkerSource {
  attrs?: {
    marker?: unknown;
    separator?: unknown;
    start?: unknown;
  };
}

export function expandedIndentWidth(text: string): number {
  let column = 0;
  for (const character of text) {
    if (character === '\t') {
      column += TAB_SIZE - (column % TAB_SIZE);
    } else {
      column += 1;
    }
  }
  return column;
}

export function orderedListMarker(node: ComposerListMarkerSource): OrderedMarker {
  const marker = node.attrs?.marker;
  return marker === ')' || marker === '、' ? marker : '.';
}

export function orderedListSeparator(
  node: ComposerListMarkerSource,
  marker: OrderedMarker,
): string {
  if (marker === '、') return '';
  const separator = node.attrs?.separator;
  return typeof separator === 'string' && /^[ \t]+$/.test(separator) ? separator : ' ';
}

export function bulletListMarker(node: ComposerListMarkerSource): string {
  const marker = node.attrs?.marker;
  return marker === '+' || marker === '*' || marker === '•' ? marker : '-';
}

export function bulletListSeparator(node: ComposerListMarkerSource): string {
  const separator = node.attrs?.separator;
  return typeof separator === 'string' && /^[ \t]+$/.test(separator) ? separator : ' ';
}

function orderedListStart(node: ComposerListMarkerSource): number {
  const start = node.attrs?.start;
  return typeof start === 'number' && Number.isInteger(start) && start > 0 ? start : 1;
}

export function listItemPrefix(
  node: ComposerListMarkerSource,
  ordered: boolean,
  itemIndex: number,
): string {
  if (!ordered) return `${bulletListMarker(node)}${bulletListSeparator(node)}`;
  const marker = orderedListMarker(node);
  return `${orderedListStart(node) + itemIndex}${marker}${orderedListSeparator(node, marker)}`;
}
