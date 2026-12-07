// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({
    content,
    workingDir,
    currentSessionId,
    currentSessionTitle,
    localFileRefs,
  }: {
    content: string;
    workingDir: string;
    currentSessionId?: string;
    currentSessionTitle?: string | null;
    localFileRefs?: readonly { name: string }[];
  }) => (
    <div
      data-testid="markdown"
      data-working-dir={workingDir}
      data-session-id={currentSessionId ?? ''}
      data-session-title={currentSessionTitle ?? ''}
      data-file-refs={(localFileRefs ?? []).map((r) => r.name).join(',')}
    >
      <span data-testid="markdown-content">{content}</span>
      <a href="https://example.com" data-testid="visible-link" data-test-bottom="40">
        可见链接
      </a>
      <a href="https://example.com" data-testid="clipped-link" data-test-bottom="400">
        被裁链接
      </a>
    </div>
  ),
}));

import { PlanReviewBubble } from '@/components/chat/PlanReviewBubble';
import type { ChatMessage } from '@/lib/makerChatStore';

const PLAN = '# 计划标题\n\n- 第一步\n- 第二步\n';

function planReviewMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    clientId: 'plan-1',
    role: 'plan_review',
    content: '',
    planReviewPlan: PLAN,
    planReviewStatus: 'approved',
    ...overrides,
  } as ChatMessage;
}

function collapsedBoxOf(markdown: HTMLElement): HTMLElement {
  const box = markdown.parentElement?.parentElement;
  if (!box) throw new Error('collapsed box not found');
  return box;
}

function installLayoutStubs(): () => void {
  const savedHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  const savedRect = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'getBoundingClientRect',
  );

  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => 9999,
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      const bottom = Number(this.dataset.testBottom ?? 0);
      return {
        top: 0,
        bottom,
        left: 0,
        right: 0,
        width: 0,
        height: bottom,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    },
  });

  return () => {
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    if (savedHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', savedHeight);
    else delete proto.offsetHeight;
    if (savedRect) Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', savedRect);
    else delete proto.getBoundingClientRect;
  };
}

function withOverflowingContent(run: () => void) {
  const restore = installLayoutStubs();
  try {
    run();
  } finally {
    restore();
  }
}

