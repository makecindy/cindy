// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import ReactMarkdown from 'react-markdown';
import type { Element, Root } from 'hast';
import type { Plugin, PluggableList } from 'unified';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-markdown', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-markdown')>();
  return { ...original, default: vi.fn(original.default) };
});
vi.mock('../ImageLightbox', () => ({
  ImageLightbox: ({ galleryOccurrence }: { galleryOccurrence?: { index: number } }) => (
    <div data-testid="image-lightbox" data-gallery-index={galleryOccurrence?.index ?? ''} />
  ),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { MarkdownRenderer, normalizeMarkdownRendererContent } from '../MarkdownRenderer';

import { StreamingMarkdownChunk } from '../StreamingMarkdownChunk';
import { createWordFadeState } from '../rehypeStreamWordFade';
import {
  getStreamingMarkdownThrottleInterval,
  splitStreamingMarkdownChunks,
  STREAMING_MARKDOWN_THROTTLE_BASE_MS,
  STREAMING_MARKDOWN_THROTTLE_MAX_MS,
} from '../streamingMarkdownChunks';

afterEach(cleanup);

it.each(['same message', 'new session'])('finishes Markdown like cold history with reciprocal footnotes: %s', transition => {
  const history = 'Note[^n].\n\n> [^n]: footnote\n\n~~~js\nconst a=1;\n~~~';
  const reply = (content: string, isStreaming: boolean, currentSessionId: string) =>
    <MarkdownRenderer key="reply" workingDir="" {...{ content, isStreaming, currentSessionId }} />;
  const view = render(reply(history, false, 'one'));
  const check = () => {
    const section = view.container.querySelector('section[data-footnotes]')!;
    const pre = view.container.querySelector('pre')!;
    expect(pre.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const reference = view.container.querySelector<HTMLAnchorElement>('sup a')!;
    const back = section.querySelector<HTMLAnchorElement>('a')!;
    expect(reference.hash).toBe('#' + back.closest('li')!.id);
    expect(back.hash).toBe('#' + reference.id);
  };
  check();
  const long = history.replace('a=1', 'a=' + '1'.repeat(9000));
  view.rerender(reply(long, true, 'one'));
  view.rerender(reply(long, false, transition === 'same message' ? 'one' : 'two'));
  check();
  const cold = render(reply(long, false, 'one'));
  expect(view.container.querySelector('pre')!.outerHTML).toBe(cold.container.querySelector('pre')!.outerHTML);
  expect(view.container.querySelector('section[data-footnotes]')!.outerHTML).toBe(cold.container.querySelector('section[data-footnotes]')!.outerHTML);
});

it.each(['', '![earlier](https://example.com/image.png)\n\n'])('keeps repeated image positions after a fence with prefix %j', async prefix => {
  const image = '![same](https://example.com/image.png)';
  const content = prefix + ['~~~js', 'const value = 1;', '~~~', image, image].join('\n');
  const view = render(
    <MarkdownRenderer workingDir="" content={content} isStreaming currentSessionId="session" galleryMessageKey="reply" />,
  );
  const previews = await view.findAllByRole('button', { name: 'same' });
  expect(previews).toHaveLength(2);
  fireEvent.click(previews[1]);
  expect(view.getByTestId('image-lightbox').dataset.galleryIndex).toBe(prefix ? '2' : '1');
});

it.each([
  ['across the deferral threshold', '~~~js', 'const first = 1; //' + 'x'.repeat(8160), '.hljs-keyword'],
  ['after prose with no blank line', 'prose\n~~~js', 'const first = 1; //' + 'x'.repeat(8160), '.hljs-keyword'],
  ['with a title and no preceding prose', '~~~js title=example', 'const first = 1; //' + 'x'.repeat(8160), '.hljs-keyword'],
  ['in a non-standalone deferred fence', 'prose\n~~~js title=example', 'const first = ' + '1'.repeat(9000), ''],
])('preserves the original range %s through append and seal', async (_label, opening, initial, token) => {
  const reply = (body: string) => <MarkdownRenderer workingDir="" content={opening + '\n' + body} isStreaming />;
  const view = render(reply(initial));
  const code = view.container.querySelector('pre code')!;
  const selected = (token ? code.querySelector(token)! : code).firstChild!;
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.setStart(selected, 0);
  range.setEnd(selected, 5);
  selection.addRange(range);
  const appended = initial + '\nconst appended = 2;';
  try {
    for (const sealed of [false, true]) {
      const body = sealed ? appended + '\nconst final = 3;' : appended;
      view.rerender(reply(body + (sealed ? '\n~~~\n\nafter' : '')));
      if (sealed) await waitFor(() => expect(view.container.lastElementChild?.lastElementChild?.textContent).toBe('after'));
      await waitFor(() => expect(code.textContent?.trimEnd()).toBe(body));
      expect(range.startContainer).toBe(selected);
      expect(range.collapsed).toBe(false);
      expect(selection.getRangeAt(0)).toBe(range);
      expect(selection.toString()).toBe('const');
    }
  } finally {
    act(() => {
      selection.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
  }
  expect(view.container.querySelectorAll('pre code .hljs-keyword')).toHaveLength(3);
});

describe.each([64, 9000])('selected %i-byte fence body', length => {
  it.each([
    ['\nafter', 'p', 'after'],
    ['\n\n- next', 'ul > li', 'next'],
  ])('keeps its range when sealed with %j', async (suffix, selector, expected) => {
    const open = '~~~js\n' + 'const first = 1;\nconst last = 2;'.padEnd(length, ' ');
    const finished = open + '\n~~~' + suffix;
    const reply = (content: string, isStreaming: boolean) => <MarkdownRenderer workingDir="" {...{ content, isStreaming }} />;
    const view = render(reply(open, true));
    const pre = view.container.querySelector('pre')!;
    const code = pre.querySelector('code')!;
    const selected = (code.querySelector('.hljs-keyword') ?? code).firstChild!;
    const range = document.createRange();
    const selection = window.getSelection()!;
    range.setStart(selected, 0);
    range.setEnd(selected, 5);
    selection.addRange(range);
    try {
      view.rerender(reply(finished, true));
      await waitFor(() => expect(view.container.querySelector(selector)?.textContent).toBe(expected));
      expect(view.container.querySelector('pre')).toBe(pre);
      expect(pre.querySelector('code')).toBe(code);
      expect(selection.getRangeAt(0)).toBe(range);
      expect(range.startContainer).toBe(selected);
      expect(range.collapsed).toBe(false);
      expect(selection.toString()).toBe('const');
    } finally {
      act(() => {
        selection.removeAllRanges();
        document.dispatchEvent(new Event('selectionchange'));
      });
    }
    const baseline = render(reply(finished, false));
    expect(view.container.querySelector('pre code')!.innerHTML).toBe(baseline.container.querySelector('pre code')!.innerHTML);
    view.rerender(reply(finished, false));
    expect(view.container.innerHTML).toBe(baseline.container.innerHTML);
  });
});

it('holds the selected prefix on stop and highlights the whole unclosed fence on release', async () => {
  const body = 'const first = "' + 'x'.repeat(9000) + '";';
  const open = '~~~js\n' + body;
  const finalLine = 'const FINAL_LINE = true;';
  const finished = open + '\n' + finalLine;
  const reply = (content: string, isStreaming: boolean) => <MarkdownRenderer workingDir="" {...{ content, isStreaming }} />;
  const view = render(reply(open, true));
  const code = view.container.querySelector('pre code')!;
  const selected = code.firstChild!;
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.setStart(selected, 0);
  range.setEnd(selected, 5);
  selection.addRange(range);
  try {
    view.rerender(reply(finished, false));
    await waitFor(() => expect(code.textContent?.trimEnd()).toBe(body + '\n' + finalLine));
    expect(view.container.querySelector('pre code')).toBe(code);
    expect(selection.getRangeAt(0)).toBe(range);
    expect(range.startContainer).toBe(selected);
    expect(range.endContainer).toBe(selected);
    expect(selection.toString()).toBe('const');
    expect(code.querySelector('.hljs-keyword')).toBeNull();
  } finally {
    act(() => {
      selection.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
  }
  await waitFor(() => expect(view.container.querySelectorAll('pre code .hljs-keyword')).toHaveLength(2));
  const cold = render(reply(finished, false));
  expect(view.container.querySelector('pre code')!.innerHTML).toBe(cold.container.querySelector('pre code')!.innerHTML);
});

it('shows the final line from the sealing update without disturbing the selected prefix', async () => {
  const body = 'const first = 1;\n' + ' '.repeat(9000) + 'work();';
  const reply = (suffix: string) => <MarkdownRenderer workingDir="" content={'~~~js\n' + body + suffix} isStreaming />;
  const view = render(reply(''));
  const code = view.container.querySelector('pre code')!;
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.setStart(code.firstChild!, 0);
  range.setEnd(code.firstChild!, 5);
  selection.addRange(range);
  try {
    view.rerender(reply('\nconst FINAL_LINE = true;\n~~~'));
    await waitFor(() => expect(code.textContent).toBe(body + '\nconst FINAL_LINE = true;\n'));
    expect(selection.toString()).toBe('const');
    expect(selection.getRangeAt(0)).toBe(range);
    expect(code.querySelector('span')).toBeNull();
  } finally {
    selection.removeAllRanges();
  }
});

it.each(['collapse', 'move'])('keeps an intersecting selection through seal and append until %s', async action => {
  const open = '~~~js\nconst value = "' + 'x'.repeat(9000) + '";';
  const reply = (content: string) => <MarkdownRenderer workingDir="" content={content} isStreaming />;
  const view = render(reply(open));
  const code = view.container.querySelector('pre code')!;
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.setStart(code.firstChild!, 0);
  range.setEnd(code.firstChild!, 5);
  selection.addRange(range);
  view.rerender(reply(open + '\n~~~'));
  view.rerender(reply(open + '\n~~~\n\nafter'));
  await waitFor(() => expect(view.container.querySelector('p')?.textContent).toBe('after'));
  expect(view.container.querySelector('pre code')).toBe(code);
  expect(selection.toString()).toBe('const');
  expect(code.querySelector('span')).toBeNull();
  act(() => {
    selection.removeAllRanges();
    if (action === 'move') selection.selectAllChildren(view.container.querySelector('p')!);
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect(view.container.querySelector('.hljs-keyword')?.textContent).toBe('const');
  selection.removeAllRanges();
});

it.each(['closure', 'stop without a closer'])('keeps code layout and restores tokens on %s', async (finish) => {
  const prefix = '~~~ts\nconst short = 1;\n~~~\n\n';
  const raw = 'const value = "' + 'x'.repeat(9000) + '";';
  const open = prefix + '~~~~ts\n' + raw + '\n~~~';
  const { container, rerender } = render(<MarkdownRenderer content={open} isStreaming workingDir="" />);
  const blocks = () => container.querySelectorAll('pre code');
  expect(blocks()[0].querySelector('.hljs-keyword')).not.toBeNull();
  const code = blocks()[1];
  const pre = code.closest('pre')!;
  const layout = { pre: pre.className, code: code.className, text: code.textContent };
  expect([...pre.classList]).toEqual(expect.arrayContaining([
    'font-mono', 'text-[length:var(--app-code-font-size)]', 'leading-normal',
    'p-4', 'pt-10', 'whitespace-pre-wrap', 'break-all',
  ]));
  expect(code.classList.contains('hljs')).toBe(true);
  expect(code.querySelector('span')).toBeNull();
  expect(code.textContent?.trimEnd()).toBe(raw + '\n~~~');
  const content = finish === 'closure' ? open + '\n~~~~~  ' : open;
  rerender(<MarkdownRenderer content={content} isStreaming={finish === 'closure'} workingDir="" />);
  if (finish === 'closure') {
    await waitFor(() => expect(blocks()[1].querySelector('.hljs-keyword')).not.toBeNull());
    const token = blocks()[1].querySelector('.hljs-keyword');
    vi.mocked(ReactMarkdown).mockClear();
    rerender(<MarkdownRenderer content={content} workingDir="" />);
    expect(blocks()[1].querySelector('.hljs-keyword')).toBe(token);
    expect(vi.mocked(ReactMarkdown).mock.calls.some(([props]) => props.children?.includes(raw))).toBe(false);
  }
  expect(blocks()[1].querySelector('.hljs-keyword')).not.toBeNull();
  expect({ pre: blocks()[1].closest('pre')?.className, code: blocks()[1].className, text: blocks()[1].textContent }).toEqual(layout);
  const finished = render(<MarkdownRenderer content={content} workingDir="" />);
  expect(blocks()[1].closest('pre')?.outerHTML).toBe(finished.container.querySelectorAll('pre')[1].outerHTML);
});

it('keeps a 4 KiB open fence highlighted even after long prose', () => {
  const body = 'const value = 1;'.padEnd(4096, ' ');
  const content = 'intro '.repeat(1600) + '\n\n~~~js\n' + body;
  const view = render(<MarkdownRenderer content={content} workingDir="" isStreaming />);
  expect(view.container.querySelector('pre code .hljs-keyword')?.textContent).toBe('const');
});

it('highlights the entire unfinished fence on stop before a pending reveal frame', () => {
  const open = '~~~js\nconst first = "' + 'x'.repeat(9000) + '";';
  const content = open + '\nconst last = true;';
  const reply = (source: string, isStreaming: boolean) => <MarkdownRenderer workingDir="" content={source} isStreaming={isStreaming} />;
  const view = render(reply(open, true));
  view.rerender(reply(content, true));
  expect(view.container.querySelector('pre code')?.textContent).not.toContain('last');
  view.rerender(reply(content, false));
  expect(view.container.querySelector('pre code')?.textContent).toBe(content.slice(6) + '\n');
  expect(view.container.querySelectorAll('pre code .hljs-keyword')).toHaveLength(2);
});

it.each([false, true])('renders pasted mixed list markers in a quote (streaming: %s)', (isStreaming) => {
  const content = [
    '整理后的消息：',
    '',
    '> 1. 调用说明：',
    '>    ◦ **国内**',
    '>      ▪ 细节',
    '>    ◦ 海外',
    '> 2. 后续工作',
  ].join('\n');
  const { container } = render(<MarkdownRenderer content={content} isStreaming={isStreaming} workingDir="" />);
  const ordered = container.querySelector('blockquote > ol');
  expect(ordered?.children).toHaveLength(2);
  const nested = ordered?.querySelector('li > ul');
  expect(nested?.children).toHaveLength(2);
  expect(nested?.querySelector('li > strong')?.textContent).toBe('国内');
  expect(nested?.querySelector(':scope > li > ul > li')?.textContent?.trim()).toBe('细节');
  expect(nested?.lastElementChild?.textContent?.trim()).toBe('海外');
});

it('does not split a loose pasted list while streaming or change literal bullets', () => {
  const content = [
    '• 第一项',
    '',
    '• 第二项',
    '',
    '正文里的 ◦ 是字面字符。[多行链接',
    '◦ 链接标记](https://example.com)',
    '',
    '> ```text',
    '> ◦ 引用里的代码',
    '> ```',
    '',
    '    • 缩进代码',
  ].join('\n');
  const { container } = render(<MarkdownRenderer content={content} isStreaming workingDir="" />);
  const lists = container.querySelectorAll('ul');
  expect(lists).toHaveLength(1);
  expect(lists[0].children).toHaveLength(2);
  expect(container.textContent).toContain('正文里的 ◦ 是字面字符。');
  expect(container.querySelector('a')?.textContent).toContain('◦ 链接标记');
  expect(container.querySelector('blockquote pre')?.textContent).toContain('◦ 引用里的代码');
  expect(container.querySelectorAll('pre')[1]?.textContent).toContain('• 缩进代码');
});

it.each([
  { content: '• 父项\n\n    ◦ 子项', selector: '.msg-markdown > ul', line: 3 },
  { content: '• 父项\n\n\u2003◦ 子项', selector: '.msg-markdown > ul', line: 3 },
  { content: '> 1. 父项\n>\n> \u2003◦ 子项\n> \u2003\u2003▪ 孙项', selector: 'blockquote > ol', line: 3, grandchild: true },
])('renders a loose child from pasted indentation: $content', ({ content, selector, line, grandchild }) => {
  const { container } = render(<MarkdownRenderer content={content} emitSourceLines workingDir="" />);
  const child = container.querySelector(`${selector} > li > ul > li`);
  expect(child?.textContent?.trim().split('\n')[0]).toBe('子项');
  expect(child?.getAttribute('data-source-line')).toBe(String(line));
  if (grandchild) expect(child?.querySelector('ul > li')?.textContent?.trim()).toBe('孙项');
});

it('keeps a pasted em-space child with its parent during streaming', () => {
  const { container } = render(<MarkdownRenderer isStreaming
    content={'• 父项\n\n\u2003◦ 子项'} workingDir="" />);
  expect(container.querySelector('.msg-markdown > ul > li > ul > li')?.textContent?.trim()).toBe('子项');
});

it('does not invent a parent for a partial Mobile selection', () => {
  const { container } = render(<MarkdownRenderer
    content={'父项\n\n\u2003◦ 只选了子项文本'} workingDir="" />);
  expect(container.querySelector('ul, pre')).toBeNull();
  expect(container.textContent).toContain('\u2003◦ 只选了子项文本');
});

describe('splitStreamingMarkdownChunks', () => {
  it('自适应节流只提高复杂长文的间隔并保持有界', () => {
    const short = getStreamingMarkdownThrottleInterval('short prose');
    const longSingleHeading = getStreamingMarkdownThrottleInterval(
      `# Heading\n\n${'paragraph '.repeat(2_000)}`,
    );
    const longMultiHeading = getStreamingMarkdownThrottleInterval(
      Array.from(
        { length: 12 },
        (_, index) => `## Section ${index}\n\n${'paragraph '.repeat(2_000)}`,
      ).join('\n\n'),
    );

    expect(short).toBe(STREAMING_MARKDOWN_THROTTLE_BASE_MS);
    expect(longSingleHeading).toBeGreaterThan(short);
    expect(longMultiHeading).toBeGreaterThanOrEqual(longSingleHeading);
    expect(longMultiHeading).toBeLessThanOrEqual(STREAMING_MARKDOWN_THROTTLE_MAX_MS);
    expect(getStreamingMarkdownThrottleInterval('x'.repeat(320_001))).toBe(
      STREAMING_MARKDOWN_THROTTLE_MAX_MS,
    );
  });

  it('只在已经出现下一段的顶层空行后确认稳定前缀', () => {
    expect(splitStreamingMarkdownChunks('alpha\n\n')).toEqual([
      { start: 0, content: 'alpha\n\n' },
    ]);
    expect(splitStreamingMarkdownChunks('alpha\n\nbeta')).toEqual([
      { start: 0, content: 'alpha\n\n' },
      { start: 7, content: 'beta' },
    ]);
  });

  it('代码围栏和 directive 内的空行不产生边界', () => {
    const markdown = [
      'intro',
      '',
      '````ts',
      'const fence = "```";',
      '',
      'more',
      '````',
      '',
      'after',
      '',
      ':::note',
      'inside',
      '',
      'still inside',
      ':::',
      '',
      'tail',
    ].join('\n');
    const chunks = splitStreamingMarkdownChunks(markdown);

    expect(chunks.map((chunk) => chunk.content)).toEqual([
      'intro\n\n',
      '````ts\nconst fence = "```";\n\nmore\n````\n\n',
      'after\n\n',
      ':::note\ninside\n\nstill inside\n:::\n\n',
      'tail',
    ]);
  });

  it('数学块内部空行不产生边界', () => {
    const markdown = 'before\n\n$$\na + b\n\nc + d\n$$\n\nafter';
    expect(splitStreamingMarkdownChunks(markdown).map((chunk) => chunk.content)).toEqual([
      'before\n\n',
      '$$\na + b\n\nc + d\n$$\n\n',
      'after',
    ]);
  });

  it('列表、引用和缩进续行保持在同一分片', () => {
    const markdown = 'before\n\n- one\n\n- two\n\n> quote\n> next\n\nafter';
    const chunks = splitStreamingMarkdownChunks(markdown);

    expect(chunks).toEqual([
      { start: 0, content: 'before\n\n- one\n\n- two\n\n> quote\n> next\n\n' },
      { start: 38, content: 'after' },
    ]);
  });

  it('括号式有序列表续项保持在同一分片', () => {
    const markdown = 'before\n\n1) one\n\n2) two\n\nafter';

    expect(splitStreamingMarkdownChunks(markdown)).toEqual([
      { start: 0, content: 'before\n\n1) one\n\n2) two\n\n' },
      { start: 24, content: 'after' },
    ]);
  });

  it('单行或多行引用式链接定义出现时保留整篇上下文', () => {
    for (const markdown of [
      'See [guide].\n\nMore text.\n\n[guide]: https://example.com',
      'See [guide].\n\nMore text.\n\n[guide]:\n  https://example.com',
      'See [foo\\]bar].\n\nMore text.\n\n[foo\\]bar]: https://example.com',
    ]) {
      expect(splitStreamingMarkdownChunks(markdown)).toEqual([
        { start: 0, content: markdown },
      ]);
    }
  });

  it('保留有缩进歧义的围栏之后跨段引用的整篇上下文', () => {
    for (const fencedBlock of [
      '- ```\n  code\n  ```',
      '1. ~~~\n   code\n   ~~~',
      '  ```text\n  code\n```',
    ]) {
      const markdown = ['[link][ref]', '# Heading', fencedBlock, '[ref]: https://example.com'].join('\n\n');

      expect(splitStreamingMarkdownChunks(markdown)).toEqual([{ start: 0, content: markdown }]);
    }
  });

  it('块级 HTML 出现时保留整篇解析上下文；多个标题照常分片', () => {
    expect(splitStreamingMarkdownChunks('# Same\n\nbody\n\n# same').length).toBeGreaterThan(1);

    for (const htmlBlock of [
      '<details>\nsummary\n\nbody\n</details>\n\nafter',
      '<!-- hidden\n\ncontent -->\n\nafter',
      '<?instruction\n\nvalue?>\n\nafter',
      '<![CDATA[hidden\n\ncontent]]>\n\nafter',
      '<!DOCTYPE html>\n\nafter',
      '<script>\nconst x = 1;\n\nconst y = 2;\n</script>\n\nafter',
      '<table>\n<tr><td>a</td></tr>\n</table>\n\nafter',
    ]) {
      expect(splitStreamingMarkdownChunks(htmlBlock)).toEqual([
        { start: 0, content: htmlBlock },
      ]);
    }
  });

  it('常见内联 HTML 标签与泛型写法不触发整篇退化，仍按顶层空行分片', () => {
    for (const inlineHtml of [
      '# Section 1\n\n<br/>\n\n# Section 2',
      '# Section 1\n\n<span>inline text</span>\n\n# Section 2',
      '# Section 1\n\n<kbd>Ctrl</kbd> + <kbd>K</kbd>\n\n# Section 2',
      '# Section 1\n\n<strong>Note:</strong> details\n\n# Section 2',
      '# Section 1\n\n<sub>2</sub> + <sup>3</sup>\n\n# Section 2',
      '# Section 1\n\n<a href="https://example.com">link</a>\n\n# Section 2',
      '# Section 1\n\n<img src="https://example.com/a.png" alt="a" />\n\n# Section 2',
      '# Section 1\n\n<T> represents a generic parameter\n\n# Section 2',
    ]) {
      const chunks = splitStreamingMarkdownChunks(inlineHtml);
      expect(chunks.length, inlineHtml).toBeGreaterThan(1);
      expect(chunks.map((chunk) => chunk.content).join('')).toBe(inlineHtml);
    }
  });

  it('跟踪 CommonMark 第 7 类独占行 HTML 块，避免把块内反引号误判为围栏拆散引用链接', () => {
    const type7Cases = [
      '[guide]\n\n<span>\n```\n\n[guide]: https://example.com',
      '[guide]\n\n</span>\n```\n\n[guide]: https://example.com',
      '[guide]\n\n<span class="note" data-x=\'1\'>\n~~~\n\n[guide]: https://example.com',
      '# Heading\n<span>\n```\n\n[guide]\n\n[guide]: https://example.com',
    ];
    for (const markdown of type7Cases) {
      expect(splitStreamingMarkdownChunks(markdown), markdown).toEqual([
        { start: 0, content: markdown },
      ]);
      const streamingView = render(<MarkdownRenderer content={markdown} isStreaming workingDir="" />);
      const staticView = render(<MarkdownRenderer content={markdown} isStreaming={false} workingDir="" />);
      expect(streamingView.container.querySelector('a')?.getAttribute('href'), markdown).toBe(
        'https://example.com',
      );
      expect(streamingView.container.querySelector('a')?.getAttribute('href'), markdown).toBe(
        staticView.container.querySelector('a')?.getAttribute('href'),
      );
      streamingView.unmount();
      staticView.unmount();
    }

    const type7WithoutDef = '# Section 1\n\n<span>\n```\n\n# Section 2';
    const splitAfterType7 = splitStreamingMarkdownChunks(type7WithoutDef);
    expect(splitAfterType7.length).toBeGreaterThan(1);
    expect(splitAfterType7.map((chunk) => chunk.content).join('')).toBe(type7WithoutDef);

    const cannotInterruptParagraph = 'Paragraph\n<span>\n```\n[guide]: https://example.com\n```\n\nAfter';
    const splitWithRealFence = splitStreamingMarkdownChunks(cannotInterruptParagraph);
    expect(splitWithRealFence.length).toBeGreaterThan(1);
    expect(splitWithRealFence.map((chunk) => chunk.content).join('')).toBe(cannotInterruptParagraph);
  });
});

function treeText(node: Root | Element): string {
  return node.children
    .map((child) => {
      if (child.type === 'text') return child.value;
      if (child.type === 'element') return treeText(child);
      return '';
    })
    .join('');
}

describe('StreamingMarkdownChunk', () => {
  it('增长尾部重解析时保留稳定前缀的解析结果与 DOM', () => {
    const parsed: string[] = [];
    const countParses: Plugin<[], Root> = () => (tree) => {
      parsed.push(treeText(tree));
    };
    const remarkPlugins: PluggableList = [];
    const rehypePlugins: PluggableList = [countParses];
    const components = {};

    function Harness({ markdown }: { markdown: string }) {
      return (
        <div>
          {splitStreamingMarkdownChunks(markdown).map((chunk) => (
            <StreamingMarkdownChunk
              key={chunk.start}
              sourceKey={String(chunk.start)}
              content={chunk.content}
              remarkPlugins={remarkPlugins}
              rehypePlugins={rehypePlugins}
              components={components}
              wordFadeState={null}
              emitSourceLines={false}
            />
          ))}
        </div>
      );
    }

    const view = render(<Harness markdown={'stable prefix\n\nlive'} />);
    const stableParagraph = view.container.querySelectorAll('p')[0];
    expect(parsed).toEqual(['stable prefix', 'live']);

    view.rerender(<Harness markdown={'stable prefix\n\nlive tail'} />);
    expect(parsed).toEqual(['stable prefix', 'live', 'live tail']);
    expect(view.container.querySelectorAll('p')[0]).toBe(stableParagraph);
  });

  it('多个分片共享一条淡入时间线', () => {
    const state = createWordFadeState();
    state.timeline.nowFn = () => 0;
    const remarkPlugins: PluggableList = [];
    const rehypePlugins: PluggableList = [];
    const markdown = 'one two\n\nthree four';
    const { container } = render(
      <div>
        {splitStreamingMarkdownChunks(markdown).map((chunk) => (
          <StreamingMarkdownChunk
            key={chunk.start}
            sourceKey={String(chunk.start)}
            content={chunk.content}
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            components={{}}
            wordFadeState={state}
            emitSourceLines={false}
          />
        ))}
      </div>,
    );

    expect(
      Array.from(container.querySelectorAll<HTMLElement>('[data-wf-key]'), (element) =>
        element.style.getPropertyValue('--wf-delay'),
      ),
    ).toEqual(['0ms', '16ms', '32ms', '48ms']);
  });

  it('全局上下文晚到并回退整篇解析时不重播已完成分片', () => {
    const state = createWordFadeState();
    state.timeline.nowFn = () => 0;
    const remarkPlugins: PluggableList = [];
    const rehypePlugins: PluggableList = [];

    function Harness({ markdown }: { markdown: string }) {
      const chunks = splitStreamingMarkdownChunks(markdown);
      return (
        <div>
          {chunks.map((chunk) => (
            <StreamingMarkdownChunk
              key={chunk.start}
              sourceKey={String(chunk.start)}
              content={chunk.content}
              remarkPlugins={remarkPlugins}
              rehypePlugins={rehypePlugins}
              components={{}}
              wordFadeState={state}
              emitSourceLines={false}
              wholeDocument={chunks.length === 1}
            />
          ))}
        </div>
      );
    }

    const initial = '# First\n\nstable prefix\n\nlive tail';
    const view = render(<Harness markdown={initial} />);
    const firstFrame = Array.from(
      view.container.querySelectorAll<HTMLSpanElement>('[data-wf-key]'),
    );
    const completedKeys = firstFrame.map((span) => span.dataset.wfKey!);
    expect(state.sourceStateByKey.size).toBeGreaterThan(1);
    for (const key of completedKeys) state.timeline.settled.add(key);

    view.rerender(<Harness markdown={`${initial}\n\n[guide]: https://example.com\n\nSecond`} />);

    const secondFrame = Array.from(
      view.container.querySelectorAll<HTMLSpanElement>('[data-wf-key]'),
    );
    expect(view.container.textContent).toContain('First');
    expect(view.container.textContent).toContain('stable prefix');
    expect(view.container.textContent).toContain('live tail');
    expect(secondFrame).toHaveLength(1);
    expect(secondFrame[0]?.classList.contains('stream-word')).toBe(true);
    expect(secondFrame[0]?.textContent).toBe('Second');
    expect(state.sourceStateByKey.size).toBe(1);
  });
});

describe('流式标题 id（MarkdownRenderer）', () => {
  const headingIds = (root: ParentNode) =>
    Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'), (heading) => heading.id);

  function renderedIds(markdown: string, isStreaming: boolean): string[] {
    const view = render(
      <MarkdownRenderer workingDir="/task" content={markdown} isStreaming={isStreaming} streamFadeKey="heading-ids" />,
    );
    const ids = headingIds(view.container);
    view.unmount();
    return ids;
  }

  const CASES = [
    ['# Same', 'body', '## **Bold** `code` heading', 'body', '# same', 'body', '# Same', 'body', '## Bold code heading', 'tail'].join('\n\n'),
    '> # Same\n\nbody\n\n# Same\n\nbody\n\n# Tail',
    '# A\n\n> ## A\n\n# A',
    '- # Item\n\nbody\n\n# Item\n\ntail',
    '# Same\n\n$$\n# Same\n$$\n\nbody\n\n# Same\n\ntail',
    '# [Guide](https://example.com)\n\nbody\n\n# Guide\n\ntail',
    '# snake_case\n\nbody\n\n# snake_case\n\ntail',
    'Title\n=====\n\nbody\n\n# Title\n\ntail',
    '# Energy $E=mc^2$\n\nbody\n\n# Energy $E=mc^2$\n\ntail',
    '# Setup\n\n```bash\n# Setup\n```\n\n# Setup\n\ntail',
  ];

  it('多标题长文分片解析，各种标题写法下 id 都与终版整篇解析一致', () => {
    expect(renderedIds(CASES[0], false)).toEqual(['same', 'bold-code-heading', 'same-1', 'same-2', 'bold-code-heading-1']);
    for (const markdown of CASES) {
      expect(splitStreamingMarkdownChunks(normalizeMarkdownRendererContent(markdown)).length, markdown).toBeGreaterThan(1);
      const finalIds = renderedIds(markdown, false);
      expect(finalIds.length, markdown).toBeGreaterThan(0);
      expect(renderedIds(markdown, true), markdown).toEqual(finalIds);
    }
  });

  it('含 HTML/JSX/XML/注释与引用定义行的围栏代码块不会迫使整篇退回单块解析，围栏外仍保持单块', () => {
    const fencedMarkdown = [
      '# Section 1',
      '```tsx\n<div className="box">\n  <Badge />\n</div>\n```',
      '```html\n<!-- comment at column 0 -->\n[ref]: https://example.com\n```',
      '# Section 2',
      'tail paragraph',
    ].join('\n\n');
    const chunks = splitStreamingMarkdownChunks(fencedMarkdown);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.content).join('')).toBe(fencedMarkdown);

    const outsideHtml = '# Section 1\n\n<div class="raw">hello</div>\n\n# Section 2';
    expect(splitStreamingMarkdownChunks(outsideHtml)).toHaveLength(1);
    const outsideRefAfterInlineCode = '[link][ref]\n\n```inline```\n\n[ref]: https://example.com';
    expect(splitStreamingMarkdownChunks(outsideRefAfterInlineCode)).toHaveLength(1);
  });

  it('流式中途出现的同名标题拿到递增后缀，已显示标题的元素与 id 保持不变', () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'Date'],
    });
    try {
      const reply = (content: string) => (
        <MarkdownRenderer workingDir="/task" content={content} isStreaming streamFadeKey="heading-ids-growth" />
      );
      const view = render(reply('# Same\n\nbody'));
      const first = view.container.querySelector('h1');
      expect(first?.id).toBe('same');
      view.rerender(reply('# Same\n\nbody\n\n> ## Same\n\n# Same\n\ntail'));
      for (let i = 0; i < 120; i++) {
        act(() => {
          vi.advanceTimersByTime(1000 / 60);
        });
      }
      expect(headingIds(view.container)).toEqual(['same', 'same-1', 'same-2']);
      expect(view.container.querySelector('h1')).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});
