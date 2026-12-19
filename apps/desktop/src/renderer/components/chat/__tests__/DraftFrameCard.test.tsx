/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DraftFrameCard } from '../DraftFrameCard';
import { MarkdownRenderer } from '../MarkdownRenderer';

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('DraftFrameCard & MarkdownRenderer cindy-draft integration', () => {
  const writeText = vi.fn<(text: string) => Promise<void>>();
  const originalClipboard = navigator.clipboard;

  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    toastMock.error.mockReset();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  });

  it('streams paragraph 1 progressively before newline/closing fence, collapses and re-expands cleanly, scopes width/align, and copies exact raw draft', async () => {
    const prefix = '前言说明。\n\n```cindy-draft title="模拟稿" width=narrow align=justify\n';
    const step1 = prefix + '第一段前半句';
    const step2 = step1 + '，不换行继续增长';
    const step3 = step2 + '，直到整段写完。';
    const expectedDraftBody = '第一段前半句，不换行继续增长，直到整段写完。\n\n第二段正文，保留段间空行。';
    const completeContent = `${step3}\n\n第二段正文，保留段间空行。\n\`\`\`\n\n后记说明。`;

    const view = render(
      <div>
        <div data-testid="primary-message">
          <MarkdownRenderer workingDir="" content={step1} isStreaming renderRichAnswers allowPrivilegedLinks={false} />
        </div>
        <div data-testid="sibling-message">
          <MarkdownRenderer workingDir="" content="其他消息不受影响。" renderRichAnswers allowPrivilegedLinks={false} />
        </div>
      </div>,
    );

    const primary = screen.getByTestId('primary-message');
    const card = primary.querySelector('[data-draft-frame]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain('模拟稿');
    expect(card.querySelector('[data-draft-frame-body]')?.textContent).toContain('第一段前半句');

    await act(async () => {
      view.rerender(
        <div>
          <div data-testid="primary-message">
            <MarkdownRenderer workingDir="" content={step2} isStreaming renderRichAnswers allowPrivilegedLinks={false} />
          </div>
          <div data-testid="sibling-message">
            <MarkdownRenderer workingDir="" content="其他消息不受影响。" renderRichAnswers allowPrivilegedLinks={false} />
          </div>
        </div>,
      );
    });
    await waitFor(() => {
      expect(card.querySelector('[data-draft-frame-body]')?.textContent).toContain('第一段前半句，不换行继续增长');
    });

    await act(async () => {
      view.rerender(
        <div>
          <div data-testid="primary-message">
            <MarkdownRenderer workingDir="" content={step3} isStreaming renderRichAnswers allowPrivilegedLinks={false} />
          </div>
          <div data-testid="sibling-message">
            <MarkdownRenderer workingDir="" content="其他消息不受影响。" renderRichAnswers allowPrivilegedLinks={false} />
          </div>
        </div>,
      );
    });
    await waitFor(() => {
      expect(card.querySelector('[data-draft-frame-body]')?.textContent).toContain('第一段前半句，不换行继续增长，直到整段写完。');
    });

    await act(async () => {
      view.rerender(
        <div>
          <div data-testid="primary-message">
            <MarkdownRenderer workingDir="" content={completeContent} isStreaming={false} renderRichAnswers allowPrivilegedLinks={false} />
          </div>
          <div data-testid="sibling-message">
            <MarkdownRenderer workingDir="" content="其他消息不受影响。" renderRichAnswers allowPrivilegedLinks={false} />
          </div>
        </div>,
      );
    });

    const toggleButton = primary.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true');

    const scopedContent = primary.querySelector('[data-draft-frame-content]') as HTMLElement;
    expect(scopedContent.style.maxWidth).toBe('52ch');
    expect(scopedContent.style.textAlign).toBe('justify');
    expect(scopedContent.style.getPropertyValue('--rich-textAlign')).toBe('justify');

    const outroParagraph = await screen.findByText('后记说明。');
    const introParagraph = screen.getByText('前言说明。');
    const siblingParagraph = screen.getByText('其他消息不受影响。');
    for (const outer of [introParagraph, outroParagraph, siblingParagraph]) {
      expect(outer.closest('[data-draft-frame-content]')).toBeNull();
      expect(outer.style.maxWidth).toBe('');
      expect(outer.style.textAlign).toBe('');
      expect(outer.style.getPropertyValue('--rich-textAlign')).toBe('');
    }

    fireEvent.click(toggleButton);
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');
    expect(primary.querySelector('[data-draft-frame-body]')).toBeNull();

    const copyButton = screen.getByRole('button', { name: 'chat.draftFrame.copy' });
    fireEvent.click(copyButton);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedDraftBody));

    fireEvent.click(toggleButton);
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true');
    const expandedBody = primary.querySelector('[data-draft-frame-body]') as HTMLElement;
    expect(expandedBody.textContent).toContain('第一段前半句，不换行继续增长，直到整段写完。');
    expect(expandedBody.textContent).toContain('第二段正文，保留段间空行。');
  });

  it('keeps ordinary code blocks completely untouched', () => {
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        content={'普通代码：\n\n```ts\nconst answer = 42;\n```'}
        renderRichAnswers
        allowPrivilegedLinks={false}
      />,
    );
    expect(container.querySelector('[data-draft-frame]')).toBeNull();
    expect(container.querySelector('pre code')?.textContent).toContain('const answer = 42;');
  });

  it('uses fallback default title when untitled and reports clipboard errors via toast', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    render(
      <DraftFrameCard rawBody="仅此一段">
        <p>仅此一段</p>
      </DraftFrameCard>,
    );
    expect(screen.getByText('chat.draftFrame.defaultTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.draftFrame.copy' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('chat.media.copyFailed'));
  });
});