async function withOverflowingContentAsync(run: () => Promise<void>) {
  const restore = installLayoutStubs();
  try {
    await run();
  } finally {
    restore();
  }
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PlanReviewBubble 计划正文渲染', () => {
  it('approved 态把计划交给 MarkdownRenderer,并透传 workingDir', () => {
    const { container } = render(
      <PlanReviewBubble message={planReviewMessage()} workingDir="/tmp/repo" />,
    );

    const markdown = screen.getByTestId('markdown');
    expect(screen.getByTestId('markdown-content').textContent).toBe(PLAN);
    expect(markdown.getAttribute('data-working-dir')).toBe('/tmp/repo');
    expect(container.querySelector('pre')).toBeNull();
  });

  it('把会话解析上下文透传给 MarkdownRenderer', () => {
    render(
      <PlanReviewBubble
        message={planReviewMessage()}
        workingDir="/tmp/repo"
        currentSessionId="sess-42"
        currentSessionTitle="改计划审阅气泡"
        localFileRefs={[{ name: 'spec.docx', absPath: '/tmp/repo/spec.docx' } as never]}
      />,
    );

    const markdown = screen.getByTestId('markdown');
    expect(markdown.getAttribute('data-session-id')).toBe('sess-42');
    expect(markdown.getAttribute('data-session-title')).toBe('改计划审阅气泡');
    expect(markdown.getAttribute('data-file-refs')).toBe('spec.docx');
  });

  it('expired / cancelled 态同样渲染 Markdown、同样带会话上下文', () => {
    for (const status of ['expired', 'cancelled'] as const) {
      const { unmount } = render(
        <PlanReviewBubble
          message={planReviewMessage({ planReviewStatus: status })}
          workingDir="/tmp/repo"
          currentSessionId="sess-42"
        />,
      );
      expect(screen.getByTestId('markdown-content').textContent).toBe(PLAN);
      expect(screen.getByTestId('markdown').getAttribute('data-session-id')).toBe('sess-42');
      unmount();
    }
  });

  it('内容没超过折叠高度时不折叠:不动 tab 序、不出展开按钮', () => {
    render(<PlanReviewBubble message={planReviewMessage()} workingDir="/tmp/repo" />);

    expect(collapsedBoxOf(screen.getByTestId('markdown')).hasAttribute('inert')).toBe(false);
    expect(screen.getByTestId('clipped-link').hasAttribute('tabindex')).toBe(false);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('revised 态的用户反馈保持纯文本,不当 Markdown 解析', () => {
    render(
      <PlanReviewBubble
        message={planReviewMessage({
          planReviewStatus: 'revised',
          planReviewFeedback: '# 这是我原话里的井号',
        })}
        workingDir="/tmp/repo"
      />,
    );

    expect(screen.queryByTestId('markdown')).toBeNull();
    expect(screen.getByText('# 这是我原话里的井号')).toBeTruthy();
  });

  describe('折叠态', () => {
    it('三态都把被裁控件移出 tab 序、保留可见控件、并给得出展开入口', () => {
      for (const status of ['approved', 'expired', 'cancelled'] as const) {
        withOverflowingContent(() => {
          const { unmount } = render(
            <PlanReviewBubble
              message={planReviewMessage({ planReviewStatus: status })}
              workingDir="/tmp/repo"
            />,
          );

          expect(screen.getByTestId('clipped-link').getAttribute('tabindex')).toBe('-1');
          expect(screen.getByTestId('visible-link').hasAttribute('tabindex')).toBe(false);
          expect(collapsedBoxOf(screen.getByTestId('markdown')).hasAttribute('inert')).toBe(false);
          expect(screen.getByRole('button', { name: /showFull/ }).getAttribute('aria-expanded'))
            .toBe('false');
          unmount();
        });
      }
    });

    it('展开后把被裁控件还原回 tab 序', () => {
      withOverflowingContent(() => {
        render(<PlanReviewBubble message={planReviewMessage()} workingDir="/tmp/repo" />);

        expect(screen.getByTestId('clipped-link').getAttribute('tabindex')).toBe('-1');

        fireEvent.click(screen.getByRole('button', { name: /showFull/ }));

        expect(screen.getByTestId('clipped-link').hasAttribute('tabindex')).toBe(false);
        expect(screen.getByRole('button', { name: /collapse/ }).getAttribute('aria-expanded'))
          .toBe('true');
      });
    });

    it('延迟出现的可聚焦控件也按位置同步(被裁的摘掉、可见的不动)', async () => {
      await withOverflowingContentAsync(async () => {
        render(<PlanReviewBubble message={planReviewMessage()} workingDir="/tmp/repo" />);

        const body: HTMLElement = screen.getByTestId('markdown');
        const lateClipped = document.createElement('span');
        lateClipped.setAttribute('role', 'button');
        lateClipped.setAttribute('tabindex', '0');
        lateClipped.dataset.testid = 'late-clipped-chip';
        lateClipped.dataset.testBottom = '500';

        const lateVisible = document.createElement('span');
        lateVisible.setAttribute('role', 'button');
        lateVisible.setAttribute('tabindex', '0');
        lateVisible.dataset.testid = 'late-visible-chip';
        lateVisible.dataset.testBottom = '30';

        body.append(lateClipped, lateVisible);

        await waitFor(() => {
          expect(lateClipped.getAttribute('tabindex')).toBe('-1');
        });
        expect(lateVisible.getAttribute('tabindex')).toBe('0');
      });
    });

    it('折叠态被程序化滚动(内部锚点 scrollIntoView)时自动展开并还原 tab 序', () => {
      withOverflowingContent(() => {
        render(<PlanReviewBubble message={planReviewMessage()} workingDir="/tmp/repo" />);

        expect(screen.getByRole('button', { name: /showFull/ }).getAttribute('aria-expanded'))
          .toBe('false');
        expect(screen.getByTestId('clipped-link').getAttribute('tabindex')).toBe('-1');

        const box = collapsedBoxOf(screen.getByTestId('markdown'));
        box.scrollTop = 200;
        fireEvent.scroll(box);

        expect(screen.getByRole('button', { name: /collapse/ }).getAttribute('aria-expanded'))
          .toBe('true');
        expect(screen.getByTestId('clipped-link').hasAttribute('tabindex')).toBe(false);
        expect(box.scrollTop).toBe(0);
      });
    });
  });

  it('pending 态只有等待提示,不渲染计划正文', () => {
    render(
      <PlanReviewBubble
        message={planReviewMessage({ planReviewStatus: 'pending' })}
        workingDir="/tmp/repo"
      />,
    );

    expect(screen.queryByTestId('markdown')).toBeNull();
    expect(screen.getByText('chat.planReviewBubble.pendingHint')).toBeTruthy();
  });
});
