// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-user' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import {
  LIST_ITEM_DEGRADE_THRESHOLD,
  MAX_BLOCKQUOTE_NESTING_DEPTH,
  PLAIN_TEXT_FALLBACK_CHUNK_LINES,
  shouldDegradeMarkdownToPlainText,
  splitPlainTextChunks,
} from '../markdownGuard';
import { MarkdownRenderer, readMessageBlocks } from '../MarkdownRenderer';
import { SessionQuickSendProvider } from '../SessionQuickSendContext';

afterEach(cleanup);

function makeList(count: number, prefix = '- '): string {
  const lines = new Array<string>(count);
  for (let i = 0; i < count; i += 1) {
    lines[i] = `${prefix}item ${i + 1}`;
  }
  return lines.join('\n');
}

const operation = JSON.stringify({
  version: 1, seq: 1, op: 'create', id: 'next', kind: 'button', props: { label: 'Next', send: 'Continue' },
});
const button = ['~~~cindy-ui', operation, '~~~'].join('\n');
const deepQuote = '>'.repeat(MAX_BLOCKQUOTE_NESTING_DEPTH + 1) + ' deep';

describe('markdownGuard', () => {
  it('keeps the same explicit send action across the list limit without parsing an oversized list', async () => {
    const send = vi.fn().mockResolvedValue(true);
    const reply = (count: number) => (
      <SessionQuickSendProvider value={{ send }}>
        <MarkdownRenderer workingDir="" content={makeList(count) + '\n\n' + button} renderRichAnswers />
      </SessionQuickSendProvider>
    );
    const view = render(reply(2));
    expect(view.container.querySelectorAll('li')).toHaveLength(2);
    expect(view.getByRole('button', { name: 'Next' })).toBeTruthy();
    view.rerender(reply(LIST_ITEM_DEGRADE_THRESHOLD + 1));
    expect(view.container.querySelector('li')).toBeNull();
    expect(view.container.querySelectorAll('[data-markdown-plain-fallback] > div')).toHaveLength(51);
    expect(view.container.textContent).not.toContain('cindy-ui');
    expect(view.container.textContent).not.toContain(operation);
    const next = view.getByRole('button', { name: 'Next' });
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(next);
    fireEvent.click(next);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith('Continue', { literalText: true, independent: true });
  });

  it('keeps the whole message budget and original line anchors across a rich block', () => {
    const half = makeList(LIST_ITEM_DEGRADE_THRESHOLD / 2);
    const content = [half, button, half, '- last'].join('\r\n');
    const anchor = LIST_ITEM_DEGRADE_THRESHOLD + 3;
    const { container } = render(
      <MarkdownRenderer workingDir="" content={content} renderRichAnswers emitSourceLines sourceLineAnchor={anchor} />,
    );
    expect(container.querySelector('li')).toBeNull();
    expect(container.querySelector('.rich-answer-button')?.textContent).toContain('Next');
    expect(container.querySelector('[data-source-line="5004"]')?.textContent).toMatch(/^- item 1\n/);
    expect(container.querySelector(`[data-source-line="${anchor}"]`)?.textContent).toBe('- item 5000');
    expect(container.querySelector('[data-source-line="10004"]')?.textContent).toBe('- last');
    expect(readMessageBlocks(content, true)).toEqual([]);
  });

  it('conceals incomplete operations and only mounts a closed independent block after a deep quote', () => {
    const reply = (suffix: string, streaming: boolean) => (
      <MarkdownRenderer workingDir="" content={deepQuote + '\n' + suffix} renderRichAnswers isStreaming={streaming} />
    );
    const view = render(reply(button.slice(0, -12), true));
    expect(view.container.textContent).not.toContain('cindy-ui');
    expect(view.container.textContent).not.toContain('"op"');
    view.rerender(reply(button.slice(0, -3), false));
    expect(view.queryByRole('button')).toBeNull();
    expect(view.container.textContent).not.toContain(operation);
    view.rerender(reply(button, true));
    expect(view.container.querySelector('blockquote')).toBeNull();
    expect(view.getByRole('button', { name: 'Next' })).toBeTruthy();
    view.rerender(reply(button, false));
    expect(view.getAllByRole('button')).toHaveLength(1);
  });

  it('keeps fenced examples and non-answer previews literal during fallback', () => {
    const example = ['~~~~markdown', button, '~~~~'].join('\n');
    const content = [deepQuote, example, button].join('\n');
    const view = render(<MarkdownRenderer workingDir="" content={content} />);
    expect(view.container.textContent).toBe(content);
    expect(view.queryByRole('button')).toBeNull();
    view.rerender(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(view.container.textContent).toContain(example);
    expect(view.getAllByRole('button')).toHaveLength(1);
  });

  it('distinguishes an indented standalone action from a list-contained code example', () => {
    const indented = button.replace(/^/gm, '  ');
    const example = ['- ~~~~markdown', indented, '  ~~~~'].join('\n');
    const content = [deepQuote, indented, example].join('\n');
    const view = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(view.container.textContent).toContain(example);
    expect(view.getAllByRole('button')).toHaveLength(1);
  });

  it('recognizes standalone carriage returns before an example or a real action', () => {
    const example = [deepQuote + '\r~~~~markdown', button, '~~~~'].join('\n');
    const view = render(<MarkdownRenderer workingDir="" content={example} renderRichAnswers />);
    expect(view.queryByRole('button')).toBeNull();
    expect(view.container.textContent).toContain(button);
    view.rerender(<MarkdownRenderer workingDir="" content={deepQuote + '\r' + button} renderRichAnswers />);
    expect(view.getAllByRole('button')).toHaveLength(1);
    expect(view.container.textContent).not.toContain('cindy-ui');
  });

  it('keeps real actions after list-contained code and single-line rich blocks', () => {
    const example = ['- ~~~~markdown', '  example', '  ~~~~'].join('\n');
    const content = [deepQuote, example, '', '```cindy-ui ' + operation + '```', button].join('\n');
    const view = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(view.container.textContent).toContain(example);
    expect(view.container.textContent).not.toContain('cindy-ui');
    expect(view.getAllByRole('button')).toHaveLength(2);
  });

  it('bounds active blocks and protocol size while preserving surrounding text', () => {
    const large = button.replace('Continue', 'x'.repeat(33_000));
    const content = [deepQuote, large, 'middle', (button + '\n').repeat(100), 'tail'].join('\n');
    const view = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers />);
    expect(view.getAllByRole('button')).toHaveLength(8);
    expect(view.container.textContent).toContain('middle');
    expect(view.container.textContent).toContain('tail');
    expect(view.container.textContent).not.toMatch(/cindy-ui|"op"|x{100}/);
    expect(view.getAllByRole('status')).toHaveLength(93);
  });

  it('shows readable overflow blocks after streaming without exposing protocol or changing line anchors', () => {
    const block = (label: string) => ['```cindy-ui', JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'result', kind: 'text', props: { text: label },
    }), '```'].join('\n');
    const large = block('large result ' + 'x'.repeat(33_000));
    const content = [deepQuote, large, ...Array.from({ length: 9 }, (_, i) => block(`result ${i + 1}`)), 'after'].join('\n');
    const reply = (streaming: boolean) => <MarkdownRenderer workingDir="" content={content} renderRichAnswers isStreaming={streaming} emitSourceLines />;
    const view = render(reply(true));
    expect(view.queryByText('result 9')).toBeNull();
    expect(view.queryByText(/large result/)).toBeNull();
    view.rerender(reply(false));
    expect(view.getAllByRole('status')).toHaveLength(2);
    expect(view.getByText('result 9')).toBeTruthy();
    expect(view.getByText(/large result/)).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/cindy-ui|"op"/);
    expect(view.container.querySelector('[data-source-line="32"]')?.textContent).toBe('after');
    view.rerender(reply(false));
    expect(view.getByText('result 9')).toBeTruthy();
  });

  it('projects overflow blocks with standalone carriage returns and preserves source anchors', () => {
    const block = (label: string) => ['```cindy-ui', JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'result', kind: 'text', props: { text: label },
    }), '```'].join('\r');
    const content = [deepQuote, ...Array.from({ length: 9 }, (_, i) => block(`result ${i + 1}`)), 'after'].join('\r');
    const view = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers emitSourceLines />);
    expect(view.getByText('result 9')).toBeTruthy();
    expect(view.getAllByRole('status')).toHaveLength(1);
    expect(view.container.textContent).not.toMatch(/cindy-ui|"op"/);
    expect(view.container.querySelector('[data-source-line="29"]')?.textContent).toBe('after');
  });

  it('counts mixed Markdown line endings like the renderer without changing normal lists', () => {
    const content = '- a\r- b\r\n- c\n- d';
    const { container } = render(<MarkdownRenderer workingDir="" content={content} />);
    expect(Array.from(container.querySelectorAll('li'), (li) => li.textContent)).toEqual(['a', 'b', 'c', 'd']);
    expect(shouldDegradeMarkdownToPlainText(content, 4)).toBe(false);
    expect(shouldDegradeMarkdownToPlainText(content, 3)).toBe(true);
  });

  it('recognizes fences and deep quotes after standalone carriage returns', () => {
    const quote = '>'.repeat(MAX_BLOCKQUOTE_NESTING_DEPTH + 1) + ' deep';
    expect(shouldDegradeMarkdownToPlainText(`intro\r${quote}\r\nend\n`)).toBe(true);
    const fenced = `intro\r~~~\r\n- a\n- b\n${quote}\r~~~`;
    expect(shouldDegradeMarkdownToPlainText(fenced, 1)).toBe(false);
    expect(shouldDegradeMarkdownToPlainText(`${fenced}\r${quote}`)).toBe(true);
  });

  it('renders each line break once within chunks and at chunk and anchor boundaries', () => {
    expect(splitPlainTextChunks('a\rb\r\nc\rd\ne\r\nf', 3, 5)).toEqual([
      { startLine: 1, text: 'a\nb\nc' },
      { startLine: 4, text: 'd' },
      { startLine: 5, text: 'e\nf' },
    ]);
  });

  it('guards a mixed list before parsing and anchors the requested row within its chunk', () => {
    const content = '- first\r- second\r\n' + makeList(LIST_ITEM_DEGRADE_THRESHOLD - 1);
    expect(shouldDegradeMarkdownToPlainText(content)).toBe(true);
    const { container } = render(
      <MarkdownRenderer workingDir="" content={content} emitSourceLines sourceLineAnchor={200} />,
    );
    expect(container.querySelector('li')).toBeNull();
    expect(container.querySelector('[data-source-line="1"]')?.textContent).toMatch(/^- first\n- second\n/);
    expect(container.querySelector('[data-source-line="200"]')?.textContent).toBe('- item 198');
    expect(container.querySelector('[data-source-line="201"]')?.textContent).toMatch(/^- item 199\n/);
  });

  it('triggers plain-text degradation only when list items outside code fences exceed the threshold', () => {
    expect(shouldDegradeMarkdownToPlainText(makeList(LIST_ITEM_DEGRADE_THRESHOLD))).toBe(false);
    expect(shouldDegradeMarkdownToPlainText(makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1))).toBe(true);
    expect(shouldDegradeMarkdownToPlainText(makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1, '1. '))).toBe(true);
    expect(shouldDegradeMarkdownToPlainText(makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1, '• '))).toBe(true);
    expect(shouldDegradeMarkdownToPlainText(makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1, '> - '))).toBe(true);
  });

  it('ignores list-like lines inside fenced code blocks, including blockquoted fences', () => {
    const insideFence = '```txt\n' + makeList(LIST_ITEM_DEGRADE_THRESHOLD + 500) + '\n```';
    expect(shouldDegradeMarkdownToPlainText(insideFence)).toBe(false);

    const insideTildeFence = '~~~~\n' + makeList(LIST_ITEM_DEGRADE_THRESHOLD + 500) + '\n~~~~';
    expect(shouldDegradeMarkdownToPlainText(insideTildeFence)).toBe(false);

    const blockquotedFence =
      '> ```yaml\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '> - ') +
      '\n> ```';
    expect(shouldDegradeMarkdownToPlainText(blockquotedFence)).toBe(false);

    const nestedBlockquotedFence =
      '> > ~~~yaml\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '> > - ') +
      '\n> > ~~~';
    expect(shouldDegradeMarkdownToPlainText(nestedBlockquotedFence)).toBe(false);

    const exitedBlockquotedFenceThenRealList =
      '> ```yaml\n> - inside code\n\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1);
    expect(shouldDegradeMarkdownToPlainText(exitedBlockquotedFenceThenRealList)).toBe(true);
  });

  it('ignores list-like lines inside list-contained fenced code blocks', () => {
    const firstLineTildeFence =
      '- ~~~yaml\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '  - ') +
      '\n  ~~~';
    expect(shouldDegradeMarkdownToPlainText(firstLineTildeFence)).toBe(false);

    const orderedFirstLineFence =
      '1. ```yaml\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '   - ') +
      '\n   ```';
    expect(shouldDegradeMarkdownToPlainText(orderedFirstLineFence)).toBe(false);

    const blockquotedListFence =
      '> - ~~~yaml\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '>   - ') +
      '\n>   ~~~';
    expect(shouldDegradeMarkdownToPlainText(blockquotedListFence)).toBe(false);

    const continuationFenceWithBlankLine =
      '- intro\n\n  ```yaml\n' +
      makeList(Math.floor(LIST_ITEM_DEGRADE_THRESHOLD / 2) + 10, '  - ') +
      '\n\n' +
      makeList(Math.floor(LIST_ITEM_DEGRADE_THRESHOLD / 2) + 10, '  - ') +
      '\n  ```';
    expect(shouldDegradeMarkdownToPlainText(continuationFenceWithBlankLine)).toBe(false);

    const outdentedExitThenRealList =
      '- ~~~yaml\n  - inside code\n' +
      makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1);
    expect(shouldDegradeMarkdownToPlainText(outdentedExitThenRealList)).toBe(true);
  });

  it('ignores list-like lines inside indented code blocks', () => {
    const topLevelIndentedCode = makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '    - ');
    expect(shouldDegradeMarkdownToPlainText(topLevelIndentedCode)).toBe(false);

    const tabIndentedCode = makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '\t- ');
    expect(shouldDegradeMarkdownToPlainText(tabIndentedCode)).toBe(false);

    const blockquotedIndentedCode = makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '>     - ');
    expect(shouldDegradeMarkdownToPlainText(blockquotedIndentedCode)).toBe(false);

    const listContainedIndentedCode =
      '- item\n\n' + makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10, '      - ');
    expect(shouldDegradeMarkdownToPlainText(listContainedIndentedCode)).toBe(false);

    const nestedListUnderParent =
      '- item\n\n' + makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1, '    - ');
    expect(shouldDegradeMarkdownToPlainText(nestedListUnderParent)).toBe(true);
  });

  it('degrades pathological deeply nested blockquotes outside code fences', () => {
    const safeQuotes = '> '.repeat(MAX_BLOCKQUOTE_NESTING_DEPTH) + 'ok';
    const extremeQuotes = '>'.repeat(MAX_BLOCKQUOTE_NESTING_DEPTH + 1) + 'boom';
    const quotedInFence = '```txt\n' + extremeQuotes + '\n```';

    expect(shouldDegradeMarkdownToPlainText(safeQuotes)).toBe(false);
    expect(shouldDegradeMarkdownToPlainText(extremeQuotes)).toBe(true);
    expect(shouldDegradeMarkdownToPlainText(quotedInFence)).toBe(false);
  });

  it('splits content into 200-line chunks with exact 1-based start lines and optional anchorLine', () => {
    const text = Array.from({ length: 405 }, (_, i) => `line ${i + 1}`).join('\n');
    const chunks = splitPlainTextChunks(text);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.startLine)).toEqual([
      1,
      1 + PLAIN_TEXT_FALLBACK_CHUNK_LINES,
      1 + PLAIN_TEXT_FALLBACK_CHUNK_LINES * 2,
    ]);
    expect(chunks.map((c) => c.text).join('\n')).toBe(text);

    const anchored = splitPlainTextChunks(text, PLAIN_TEXT_FALLBACK_CHUNK_LINES, 350);
    expect(anchored.map((c) => c.startLine)).toEqual([1, 201, 350, 401]);
    expect(anchored[2].text.startsWith('line 350\n')).toBe(true);
    expect(anchored.map((c) => c.text).join('\n')).toBe(text);
  });

  it('exposes an exact data-source-line anchor for sourceLineAnchor inside fallback chunks', () => {
    const oversized = makeList(LIST_ITEM_DEGRADE_THRESHOLD + 50);
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={oversized}
        emitSourceLines
        sourceLineAnchor={10_000}
      />,
    );
    const anchor = container.querySelector('[data-source-line="10000"]');
    expect(anchor).not.toBeNull();
    expect(anchor!.textContent).toBe('- item 10000');
  });

  it('renders oversized list replies in MarkdownRenderer as safe chunked plain text without building list DOM', () => {
    const maliciousFirstLine = '- <script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
    const oversized = [maliciousFirstLine, makeList(LIST_ITEM_DEGRADE_THRESHOLD)].join('\n');

    const start = performance.now();
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={oversized}
        emitSourceLines
        renderRichAnswers
      />,
    );
    const elapsedMs = performance.now() - start;

    const root = container.querySelector('[data-markdown-plain-fallback="true"]');
    expect(root).not.toBeNull();
    expect(container.querySelectorAll('li')).toHaveLength(0);
    expect(container.querySelectorAll('script')).toHaveLength(0);
    expect(container.querySelectorAll('img')).toHaveLength(0);

    const chunkNodes = root!.querySelectorAll(':scope > div');
    expect(chunkNodes).toHaveLength(Math.ceil((LIST_ITEM_DEGRADE_THRESHOLD + 1) / PLAIN_TEXT_FALLBACK_CHUNK_LINES));
    expect(chunkNodes[0].getAttribute('data-source-line')).toBe('1');
    expect(chunkNodes[1].getAttribute('data-source-line')).toBe(String(1 + PLAIN_TEXT_FALLBACK_CHUNK_LINES));
    expect(chunkNodes[0].textContent).toContain('<script>window.__xss=1</script>');
    expect(elapsedMs).toBeLessThan(1500);
    expect(readMessageBlocks(oversized, true)).toEqual([]);
  });

  it('also degrades oversized list replies while streaming without hanging', () => {
    const oversized = makeList(LIST_ITEM_DEGRADE_THRESHOLD + 10);
    const { container } = render(
      <MarkdownRenderer workingDir="" content={oversized} isStreaming />,
    );
    expect(container.querySelector('[data-markdown-plain-fallback="true"]')).not.toBeNull();
    expect(container.querySelectorAll('li')).toHaveLength(0);
  });
});
