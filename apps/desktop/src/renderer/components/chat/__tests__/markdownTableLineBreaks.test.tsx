// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyChatSelection } from '../chatSelectionClipboard';
import { MarkdownRenderer } from '../MarkdownRenderer';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'table-br-test' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('../useCopyAsImage', () => ({
  useCopyAsImage: () => ({
    copiedImage: false,
    copyAsImage: vi.fn(),
    canAnnotate: false,
    openAnnotate: vi.fn(),
    annotateNode: null,
  }),
}));

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
});

function renderMarkdown(content: string, props: { isStreaming?: boolean; allowPrivilegedLinks?: boolean; renderRichAnswers?: boolean } = {}) {
  let container!: HTMLElement;
  act(() => {
    ({ container } = render(
      <div onCopy={copyChatSelection}>
        <MarkdownRenderer
          workingDir="/w"
          content={content}
          isStreaming={props.isStreaming}
          allowPrivilegedLinks={props.allowPrivilegedLinks}
          renderRichAnswers={props.renderRichAnswers}
        />
      </div>,
    ));
  });
  return container;
}

describe('Markdown table cell <br> line breaks', () => {
  const cellHtml = (cell: string) => {
    const container = renderMarkdown(`| ${cell} |\n| --- |\n| ${cell} |`);
    const [head, body] = Array.from(container.querySelectorAll('th, td'), (el) => el.innerHTML.replaceAll('\n', ''));
    expect(body).toBe(head);
    return body;
  };

  it.each(['<br>', '<br/>', '<br />', '<BR>', '<Br />'])('breaks the line at %s in headers and body cells', (tag) => {
    expect(cellHtml(`第一行${tag}第二行`)).toBe('第一行<br>第二行');
  });

  it('breaks lines next to and inside other formatting in table cells', () => {
    const container = renderMarkdown('| **粗**<br>`code`<br><br>*a<br>b* |\n| --- |\n| [a<br>b](https://example.com) |');
    const head = container.querySelector('th')!;
    expect(head.querySelectorAll('br')).toHaveLength(4);
    expect(head.querySelector('strong')?.textContent).toBe('粗');
    expect(head.querySelector('code')?.textContent).toBe('code');
    expect(head.querySelector('em')?.querySelectorAll('br')).toHaveLength(1);
    const link = container.querySelector('td a')!;
    expect(link.innerHTML.replaceAll('\n', '')).toBe('a<br>b');
  });

  it.each([
    ['`<br>`', (td: HTMLElement) => expect(td.querySelector('code')?.textContent).toBe('<br>')],
    ['&lt;br&gt;', (td: HTMLElement) => expect(td.textContent).toBe('<br>')],
    ['\\<br>', (td: HTMLElement) => expect(td.textContent).toBe('<br>')],
    ['<br', (td: HTMLElement) => expect(td.textContent).toBe('<br')],
    ['<break>', (td: HTMLElement) => expect(td.querySelector('br')).toBeNull()],
    ['<br onclick="alert(1)">', (td: HTMLElement) => expect(td.querySelector('br')).toBeNull()],
    ['</br>', (td: HTMLElement) => expect(td.querySelector('br')).toBeNull()],
  ])('does not turn %s into a line break element', (source, assertCell) => {
    const container = renderMarkdown(`| Col |\n| --- |\n| ${source} |`);
    const td = container.querySelector('td')!;
    expect(td.querySelector('br')).toBeNull();
    assertCell(td);
  });

  it('never opens up other raw HTML tags while converting <br> in cells', () => {
    const container = renderMarkdown('| Col |\n| --- |\n| <img src=x onerror=alert(1)>第一行<br><script>alert(1)</script><b>粗</b>第二行 |');
    const td = container.querySelector('td')!;
    expect(td.querySelectorAll('br')).toHaveLength(1);
    expect(td.querySelector('img, script, b')).toBeNull();
    expect(td.innerHTML.replaceAll('\n', '')).toBe('第一行<br>alert(1)粗第二行');
  });

  it('leaves <br> outside tables untouched and keeps code blocks literal', () => {
    const container = renderMarkdown('a<br>b\n\n```html\n| a<br>b |\n```');
    expect(container.querySelector('br')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('| a<br>b |');
  });

  it('renders identically across streaming and settled modes with and without privileged links', () => {
    const content = '| 列<br>标题 | 示例 |\n| --- | --- |\n| 第一行<br/>第二行 | `<br>`<br />第三行 |';
    for (const isStreaming of [true, false]) {
      for (const allowPrivilegedLinks of [true, false]) {
        const container = renderMarkdown(content, { isStreaming, allowPrivilegedLinks });
        expect(container.querySelectorAll('th br')).toHaveLength(1);
        expect(container.querySelectorAll('td br')).toHaveLength(2);
        expect(container.querySelector('td code')?.textContent).toBe('<br>');
        cleanup();
      }
    }
  });

  it('renders <br> inside rich-answer markdown tables', () => {
    const content = [
      '```cindy-ui',
      JSON.stringify({
        v: 1,
        seq: 1,
        op: 'create',
        id: 'md',
        kind: 'markdown',
        props: { text: '| 头<br>换行 |\n| --- |\n| `<br>`<br />正文 |' },
      }),
      '```',
    ].join('\n');
    const container = renderMarkdown(content, { renderRichAnswers: true });
    expect(container.querySelectorAll('th br, td br')).toHaveLength(2);
    expect(container.querySelector('td code')?.textContent).toBe('<br>');
  });

  it('preserves line breaks in both HTML and plain text when copying selected table cells', () => {
    const container = renderMarkdown('| 列一 | 列二 |\n| --- | --- |\n| 第一行<br>第二行 | `<br>` |');
    const root = container.firstElementChild as HTMLElement;
    const range = document.createRange();
    range.selectNodeContents(root);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const setData = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { setData } });
    fireEvent(root, event);

    const html = setData.mock.calls.find(([type]) => type === 'text/html')?.[1] as string;
    const plain = setData.mock.calls.find(([type]) => type === 'text/plain')?.[1] as string;
    const pasted = document.createElement('div');
    pasted.innerHTML = html;
    expect(pasted.querySelector('td')?.innerHTML).toBe('第一行<br>第二行');
    expect(html).not.toContain('<br>\n');
    expect(plain).toContain('第一行\n第二行');
  });
});
