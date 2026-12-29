import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';

import { resolveLocalPath } from '@/lib/localPathResolver';
import { classifyMarkdownLinkTarget } from '@/lib/markdownTarget';
import { markdownImageOccurrence } from '../components/chat/markdownImageTargets';
import remarkBareSpaceLocalDestinations from '../components/chat/remarkBareSpaceLocalDestinations';
import remarkLocalPathLinks from '../components/chat/remarkLocalPathLinks';
import remarkPreserveRawLocalDestinations, {
  RAW_LOCAL_LINK_HREF_PROP,
} from '../components/chat/remarkPreserveRawLocalDestinations';

interface CapturedLink {
  raw?: string;
  href?: string;
  text?: string;
  title?: string;
}

function renderLinks(markdown: string): { links: CapturedLink[]; markup: string } {
  const links: CapturedLink[] = [];
  const markup = renderToStaticMarkup(
    createElement(ReactMarkdown, {
      components: {
        a: ({ href, title, children, node }) => {
          const raw = node?.properties?.[RAW_LOCAL_LINK_HREF_PROP];
          links.push({
            raw: typeof raw === 'string' ? raw : undefined,
            href,
            title,
          });
          return createElement('a', { href, title }, children);
        },
      },
      remarkPlugins: [
        [remarkGfm, { singleTilde: false }],
        remarkBareSpaceLocalDestinations,
        remarkLocalPathLinks,
        remarkPreserveRawLocalDestinations,
      ],
      urlTransform: defaultUrlTransform,
      children: markdown,
    }),
  );
  return { links, markup };
}

function renderLink(markdown: string): CapturedLink {
  return renderLinks(markdown).links[0] ?? {};
}

