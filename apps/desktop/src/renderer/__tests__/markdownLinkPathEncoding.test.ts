import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import { describe, expect, it } from 'vitest';
import type { PluggableList } from 'unified';

import { classifyMarkdownLinkTarget } from '@/lib/markdownTarget';
import { REMARK_PLUGINS, REMARK_PLUGINS_PRIVILEGED } from '../components/chat/MarkdownRenderer';
import { RAW_LOCAL_LINK_HREF_PROP } from '../components/chat/remarkPreserveRawLocalDestinations';

interface CapturedLink {
  raw?: string;
  href?: string;
}

function renderLinkWithPlugins(markdown: string, plugins: PluggableList): CapturedLink {
  const captured: CapturedLink = {};
  renderToStaticMarkup(
    createElement(ReactMarkdown, {
      components: {
        a: ({ href, node }) => {
          const raw = node?.properties?.[RAW_LOCAL_LINK_HREF_PROP];
          captured.raw = typeof raw === 'string' ? raw : undefined;
          captured.href = href;
          return null;
        },
      },
      remarkPlugins: plugins,
      urlTransform: defaultUrlTransform,
      children: markdown,
    }),
  );
  return captured;
}

describe.each([
  ['unprivileged', REMARK_PLUGINS],
  ['privileged', REMARK_PLUGINS_PRIVILEGED],
])('Markdown local link path encoding (%s)', (_name, plugins) => {
  const renderLink = (markdown: string) => renderLinkWithPlugins(markdown, plugins);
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
});
