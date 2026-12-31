// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import type { BotGroupAttachment } from '../../../../shared/botGroupChat';
import { BotGroupMessageAttachments, useBotGroupInlineAttachments } from '../BotGroupMessageAttachments';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const pending = (id: string, name: string, state: 'loading' | 'unavailable'): BotGroupAttachment =>
  ({ id, name, category: 'file', mimeType: '', size: 0, url: null, path: null, state });
const image = (id: string, name: string): BotGroupAttachment =>
  ({ id, name, category: 'image', mimeType: 'image/png', size: 1, url: `cindy-media://blobs/${id}.png`, path: null });
const file = (id: string, name: string): BotGroupAttachment =>
  ({ id, name, category: 'text', mimeType: 'text/plain', size: 1, url: null, path: `/tmp/${name}` });
const view = (attachments: BotGroupAttachment[]) => <Tooltip.Provider><BotGroupMessageAttachments attachments={attachments} align="start" /></Tooltip.Provider>;
const sequence = (names: string[]) => names
  .map((name) => ({ name, node: screen.queryByAltText(name) ?? screen.getByText(name) }))
  .sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  .map(({ name }) => name);

afterEach(cleanup);

describe('BotGroupMessageAttachments order', () => {
  it('opens a clicked HTML attachment in the browser', async () => {
    const openFileInBrowser = vi.fn().mockResolvedValue({ success: true });
    vi.stubGlobal('electronAPI', { openFileInBrowser });
    try {
      render(view([file('report', 'report.html')]));
      fireEvent.click(screen.getByRole('button', { name: 'report.html' }));
      await waitFor(() => expect(openFileInBrowser).toHaveBeenCalledWith('/tmp/report.html'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps two pictures in the sent order while the first is still arriving, then becomes ready or fails', () => {
    const { rerender } = render(view([pending('a', 'a.png', 'loading'), image('b', 'b.png')]));
    expect(sequence(['a.png', 'b.png'])).toEqual(['a.png', 'b.png']);
    const shown = screen.getByAltText('b.png');
    rerender(view([image('a', 'a.png'), image('b', 'b.png')]));
    expect(sequence(['a.png', 'b.png'])).toEqual(['a.png', 'b.png']);
    expect(screen.getByAltText('b.png')).toBe(shown);
    rerender(view([pending('a', 'a.png', 'unavailable'), image('b', 'b.png')]));
    expect(sequence(['a.png', 'b.png'])).toEqual(['a.png', 'b.png']);
    expect(screen.getByAltText('b.png')).toBe(shown);
  });

  it('keeps several files in the sent order whatever order their downloads finish in', () => {
    const names = ['1.txt', '2.txt', '3.txt'];
    const arrivals: BotGroupAttachment[][] = [
      [pending('1', '1.txt', 'loading'), pending('2', '2.txt', 'loading'), file('3', '3.txt')],
      [pending('1', '1.txt', 'loading'), file('2', '2.txt'), file('3', '3.txt')],
      [pending('1', '1.txt', 'unavailable'), file('2', '2.txt'), file('3', '3.txt')],
      [file('1', '1.txt'), file('2', '2.txt'), file('3', '3.txt')],
    ];
    const { rerender } = render(view(arrivals[0]!));
    for (const attachments of arrivals) {
      rerender(view(attachments));
      expect(sequence(names)).toEqual(names);
    }
  });

  it('mixes pictures and file chips in the sent order', () => {
    render(view([file('f', 'f.txt'), pending('p', 'p.png', 'loading'), pending('g', 'g.md', 'unavailable'), image('q', 'q.png')]));
    expect(sequence(['f.txt', 'p.png', 'g.md', 'q.png'])).toEqual(['f.txt', 'p.png', 'g.md', 'q.png']);
  });

  it('offers manual retry only for unavailable images and calls onRetryAttachment', () => {
    const onRetryAttachment = vi.fn();
    const failed = pending('failed-img', 'failed.png', 'unavailable');
    const loading = pending('loading-img', 'loading.png', 'loading');
    render(
      <Tooltip.Provider>
        <BotGroupMessageAttachments attachments={[loading, failed]} align="start" onRetryAttachment={onRetryAttachment} />
      </Tooltip.Provider>,
    );
    const retryButtons = screen.getAllByRole('button', { name: /commonUi\.retry/ });
    expect(retryButtons).toHaveLength(1);
    fireEvent.click(retryButtons[0]!);
    expect(onRetryAttachment).toHaveBeenCalledWith(failed);
  });

  it('lets a file that failed to arrive be fetched again without opening the row around it', () => {
    const onRetryAttachment = vi.fn();
    const onRow = vi.fn();
    const failed = pending('failed-file', 'report.pdf', 'unavailable');
    const attachments = [pending('loading-file', 'notes.txt', 'loading'), failed, file('ready-file', 'ready.txt')];
    const row = (retry?: (attachment: BotGroupAttachment) => void) => (
      <Tooltip.Provider>
        <div onClick={onRow} onKeyDown={onRow}>
          <BotGroupMessageAttachments attachments={attachments} align="start" onRetryAttachment={retry} />
        </div>
      </Tooltip.Provider>
    );
    const { rerender } = render(row(onRetryAttachment));
    const retryButton = screen.getByRole('button', { name: 'commonUi.retry', description: 'report.pdf' });
    expect(screen.getAllByRole('button', { name: /commonUi\.retry/ })).toEqual([retryButton]);
    fireEvent.keyDown(retryButton, { key: 'Enter' });
    fireEvent.click(retryButton);
    expect(onRetryAttachment).toHaveBeenCalledExactlyOnceWith(failed);
    expect(onRow).not.toHaveBeenCalled();
    rerender(row());
    expect(screen.queryByRole('button', { name: /commonUi\.retry/ })).toBeNull();
    expect(screen.getByText('report.pdf')).toBeTruthy();
  });

  it('opens matching inline attachment links, retries unavailable ones, and keeps unknown ids as plain text', async () => {
    const openFileInBrowser = vi.fn().mockResolvedValue({ success: true });
    const onRetryAttachment = vi.fn();
    vi.stubGlobal('electronAPI', { openFileInBrowser });
    const htmlFile = file('60000000-0000-4000-8000-000000000001', 'report.html');
    const failedFile = pending('60000000-0000-4000-8000-000000000002', 'shot.png', 'unavailable');
    const loadingFile = pending('60000000-0000-4000-8000-000000000003', 'log.txt', 'loading');

    function InlineHarness() {
      const inline = useBotGroupInlineAttachments({
        attachments: [htmlFile, failedFile, loadingFile],
        onRetryAttachment,
      });
      const content = [
        '| 项 | 链接 |',
        '| --- | --- |',
        `| 报告 | [查看报告](cindy-attachment://${htmlFile.id}) |`,
        `| 截图 | [重试截图](cindy-attachment://${failedFile.id}) |`,
        `| 日志 | [加载日志](cindy-attachment://${loadingFile.id}) |`,
        '| 伪造 | [越界链接](cindy-attachment://60000000-0000-4000-8000-999999999999) |',
      ].join('\n');
      return (
        <Tooltip.Provider>
          <MarkdownRenderer
            workingDir=""
            content={content}
            allowPrivilegedLinks={false}
            resolveInlineAttachment={inline.resolveInlineAttachment}
            onOpenInlineAttachment={inline.openInlineAttachment}
          />
          {inline.previewNode}
        </Tooltip.Provider>
      );
    }

    try {
      render(<InlineHarness />);
      const readyButton = screen.getByRole('button', { name: '查看报告' });
      expect(readyButton.getAttribute('data-attachment-id')).toBe(htmlFile.id);
      fireEvent.click(readyButton);
      await waitFor(() => expect(openFileInBrowser).toHaveBeenCalledWith('/tmp/report.html'));

      const retryButton = screen.getByRole('button', { name: '重试截图' });
      expect(retryButton.getAttribute('data-state')).toBe('unavailable');
      fireEvent.click(retryButton);
      expect(onRetryAttachment).toHaveBeenCalledWith(failedFile);

      const loadingNode = screen.getByRole('status');
      expect(loadingNode.textContent).toContain('加载日志');

      expect(screen.getByText('越界链接').closest('button')).toBeNull();
      expect(screen.getByText('越界链接').closest('a')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('places a single share-excluded inline read tail on the last attachment row without remounting images', () => {
    const firstImg = image('img-1', 'first.png');
    const secondImg = image('img-2', 'second.png');
    const doc = file('doc-1', 'notes.txt');
    const { container, rerender } = render(
      <Tooltip.Provider>
        <BotGroupMessageAttachments attachments={[firstImg, secondImg]} align="start" readTail={false} />
      </Tooltip.Provider>,
    );
    expect(container.querySelectorAll('[data-read-tail]')).toHaveLength(0);
    const secondImageEl = screen.getByAltText('second.png');

    rerender(
      <Tooltip.Provider>
        <BotGroupMessageAttachments attachments={[firstImg, secondImg]} align="start" readTail />
      </Tooltip.Provider>,
    );
    const pictureTails = container.querySelectorAll('[data-read-tail]');
    expect(pictureTails).toHaveLength(1);
    expect(pictureTails[0]?.hasAttribute('data-share-exclude')).toBe(true);
    expect(screen.getByAltText('second.png')).toBe(secondImageEl);

    rerender(
      <Tooltip.Provider>
        <BotGroupMessageAttachments attachments={[firstImg, doc]} align="start" readTail />
      </Tooltip.Provider>,
    );
    const chipTails = container.querySelectorAll('[data-read-tail]');
    expect(chipTails).toHaveLength(1);
    expect(chipTails[0]?.hasAttribute('data-share-exclude')).toBe(true);
    expect(chipTails[0]?.parentElement?.contains(screen.getByRole('button', { name: 'notes.txt' }))).toBe(true);
  });
});
