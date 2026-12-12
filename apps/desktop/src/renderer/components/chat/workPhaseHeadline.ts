import { clipToColumns } from '@cindy/maker-shared/work-activity-projection';
import type { PhrasingContent, RootContent } from 'mdast';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const parser = unified()
  .data('micromarkExtensions', [{ disable: { null: ['htmlFlow', 'htmlText'] } }])
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkCjkFriendly)
  .freeze();

function bareDunderFileStem(node: PhrasingContent, source: string): string | undefined {
  if (node.type !== 'strong' || node.children.length !== 1 || node.children[0].type !== 'text') return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || source[end] !== '.' || !/\w/.test(source.charAt(end + 1))) return;
  const stem = source.slice(start, end);
  return /^__\w+__$/.test(stem) ? stem : undefined;
}

function firstPhrasingLine(children: PhrasingContent[], source: string): string {
  const pending = [...children].reverse();
  const fragments: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'break') break;
    const stem = bareDunderFileStem(node, source);
    if (stem) {
      fragments.push(stem);
      continue;
    }
    if ('children' in node) {
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]);
      }
      continue;
    }
    const value = node.type === 'text' || node.type === 'inlineCode' ? node.value
      : node.type === 'image' || node.type === 'imageReference' ? node.alt ?? ''
      : '';
    const lineEnd = value.indexOf('\n');
    fragments.push(lineEnd === -1 ? value : value.slice(0, lineEnd));
    if (lineEnd !== -1) break;
  }
  return fragments.join('').replace(/\s+/g, ' ').trim();
}

export function narrationHeadline(markdown: string, maxColumns = 84): string {
  const pending: RootContent[] = [...parser.parse(markdown).children].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      const headline = firstPhrasingLine(node.children, markdown);
      if (headline) return clipToColumns(headline, maxColumns);
    } else if ('children' in node) {
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]);
      }
    }
  }
  return '';
}
