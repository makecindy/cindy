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

describe('markdownGuard', () => {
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

  it.each([false, true])('keeps rich buttons usable alongside degraded text (streaming=%s)', async (isStreaming) => {
    const send = vi.fn().mockResolvedValue(true);
    const list = makeList(LIST_ITEM_DEGRADE_THRESHOLD + 1);
    const rich = '```cindy-ui\n' + JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'action', kind: 'button',
      props: { label: 'Continue', send: 'Continue' },
    }) + '\n```';
    const { container, getByRole } = render(
      <SessionQuickSendProvider value={{ send }}>
        <MarkdownRenderer workingDir="" content={`${list}\n\n${rich}`} renderRichAnswers isStreaming={isStreaming} />
      </SessionQuickSendProvider>,
    );
    expect(container.querySelector('[data-markdown-plain-fallback="true"]')?.textContent).toContain('item 10001');
    expect(container.querySelectorAll('li')).toHaveLength(0);
    expect(getByRole('button', { name: 'Continue' }).classList.contains('rich-answer-button')).toBe(true);
    expect(container.textContent).not.toContain('```cindy-ui');
    fireEvent.click(getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith('Continue', { literalText: true, independent: true }));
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
