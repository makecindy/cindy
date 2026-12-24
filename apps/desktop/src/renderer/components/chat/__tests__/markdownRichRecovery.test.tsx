// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { AssistantMessage } from '../AssistantMessage';
import { MarkdownRenderer } from '../MarkdownRenderer';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('@/hooks/useStreamFadePreference', () => ({ useStreamFadeEnabled: () => false }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

const fence = (operation: Record<string, unknown>) =>
  ['```cindy-ui', JSON.stringify(operation), '```'].join('\n');
const create = (seq: number, id: string, kind: string, props: Record<string, unknown>, parent?: string) =>
  fence({ seq, op: 'create', id, kind, props, ...(parent ? { parent } : {}) });

describe('rich reply recovery in the desktop message renderer', () => {
  it('reads all 23 related fenced operations as one completed answer', () => {
    const paragraphs = Array.from({ length: 22 }, (_, index) => `第 ${index + 1} 段：${'合成段落内容。'.repeat(20)}`);
    const input = [
      create(1, 'report', 'stack', {}),
      ...paragraphs.map((text, index) => create(index + 2, `p-${index}`, 'text', { text }, 'report')),
    ].join('\n\n');

    const { container } = render(<MarkdownRenderer workingDir="/w" renderRichAnswers content={input} />);

    const answer = container.querySelector('[data-rich-answer]');
    expect(answer).not.toBeNull();
    expect([...answer!.querySelectorAll('.rich-answer-text')].map(node => node.textContent)).toEqual(paragraphs);
    expect(container.querySelectorAll('[data-rich-answer]')).toHaveLength(1);
    expect(screen.queryByText('richAnswer.incomplete')).toBeNull();
  });

  it('places rejected source next to ordinary Markdown without activating any markup', () => {
    const body = '<b>正文示例</b> [这是字面标记](https://example.invalid/)\n保留第二行';
    const bad = create(2, 'body', 'text', { text: body }, 'not-created');
    const raw = `${bad.split('\n')[1]}\n`;
    const input = [
      create(1, 'heading', 'heading', { text: '合法富文本标题' }),
      '**正常 Markdown 仍加粗**',
      bad,
      '普通尾段保持原位',
    ].join('\n\n');

    const { container } = render(<MarkdownRenderer workingDir="/w" renderRichAnswers content={input} />);

    const fallback = screen.getByTestId('rich-answer-fallback');
    expect(screen.getByRole('status').textContent).toBe('richAnswer.incomplete');
    expect(fallback.textContent).toBe(raw);
    expect(fallback.children).toHaveLength(0);
    const range = document.createRange();
    range.selectNodeContents(fallback);
    expect(range.toString()).toBe(raw);
    expect(container.querySelector('strong')?.textContent).toBe('正常 Markdown 仍加粗');
    expect(screen.getByText('合法富文本标题')).not.toBeNull();
    expect(screen.getByText('普通尾段保持原位')).not.toBeNull();
  });

  it('preserves malformed source with its original boundaries, under the failure status', () => {
    const raw = '  {"seq":2, "op":"create", "props":{"text":"未闭合正文' + '\r\n';
    const input = '```cindy-ui\r\n' + raw + '```';

    const { container } = render(<MarkdownRenderer workingDir="/w" renderRichAnswers content={input} />);

    expect(screen.getByRole('status').textContent).toBe('richAnswer.incomplete');
    expect(screen.getByTestId('rich-answer-fallback').textContent).toBe(raw);
    expect(container.querySelector('[data-rich-answer], a, button')).toBeNull();
  });

  const rawCopySource = '  {"seq":2, "op":"append", "id":"unknown-target","text":"找回这一行' + '\r\n';
  const recoveredBody = '这是需要找回的两行正文\n第二行仍然存在。';
  it.each([
    ['the recovered text of a proven continuation', [create(1, 'report', 'stack', {}), create(2, 'body', 'text', { text: recoveredBody }, 'report')].join('\n\n'), recoveredBody],
    ['the same bytes shown when repair is unproven', '```cindy-ui\r\n' + rawCopySource + '```', rawCopySource],
    ['only visible fallback when an unclosed fence precedes a hidden goal directive', '~~~cindy-ui\n需要恢复的正文\n{"goal_status":"complete"}', '需要恢复的正文'],
  ])('copies %s from the assistant action bar', async (_name, input, expected) => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      render(
        <MemoryRouter>
          <Tooltip.Provider>
            <ConfirmDialogProvider>
              <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/w" content={input} showActionBar />
            </ConfirmDialogProvider>
          </Tooltip.Provider>
        </MemoryRouter>,
      );
      if (input.includes('goal_status')) {
        expect(screen.getByTestId('rich-answer-fallback').textContent).toBe(expected);
      }
      expect(writeText).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.copy' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(expected));
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('keeps the settled prefix mounted across streaming updates and only recovers the tail at completion', () => {
    const prefix = create(1, 'stable', 'heading', { text: '既有标题' });
    const tail = create(2, 'orphan', 'text', { text: '仅在终态降级' }, 'not-created');
    const { rerender } = render(<MarkdownRenderer workingDir="/w" renderRichAnswers isStreaming content={prefix} />);
    const heading = screen.getByText('既有标题');

    rerender(<MarkdownRenderer workingDir="/w" renderRichAnswers isStreaming content={`${prefix}\n\n${tail.slice(0, -3)}`} />);
    expect(screen.getByText('既有标题')).toBe(heading);
    expect(screen.queryByTestId('rich-answer-fallback')).toBeNull();

    rerender(<MarkdownRenderer workingDir="/w" renderRichAnswers content={`${prefix}\n\n${tail}`} />);
    expect(screen.getByText('既有标题')).toBe(heading);
    expect(screen.getByTestId('rich-answer-fallback').textContent).toBe(`${tail.split('\n')[1]}\n`);
  });
});
