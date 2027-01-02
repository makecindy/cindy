import type { Element, ElementContent, Root as HastRoot, RootContent as HastRootContent } from 'hast';
import type { Nodes, Parent, PhrasingContent, Root, RootContent } from 'mdast';
import rehypeSlug from 'rehype-slug';
import type { Plugin } from 'unified';
import { isCarouselFenceLanguage } from '@cindy/maker-shared/markdown-carousel';
import type { PluginMessageBlock, PluginMessageSpan, PluginMessageItem } from '../../../shared/pluginUi';

type Position = PluginMessageItem['position'];
type InlineBlock = Extract<Nodes, { type: 'paragraph' | 'heading' | 'tableCell' }>;
type Block = InlineBlock | Extract<Nodes, { type: 'code' | 'math' }>;
type Cell = { table: number; row: number; column: number };
export type MessageLayout = ReadonlyMap<string, ReadonlySet<Position>>;

function walkBlocks(root: Root, part: number, visit: (node: Block, parent: Parent, id: string,
  kind: PluginMessageBlock['kind'], cell?: Cell) => void) {
  let serial = 0, table = 0;
  const nextId = () => `${part}.${serial++}`;
  function walk(parent: Parent, context: 'paragraph' | 'listItem' | 'quote') {
    for (const node of [...parent.children]) {
      switch (node.type) {
        case 'paragraph': visit(node, parent, nextId(), context); break;
        case 'code':
          if (!isCarouselFenceLanguage(node.lang)) visit(node, parent, nextId(), node.type);
          break;
        case 'heading':
        case 'math': visit(node, parent, nextId(), node.type); break;
        case 'list': walk(node, 'listItem'); break;
        case 'listItem': walk(node, 'listItem'); break;
        case 'blockquote': walk(node, 'quote'); break;
        case 'table':
          node.children.forEach((line, row) => line.children.forEach((cell, column) =>
            visit(cell, line, nextId(), 'tableCell', { table, row, column })));
          table++;
          break;
      }
    }
  }
  walk(root, 'paragraph');
}

function readable(node: PhrasingContent): string {
  switch (node.type) {
    case 'text':
    case 'inlineCode':
    case 'inlineMath': return node.value;
    case 'break': return '\n';
    case 'image':
    case 'imageReference': return node.alt ?? '';
    case 'link':
      if (node.data?.hProperties?.['data-bare-path'] !== undefined) return '';
      return node.children.map(readable).join('');
    default: return 'children' in node ? node.children.map(readable).join('') : '';
  }
}

function footnoteNumbers(root: Root): ReadonlyMap<string, number> {
  const numbers = new Map<string, number>();
  const visit = (node: Nodes) => {
    if (node.type === 'footnoteDefinition') return;
    if (node.type === 'footnoteReference' && !numbers.has(node.identifier)) numbers.set(node.identifier, numbers.size + 1);
    if ('children' in node) node.children.forEach(visit);
  };
  visit(root);
  return numbers;
}

function withFootnoteNumbersAsText(children: PhrasingContent[], numbers: ReadonlyMap<string, number>): PhrasingContent[] {
  return children.map((child): PhrasingContent => {
    if (child.type === 'footnoteReference') return { type: 'text', value: String(numbers.get(child.identifier) ?? '') };
    return 'children' in child ? { ...child, children: withFootnoteNumbersAsText(child.children, numbers) } : child;
  });
}

function tableCellCopyText(node: PhrasingContent): string {
  return 'children' in node ? node.children.map(tableCellCopyText).join('') : readable(node);
}

function protectedKind(node: PhrasingContent): PluginMessageSpan['kind'] | undefined {
  switch (node.type) {
    case 'inlineCode': return 'code';
    case 'inlineMath': return 'math';
    case 'link':
    case 'linkReference': return 'link';
    case 'image':
    case 'imageReference': return 'image';
  }
}

export function collectMessageBlocks(root: Root, part: number, blocks: PluginMessageBlock[]) {
  walkBlocks(root, part, (node, _parent, id, kind, cell) => {
    const spans: PluginMessageSpan[] = [];
    let text = '';
    function read(child: PhrasingContent) {
      const type = protectedKind(child);
      if (!type && 'children' in child) return child.children.forEach(read);
      const start = text.length;
      text += readable(child);
      if (type) spans.push({ kind: type, start, end: text.length });
    }
    if ('children' in node) node.children.forEach(read);
    else text = node.value;
    blocks.push({ id, kind, text, ...cell, ...(spans.length ? { spans } : {}) });
  });
}

export const messageSlotKey = (block: string, position: Position) => block + '/' + position;

