import type { Element, ElementContent, Root, RootContent } from 'hast';
import rehypeSlug from 'rehype-slug';

export const HEADING_SLUG_TEXT_ATTR = 'data-slug-text';

const HEADING_TAG = /^h[1-6]$/;

type HastNode = Root | RootContent | ElementContent;

function headingText(node: HastNode): string {
  if ('children' in node) return node.children.map(descendantText).join('');
  return 'value' in node ? String(node.value) : '';
}

function descendantText(node: HastNode): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(descendantText).join('') : '';
}

function markHeadings(node: HastNode): void {
  if (node.type === 'element' && HEADING_TAG.test(node.tagName) && !node.properties.id) {
    node.properties.dataSlugText = headingText(node);
  }
  if ('children' in node) for (const child of node.children) markHeadings(child);
}

export function rehypeMarkHeadingSlugText() {
  return (tree: Root) => {
    markHeadings(tree);
  };
}

const runRehypeSlug = (rehypeSlug as unknown as () => (tree: Root) => void)();

export function assignStreamingHeadingIds(container: HTMLElement): void {
  const headings = container.querySelectorAll<HTMLElement>(`[${HEADING_SLUG_TEXT_ATTR}]`);
  if (headings.length === 0) return;
  const tree: Root = {
    type: 'root',
    children: Array.from(headings, (heading): Element => ({
      type: 'element',
      tagName: 'h1',
      properties: {},
      children: [{ type: 'text', value: heading.getAttribute(HEADING_SLUG_TEXT_ATTR) ?? '' }],
    })),
  };
  runRehypeSlug(tree);
  tree.children.forEach((node, index) => {
    const id = String((node as Element).properties.id ?? '');
    if (headings[index].id !== id) headings[index].id = id;
  });
}