describe('Markdown local link path encoding', () => {
  it('preserves a Windows backslash absolute link that urlTransform strips to ""', () => {
    const path = 'C:\\Users\\test\\AppData\\Roaming\\Cindy\\dialogues\\random_coordinates.png';
    const { raw, href } = renderLink(`[查看图片 random_coordinates.png](${path})`);

    expect(href).toBe('');
    expect(raw).toBe(path);

    const target = classifyMarkdownLinkTarget(raw);
    expect(target.kind).toBe('local-candidate');
    expect(target.kind === 'local-candidate' && target.localKind).toBe('image');
  });

  it('preserves a Windows absolute link with spaces via <> wrapping', () => {
    const path = 'C:\\Users\\test\\My Pictures\\random coordinates.png';
    const { raw } = renderLink(`[查看图片](<${path}>)`);
    expect(raw).toBe(path);
  });

  it('preserves a POSIX absolute link with a real space next to a literal %20', () => {
    const path = '/tmp/report %20final.csv';
    const { raw } = renderLink(`[下载数据](<${path}>)`);
    expect(raw).toBe(path);
  });

  it('preserves a workingDir-relative link destination', () => {
    const { raw } = renderLink('[脚本](./scripts/generate_random_coordinates.py)');
    expect(raw).toBe('./scripts/generate_random_coordinates.py');
  });

  it('stashes bare prose Windows paths cut out by remarkLocalPathLinks', () => {
    const { raw } = renderLink('改的是 C:\\proj\\src\\app.ts 这个文件');
    expect(raw).toBe('C:\\proj\\src\\app.ts');
  });

  it('does not stash scheme-bearing destinations', () => {
    for (const md of [
      '[外链](https://example.com/a.png)',
      '[邮件](mailto:a@b.com)',
      '[深链](cindy://session/00000000-0000-0000-0000-000000000000)',
    ]) {
      expect(renderLink(md).raw).toBeUndefined();
    }
  });

  it('still stashes file:// destinations, matching the image channel', () => {
    const url = 'file:///C:/Users/test/My%20Pictures/image.png';
    expect(renderLink(`[图](${url})`).raw).toBe(url);
  });

  it('recovers bare-space macOS Application Support file:// links without angle brackets', () => {
    const nativePath =
      '/Users/tester/Library/Application Support/Cindy/owners/owner-1/workspace/research/open-source-audit/legal-research.md';
    const url = `file://${nativePath}`;
    const { links, markup } = renderLinks(`详见 [legal-research.md](${url})。`);

    expect(links).toHaveLength(1);
    expect(links[0]?.raw).toBe(url);
    expect(markup).toContain('>legal-research.md</a>');

    const target = classifyMarkdownLinkTarget(links[0]?.raw);
    expect(target.kind).toBe('local-candidate');
    if (target.kind === 'local-candidate') {
      expect(target.localKind).toBe('text');
      expect(resolveLocalPath(target.href, '/repo')).toBe(nativePath);
    }
  });

  it.each([
    [
      '[legal-research.md](file:///Users/tester/Library/Application Support/Cindy/legal-research.md#L10-L20)',
      'file:///Users/tester/Library/Application Support/Cindy/legal-research.md#L10-L20',
      '/Users/tester/Library/Application Support/Cindy/legal-research.md',
      10,
      undefined,
    ],
    [
      '[notes.md](file:///C:/Program Files/Cindy/notes (v2).md#L15C3-L25C8)',
      'file:///C:/Program Files/Cindy/notes (v2).md#L15C3-L25C8',
      'C:/Program Files/Cindy/notes (v2).md',
      15,
      3,
    ],
    [
      '[app.ts](C:\\Program Files\\Cindy\\src\\app (1).ts:42:5)',
      'C:\\Program Files\\Cindy\\src\\app (1).ts:42:5',
      'C:\\Program Files\\Cindy\\src\\app (1).ts',
      42,
      5,
    ],
    [
      '[guide](/Users/tester/Library/Application Support/Cindy/guide (draft (2)).md:10)',
      '/Users/tester/Library/Application Support/Cindy/guide (draft (2)).md:10',
      '/Users/tester/Library/Application Support/Cindy/guide (draft (2)).md',
      10,
      undefined,
    ],
    [
      '[Makefile](file:///Users/tester/Library/Application Support/Cindy/Makefile)',
      'file:///Users/tester/Library/Application Support/Cindy/Makefile',
      '/Users/tester/Library/Application Support/Cindy/Makefile',
      undefined,
      undefined,
    ],
    [
      '[out](/Users/tester/Library/Application Support/Cindy/output/)',
      '/Users/tester/Library/Application Support/Cindy/output/',
      '/Users/tester/Library/Application Support/Cindy/output',
      undefined,
      undefined,
    ],
  ])(
    'recovers bare-space local link with line suffixes and parentheses: %s',
    (markdown, expectedRaw, expectedPath, expectedLine, expectedColumn) => {
      const { raw } = renderLink(markdown);
      expect(raw).toBe(expectedRaw);

      const target = classifyMarkdownLinkTarget(raw);
      expect(target.kind).toBe('local-candidate');
      if (target.kind === 'local-candidate') {
        expect(resolveLocalPath(target.href, '/repo')).toBe(expectedPath);
        expect(target.line).toBe(expectedLine);
        expect(target.column).toBe(expectedColumn);
      }
    },
  );

  it('recovers links whose paths contain underscores and whose labels contain code or formatting', () => {
    const url =
      'file:///Users/tester/Library/Application Support/Cindy/_root__cindy-acp/workspace/legal_research.md';
    const { links, markup } = renderLinks(
      `Check [\`legal_research.md\`](${url}) and [**summary**](${url} "Review")`,
    );

    expect(links).toHaveLength(2);
    expect(links[0]?.raw).toBe(url);
    expect(links[1]?.raw).toBe(url);
    expect(links[1]?.title).toBe('Review');
    expect(markup).toContain('<code>legal_research.md</code></a>');
    expect(markup).toContain('<strong>summary</strong></a>');
  });

  it('preserves surrounding prose parentheses and wrapper emphasis', () => {
    const url = 'file:///Users/tester/Library/Application Support/Cindy/report (1).md';
    const { links, markup } = renderLinks(`*(see [report](${url}) for details)*`);

    expect(links).toHaveLength(1);
    expect(links[0]?.raw).toBe(url);
    expect(markup).toContain('<em>(see <a');
    expect(markup).toContain('>report</a> for details)</em>');
  });

  it('handles quoted titles containing parentheses, escaped POSIX parens, GFM strikethrough labels, and formatted path labels without nested links', () => {
    const quoted = renderLinks(
      '[doc](file:///tmp/My Docs/a.md "chapter )1") and [esc](/tmp/My Docs/foo\\).md)',
    );
    expect(quoted.links).toHaveLength(2);
    expect(quoted.links[0]?.raw).toBe('file:///tmp/My Docs/a.md');
    expect(quoted.links[0]?.title).toBe('chapter )1');
    expect(quoted.links[1]?.raw).toBe('/tmp/My Docs/foo).md');

    const gfmAndFormatted = renderLinks(
      '[~~old~~](/tmp/My Docs/a.md) and [**src/app.ts**](file:///tmp/Application Support/src/app.ts)',
    );
    expect(gfmAndFormatted.links).toHaveLength(2);
    expect(gfmAndFormatted.links[0]?.raw).toBe('/tmp/My Docs/a.md');
    expect(gfmAndFormatted.links[1]?.raw).toBe('file:///tmp/Application Support/src/app.ts');
    expect(gfmAndFormatted.markup).toContain('<del>old</del></a>');
    expect(gfmAndFormatted.markup).toContain('<strong>src/app.ts</strong></a>');
  });

  it('preserves multiline blockquote text without leaking container markers', () => {
    const markdown = [
      '> Before',
      '> [doc](file:///tmp/My Docs/file.md)',
      '> After',
    ].join('\n');
    const { links, markup } = renderLinks(markdown);

    expect(links).toHaveLength(1);
    expect(links[0]?.raw).toBe('file:///tmp/My Docs/file.md');
    expect(markup).not.toContain('&gt;');
    expect(markup).toContain('Before\n<a');
    expect(markup).toContain('>doc</a>\nAfter');
  });

  it.each([
    '`[legal-research.md](file:///Users/tester/Library/Application Support/legal-research.md)`',
    '```\n[legal-research.md](file:///Users/tester/Library/Application Support/legal-research.md)\n```',
    '\\[legal-research.md](file:///Users/tester/Library/Application Support/legal-research.md)',
    '![report](/Users/tester/Library/Application Support/report.pdf)',
    '[cmd](/help me please)',
    '[ratio](/a /b)',
    '[note](ordinary words in parens)',
    '[unc](file://nas/share/My Docs/report.md)',
    '[quad](file:////nas/share/My Docs/report.md)',
    '[encoded](file:///%2Fnas/share/My Docs/report.md)',
    '[relative](docs/my notes.md)',
  ])('does not turn non-local or protected syntax into a link: %s', (markdown) => {
    expect(renderLinks(markdown).links).toEqual([]);
  });

  it('does not recover bare-space remote HTTP URLs as markdown links', () => {
    const { links, markup } = renderLinks('[remote](https://example.com/my file.md)');
    expect(links.every((link) => link.raw === undefined)).toBe(true);
    expect(markup).not.toContain('>remote</a>');
  });

  it('tracks distinct gallery occurrences for duplicate bare-space file:// images', () => {
    const imgUrl = 'file:///Users/tester/Library/Application Support/Cindy/shot (1).png';
    const markdown = `![one](${imgUrl})\n\n![two](${imgUrl})`;
    const firstOffset = markdown.indexOf(`![one](${imgUrl})`);
    const secondOffset = markdown.indexOf(`![two](${imgUrl})`);

    expect(markdownImageOccurrence(markdown, imgUrl, firstOffset)).toBe(0);
    expect(markdownImageOccurrence(markdown, imgUrl, secondOffset)).toBe(1);
  });
});