function slot(block: string, position: Position): PhrasingContent {
  return { type: 'emphasis', children: [], data: { hName: 'span', hProperties: {
    'data-cindy-message-slot': messageSlotKey(block, position),
  } } };
}

function insertInline(block: InlineBlock, id: string, positions: ReadonlySet<Position>) {
  const offsets = [...positions].filter((value): value is number => typeof value === 'number').sort((a, b) => a - b);
  if (!offsets.length) return;
  let start = 0, cursor = 0;
  function split(children: PhrasingContent[]): PhrasingContent[] {
    return children.flatMap((child): PhrasingContent[] => {
      if ('children' in child && !protectedKind(child)) {
        child.children = split(child.children);
        return [child];
      }
      const text = readable(child);
      const end = start + text.length;
      const result: PhrasingContent[] = [];
      let from = 0;
      while (cursor < offsets.length && offsets[cursor] <= end) {
        const offset = offsets[cursor++], at = offset - start;
        if (child.type !== 'text' && at > 0 && at < text.length) continue;
        if (at > 0 && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at])) continue;
        if (at > from) result.push(child.type === 'text' ? { type: 'text', value: text.slice(from, at) } : child);
        result.push(slot(id, offset));
        from = at;
      }
      start = end;
      if (!from) result.push(child);
      else if (from < text.length) result.push({ type: 'text', value: text.slice(from) });
      return result;
    });
  }
  block.children = split(block.children);
}

const ORIGINAL_HEADING = 'data-cindy-original-heading';
const runRehypeSlug = (rehypeSlug as unknown as () => (tree: HastRoot) => void);

const isOriginalHeadingContent = (node: ElementContent) =>
  node.type === 'element' && node.properties[ORIGINAL_HEADING] !== undefined;

export const rehypeSlugWithOriginalHeadings: Plugin<[], HastRoot> = () => {
  const slug = runRehypeSlug();
  return tree => {
    const replaced: Array<[Element, ElementContent[]]> = [];
    const mark = (node: HastRoot | HastRootContent | ElementContent) => {
      if (!('children' in node)) return;
      const original = node.type === 'element' ? node.children.find(isOriginalHeadingContent) : undefined;
      if (node.type === 'element' && original?.type === 'element') {
        replaced.push([node, node.children.filter(child => child !== original)]);
        node.children = original.children;
      } else node.children.forEach(mark);
    };
    mark(tree);
    slug(tree);
    for (const [heading, children] of replaced) heading.children = children;
  };
};

export const remarkMessageSlots: Plugin<[number, MessageLayout], Root> = (part, layout) => tree => {
  const numbers = footnoteNumbers(tree);
  walkBlocks(tree, part, (node, parent, id) => {
    const positions = layout.get(id) ?? layout.get('*');
    if (!positions) return;
    if ('children' in node) {
      if (positions.has('replace')) {
        if (node.type === 'tableCell') {
          node.data ??= {};
          node.data.hProperties = { ...node.data.hProperties, 'data-cindy-original-cell': node.children.map(tableCellCopyText).join('') };
        }
        node.children = node.type === 'heading'
          ? [{ type: 'emphasis', children: withFootnoteNumbersAsText(node.children, numbers), data: { hName: 'span', hProperties: { [ORIGINAL_HEADING]: 'true' } } },
            slot(id, 'replace')]
          : [slot(id, 'replace')];
      } else insertInline(node, id, positions);
      if (positions.has('before')) node.children.unshift(slot(id, 'before'));
      if (positions.has('after')) node.children.push(slot(id, 'after'));
      return;
    }
    const children = parent.children as RootContent[];
    const index = children.indexOf(node);
    if (positions.has('after')) children.splice(index + 1, 0, slot(id, 'after'));
    if (positions.has('before')) children.splice(index, 0, slot(id, 'before'));
  });
};

export function visibleReadingBlock(root: HTMLElement | null) {
  const container = root?.closest('[data-scroll-container]');
  if (!container || !root || !document.elementsFromPoint) return;
  const viewport = container.getBoundingClientRect();
  const body = root.querySelector('.msg-markdown')?.getBoundingClientRect();
  if (!body) return;
  const x = body.left + body.width / 2;
  const top = Math.max(body.top, viewport.top);
  for (const offset of [12, 36, 64]) {
    if (top + offset >= viewport.bottom) break;
    for (const element of document.elementsFromPoint(x, top + offset)) {
      const anchor = element.closest('p, li, tr, pre, h1, h2, h3, h4, h5, h6');
      if (anchor && root.contains(anchor)) return anchor;
    }
  }
}
