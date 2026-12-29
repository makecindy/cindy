import type { Link, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { describe, expect, it } from 'vitest';
import {
  recoverBareSpaceLocalDestinations,
  recoverBareSpaceLocalImages,
} from '../bareSpaceLocalImages';

const parser = unified().use(remarkParse).use(remarkGfm);

function parseTree(markdown: string): Root {
  return parser.parse(markdown);
}

describe('bareSpaceLocalImages and bareSpaceLocalDestinations', () => {
  it('keeps recoverBareSpaceLocalImages aligned with task image delivery while recoverBareSpaceLocalDestinations also handles file:// images and links', () => {
    const posixImage = '/Users/tester/Library/Application Support/Cindy/shot (1).png';
    const fileImage = 'file:///Users/tester/Library/Application Support/Cindy/shot (2).png';
    const linkUrl = 'file:///Users/tester/Library/Application Support/Cindy/legal-research.md';
    const markdown = `![\`shot\`](${posixImage}) and ![file](${fileImage}) and [legal-research.md](${linkUrl})`;

    const imageOnlyTree = parseTree(markdown);
    expect(recoverBareSpaceLocalImages(imageOnlyTree, markdown)).toEqual([
      {
        start: 0,
        end: `![\`shot\`](${posixImage})`.length,
        alt: 'shot',
        url: posixImage,
        title: null,
      },
    ]);
    const imageOnlyLinks: Link[] = [];
    visit(imageOnlyTree, 'link', (node) => {
      imageOnlyLinks.push(node);
    });
    expect(imageOnlyLinks).toEqual([]);

    const destinationTree = parseTree(markdown);
    expect(
      recoverBareSpaceLocalDestinations(destinationTree, markdown).map((item) => [
        item.kind,
        item.kind === 'image' ? item.alt : item.label,
        item.url,
      ]),
    ).toEqual([
      ['image', 'shot', posixImage],
      ['image', 'file', fileImage],
      ['link', 'legal-research.md', linkUrl],
    ]);
  });

  it('recovers both local links and local images across paragraphs, headings, lists, and tables', () => {
    const docUrl = 'file:///Users/tester/Library/Application Support/Cindy/legal-research.md#L10-L20';
    const winUrl = 'C:\\Program Files\\Cindy\\notes (1).md:12';
    const imgUrl = 'file:///Users/tester/Library/Application Support/Cindy/diagram (1).png';
    const markdown = [
      `## [Heading Doc](${docUrl})`,
      '',
      `- [Win Notes](${winUrl})`,
      '',
      `| File | Preview |`,
      `| --- | --- |`,
      `| [Table Doc](${docUrl}) | ![Diagram](${imgUrl}) |`,
    ].join('\n');
    const tree = parseTree(markdown);

    const recovered = recoverBareSpaceLocalDestinations(tree, markdown);
    expect(recovered.map((item) => [item.kind, item.url])).toEqual([
      ['link', docUrl],
      ['link', winUrl],
      ['link', docUrl],
      ['image', imgUrl],
    ]);
  });

  it('normalizes uppercase FILE:// schemes and skips preceding non-local parens', () => {
    const markdown =
      '(see [note](foo (bar) and [doc](FILE:///Users/tester/Library/Application Support/doc.md))';
    const tree = parseTree(markdown);

    const recovered = recoverBareSpaceLocalDestinations(tree, markdown);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      kind: 'link',
      label: 'doc',
      url: 'file:///Users/tester/Library/Application Support/doc.md',
    });
  });

  it('does not wrap an existing autolink inside a nested link', () => {
    const markdown =
      '[see <https://example.com>](file:///Users/tester/Library/Application Support/doc.md)';
    const tree = parseTree(markdown);
    expect(recoverBareSpaceLocalDestinations(tree, markdown)).toEqual([]);

    const links: Link[] = [];
    visit(tree, 'link', (node) => {
      links.push(node);
    });
    expect(links.map((link) => link.url)).toEqual(['https://example.com']);
  });

  it('handles repeated unclosed candidate links in linear time', () => {
    const markdown = '[a](file:///Users/tester/Library/Application Support/ '.repeat(2_000);
    const tree = parseTree(markdown);
    const started = process.threadCpuUsage();
    expect(recoverBareSpaceLocalDestinations(tree, markdown)).toEqual([]);
    const usage = process.threadCpuUsage(started);
    expect((usage.user + usage.system) / 1_000).toBeLessThan(1_000);
  });

  it('preserves Windows separators in hostless media paths with parentheses', () => {
    const imageUrl = 'xdt-image:///C:\\My Pictures\\(draft)\\shot.png';
    const fileUrl = 'xdt-file:///C:\\My Docs\\(draft)\\report.pdf';
    const markdown = `![a](${imageUrl}) and [doc](${fileUrl})`;

    const imageTree = parseTree(markdown);
    expect(recoverBareSpaceLocalImages(imageTree, markdown).map((item) => item.url)).toEqual([
      imageUrl,
    ]);

    const destTree = parseTree(markdown);
    expect(
      recoverBareSpaceLocalDestinations(destTree, markdown).map((item) => [item.kind, item.url]),
    ).toEqual([
      ['image', imageUrl],
      ['link', fileUrl],
    ]);
  });

  it('separates parenthesized titles from file paths without stripping embedded filename parens', () => {
    const markdown =
      '[doc](file:///tmp/My Docs/report.md (Review)) ' +
      '![shot](file:///tmp/My Docs/shot.png (Caption)) ' +
      '[embedded](/tmp/My Docs/report (1).md)';
    const tree = parseTree(markdown);

    expect(
      recoverBareSpaceLocalDestinations(tree, markdown).map((item) => [
        item.kind,
        item.url,
        item.title,
      ]),
    ).toEqual([
      ['link', 'file:///tmp/My Docs/report.md', 'Review'],
      ['image', 'file:///tmp/My Docs/shot.png', 'Caption'],
      ['link', '/tmp/My Docs/report (1).md', null],
    ]);
  });

  it('retains distinct source positions for duplicate bare-space images and scales linearly across large blockquotes', () => {
    const imgUrl = 'file:///Users/tester/Library/Application Support/Cindy/shot (1).png';
    const dupMarkdown = `First ![a](${imgUrl})\n\nSecond ![a](${imgUrl})`;
    const dupTree = parseTree(dupMarkdown);
    recoverBareSpaceLocalDestinations(dupTree, dupMarkdown);
    const offsets: Array<number | undefined> = [];
    visit(dupTree, 'image', (node) => {
      offsets.push(node.position?.start.offset);
    });
    expect(offsets).toEqual([
      dupMarkdown.indexOf(`![a](${imgUrl})`),
      dupMarkdown.lastIndexOf(`![a](${imgUrl})`),
    ]);

    const quotedLines = Array.from(
      { length: 1_000 },
      () => '> [d](/tmp/My Docs/a.md)',
    ).join('\n');
    const quoteTree = parseTree(quotedLines);
    const started = process.threadCpuUsage();
    const recovered = recoverBareSpaceLocalDestinations(quoteTree, quotedLines);
    const usage = process.threadCpuUsage(started);
    expect(recovered).toHaveLength(1_000);
    expect((usage.user + usage.system) / 1_000).toBeLessThan(1_000);
  });

  it('recovers interior matches inside partially consumed emphasis, decodes Markdown escapes/entities, and skips deeply nested non-candidate subtrees', () => {
    const threeImages =
      '![a](/tmp/My Docs/_before.png) and ![b](/tmp/My Docs/after.png) and ![c](/tmp/My Docs/before_.png)';
    const imageTree = parseTree(threeImages);
    expect(recoverBareSpaceLocalImages(imageTree, threeImages).map((item) => item.url)).toEqual([
      '/tmp/My Docs/_before.png',
      '/tmp/My Docs/after.png',
      '/tmp/My Docs/before_.png',
    ]);

    const escapedAndEntity =
      '[a](/tmp/My Docs/report\\[1\\].md) and [b](/tmp/Research &amp; Development/report %20 100%.md) and [c](C:\\Program Files\\Research &amp; Dev\\a.md)';
    const decodedTree = parseTree(escapedAndEntity);
    expect(
      recoverBareSpaceLocalDestinations(decodedTree, escapedAndEntity).map((item) => item.url),
    ).toEqual([
      '/tmp/My Docs/report[1].md',
      '/tmp/Research & Development/report %20 100%.md',
      'C:\\Program Files\\Research & Dev\\a.md',
    ]);

    const deepAsterisks = `${'*'.repeat(2_400)}note${'*'.repeat(2_400)}\n\n[ok](https://example.com)`;
    const deepTree = parseTree(deepAsterisks);
    const started = process.threadCpuUsage();
    expect(recoverBareSpaceLocalDestinations(deepTree, deepAsterisks)).toEqual([]);
    const usage = process.threadCpuUsage(started);
    expect((usage.user + usage.system) / 1_000).toBeLessThan(500);
  });

  it('handles mixed-separator Windows paths, spaced first-segment POSIX paths, numbered labels, and deeply nested/long documents linearly', () => {
    const mixedWin = '![shot](C:/My Docs\\Cindy\\_shot.png)';
    expect(recoverBareSpaceLocalImages(parseTree(mixedWin), mixedWin).map((item) => item.url)).toEqual([
      'C:/My Docs\\Cindy\\_shot.png',
    ]);

    const spacedPosix = '[folder](/My Docs/output/) and [Makefile](/My Docs/Makefile)';
    expect(
      recoverBareSpaceLocalDestinations(parseTree(spacedPosix), spacedPosix).map((item) => item.url),
    ).toEqual(['/My Docs/output/', '/My Docs/Makefile']);

    const numberedLabel = '[1. **Report**](/tmp/My Docs/report.md)';
    const numberedTree = parseTree(numberedLabel);
    recoverBareSpaceLocalDestinations(numberedTree, numberedLabel);
    const links: Link[] = [];
    visit(numberedTree, 'link', (node) => {
      links.push(node);
    });
    expect(links).toHaveLength(1);
    expect(links[0]?.children).toEqual([
      { type: 'text', value: '1. ' },
      { type: 'strong', children: [{ type: 'text', value: 'Report' }] },
    ]);

    const nestedLink = `${'*'.repeat(2_400)}[doc](/tmp/My Docs/a.md)${'*'.repeat(2_400)}`;
    const nestedTree = parseTree(nestedLink);
    const nestedStart = process.threadCpuUsage();
    expect(recoverBareSpaceLocalDestinations(nestedTree, nestedLink)).toHaveLength(1);
    const nestedUsage = process.threadCpuUsage(nestedStart);
    expect((nestedUsage.user + nestedUsage.system) / 1_000).toBeLessThan(500);

    const manyParagraphs = `${Array.from({ length: 16_000 }, (_, i) => `p${i}`).join('\n\n')}\n\n[ok](https://example.com)`;
    const manyTree = parseTree(manyParagraphs);
    const manyStart = process.threadCpuUsage();
    expect(recoverBareSpaceLocalDestinations(manyTree, manyParagraphs)).toEqual([]);
    const manyUsage = process.threadCpuUsage(manyStart);
    expect((manyUsage.user + manyUsage.system) / 1_000).toBeLessThan(500);
  });

  it('recovers paths containing GFM autolinks, preserves CJK bold labels, and scales linearly with nested surrounding text', () => {
    const cloudPath =
      '/Users/me/Library/CloudStorage/GoogleDrive-test@example.com/My Drive/www.example.com/report.md';
    const cloudMarkdown = `Email user@example.com and read [doc](${cloudPath})`;
    const cloudTree = parseTree(cloudMarkdown);
    expect(recoverBareSpaceLocalDestinations(cloudTree, cloudMarkdown).map((item) => item.url)).toEqual([
      cloudPath,
    ]);
    const cloudLinks: Link[] = [];
    visit(cloudTree, 'link', (node) => {
      cloudLinks.push(node);
    });
    expect(cloudLinks.map((link) => link.url)).toEqual(['mailto:user@example.com', cloudPath]);

    const cjkLabel = '[这是**重点：**内容](/tmp/My Docs/report.md)';
    const cjkTree = parseTree(cjkLabel);
    recoverBareSpaceLocalDestinations(cjkTree, cjkLabel);
    const cjkLinks: Link[] = [];
    visit(cjkTree, 'link', (node) => {
      cjkLinks.push(node);
    });
    expect(cjkLinks).toHaveLength(1);
    expect(cjkLinks[0]?.children).toEqual([
      { type: 'text', value: '这是' },
      { type: 'strong', children: [{ type: 'text', value: '重点：' }] },
      { type: 'text', value: '内容' },
    ]);

    const nestedWithText = `${'**a '.repeat(800)}[doc](/tmp/My Docs/a.md)${' z**'.repeat(800)}`;
    const nestedTree = parseTree(nestedWithText);
    const started = process.threadCpuUsage();
    expect(recoverBareSpaceLocalDestinations(nestedTree, nestedWithText)).toHaveLength(1);
    const usage = process.threadCpuUsage(started);
    expect((usage.user + usage.system) / 1_000).toBeLessThan(250);
  });
});
