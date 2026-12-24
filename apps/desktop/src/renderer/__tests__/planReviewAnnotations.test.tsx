// @vitest-environment jsdom

import { createElement, useMemo, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <article data-testid="plan-markdown">
      {content.split(/\n{2,}/).map((block, index) => {
        const heading = block.match(/^(#{1,3})\s+(.*)$/s);
        if (heading) {
          const Tag = `h${heading[1].length}` as 'h1' | 'h2' | 'h3';
          return (
            <Tag key={index} id={`section-${index}`}>
              {heading[2]}
            </Tag>
          );
        }
        return <p key={index}>{block}</p>;
      })}
    </article>
  ),
}));

import { PlanReviewCards } from '@/components/new-chat/PlanReviewCards';
import { PlanViewerCard } from '@/components/new-chat/PlanViewerCard';
import type { PendingPlanReview, PlanViewerState } from '@/lib/makerChatStore';

const PLAN = [
  '# Plan',
  'First paragraph text',
  'Second paragraph text',
  'Third paragraph text',
].join('\n\n');

function selectRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = window.getSelection();
  if (!selection) throw new Error('selection unavailable');
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => {
    document.dispatchEvent(new Event('selectionchange'));
  });
}

function selectElementText(element: Element) {
  const textNode = element.firstChild;
  if (!textNode) throw new Error('element has no text');
  selectRange(textNode, 0, textNode, textNode.textContent?.length ?? 0);
}

function markdownText(text: string) {
  return within(screen.getByTestId('plan-markdown')).getByText(text);
}

function selectInPreview(text: string) {
  const element = markdownText(text);
  selectElementText(element);
  fireEvent.mouseUp(element);
  return element;
}

function PlanReviewHarness({
  requestId = 'req-1',
  plan = PLAN,
  onRespond = vi.fn(),
  onCancel = vi.fn(),
}: {
  requestId?: string;
  plan?: string;
  onRespond?: (requestId: string, approved: boolean, feedback?: string) => void;
  onCancel?: (requestId: string) => void;
}) {
  const [viewerState, setViewerState] = useState<PlanViewerState>('expanded');
  const pending = useMemo<PendingPlanReview>(
    () => ({ requestId, plan, planFilePath: '/repo/plan.md' }),
    [requestId, plan],
  );
  return (
    <PlanReviewCards
      pending={pending}
      viewerState={viewerState}
      workingDir="/repo"
      lastExpandedState="expanded"
      onStateChange={setViewerState}
      onCancel={onCancel}
      onRespond={onRespond}
      onPlanContentChange={vi.fn()}
    />
  );
}

function addCommentOnText(text: string, comment: string) {
  selectInPreview(text);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.addComment' }));
  const input = screen.getByPlaceholderText('newChat.planReview.commentPlaceholder');
  fireEvent.change(input, { target: { value: comment } });
  fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.saveComment' }));
}

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.clearAllMocks();
});

describe('计划审阅逐段批注', () => {
  it('选中预览正文后显示评论入口，可添加、编辑、删除多条批注并随退回发送', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);

    selectInPreview('First paragraph text');
    const entry = screen.getByTestId('plan-selection-comment-entry');
    expect(entry.textContent).toContain('First paragraph text');

    fireEvent.click(within(entry).getByRole('button', { name: 'newChat.planReview.addComment' }));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.commentPlaceholder'), {
      target: { value: '先补测试' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.saveComment' }));

    const commentsRegion = screen.getByRole('region', {
      name: 'newChat.planReview.commentsLabel',
    });
    expect(within(commentsRegion).getByText('First paragraph text')).toBeTruthy();
    expect(within(commentsRegion).getByText('先补测试')).toBeTruthy();
    expect(screen.queryByTestId('plan-selection-comment-entry')).toBeNull();

    const secondParagraph = markdownText('Second paragraph text');
    const thirdParagraph = markdownText('Third paragraph text');
    selectRange(
      secondParagraph.firstChild!,
      0,
      thirdParagraph.firstChild!,
      thirdParagraph.textContent?.length ?? 0,
    );
    fireEvent.mouseUp(thirdParagraph);
    const crossEntry = screen.getByTestId('plan-selection-comment-entry');
    expect(crossEntry.textContent).toContain('Second paragraph text\n\nThird paragraph text');
    fireEvent.click(within(crossEntry).getByRole('button', { name: 'newChat.planReview.addComment' }));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.commentPlaceholder'), {
      target: { value: '合并这两段' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.saveComment' }));
    expect(
      within(screen.getByRole('region', { name: 'newChat.planReview.commentsLabel' })).getByText(
        '合并这两段',
      ),
    ).toBeTruthy();

    const editButtons = screen.getAllByLabelText('newChat.planReview.editComment');
    expect(editButtons).toHaveLength(2);
    fireEvent.click(editButtons[0]);
    const editInput = screen.getByLabelText('newChat.planReview.editCommentPlaceholder');
    expect((editInput as HTMLTextAreaElement).value).toBe('先补测试');
    fireEvent.change(editInput, { target: { value: '先补测试再合并' } });
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.saveComment' }));
    const updatedRegion = screen.getByRole('region', {
      name: 'newChat.planReview.commentsLabel',
    });
    expect(within(updatedRegion).getByText('先补测试再合并')).toBeTruthy();
    expect(within(updatedRegion).queryByText('先补测试')).toBeNull();

    fireEvent.click(screen.getAllByLabelText('newChat.planReview.deleteComment')[1]);
    expect(
      within(screen.getByRole('region', { name: 'newChat.planReview.commentsLabel' })).queryByText(
        '合并这两段',
      ),
    ).toBeNull();
    expect(screen.getAllByLabelText('newChat.planReview.deleteComment')).toHaveLength(1);

    fireEvent.click(screen.getByText('newChat.planReview.feedbackPlaceholder'));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.feedbackPlaceholder'), {
      target: { value: '整体再精简' },
    });
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).toHaveBeenCalledTimes(1);
    const [requestId, approved, feedback] = onRespond.mock.calls[0];
    expect(requestId).toBe('req-1');
    expect(approved).toBe(false);
    expect(feedback).toContain('> First paragraph text');
    expect(feedback).toContain('先补测试再合并');
    expect(feedback).not.toContain('合并这两段');
    expect(feedback?.endsWith('整体再精简')).toBe(true);
  });

  it('只有逐段批注没有底部反馈时也能退回并发送引用和意见', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    addCommentOnText('Second paragraph text', '这段需要拆开');

    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).toHaveBeenCalledTimes(1);
    const [requestId, approved, feedback] = onRespond.mock.calls[0];
    expect(requestId).toBe('req-1');
    expect(approved).toBe(false);
    expect(feedback).toContain('> Second paragraph text');
    expect(feedback).toContain('这段需要拆开');
  });

  it('无评论时保持原有整体反馈发送行为', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    fireEvent.click(screen.getByText('newChat.planReview.feedbackPlaceholder'));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.feedbackPlaceholder'), {
      target: { value: ' 原样反馈 ' },
    });
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));
    expect(onRespond).toHaveBeenCalledWith('req-1', false, '原样反馈');
  });

  it('编辑批注未保存时直接发送反馈会提交当前编辑的新意见', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    addCommentOnText('First paragraph text', '旧意见');

    fireEvent.click(screen.getByLabelText('newChat.planReview.editComment'));
    fireEvent.change(screen.getByLabelText('newChat.planReview.editCommentPlaceholder'), {
      target: { value: '新意见' },
    });
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).toHaveBeenCalledTimes(1);
    const [requestId, approved, feedback] = onRespond.mock.calls[0];
    expect(requestId).toBe('req-1');
    expect(approved).toBe(false);
    expect(feedback).toContain('新意见');
    expect(feedback).not.toContain('旧意见');
  });

  it('新建批注未保存时直接发送反馈会带上当前草稿', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    selectInPreview('Second paragraph text');
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.addComment' }));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.commentPlaceholder'), {
      target: { value: '待保存的意见' },
    });
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).toHaveBeenCalledTimes(1);
    const [, approved, feedback] = onRespond.mock.calls[0];
    expect(approved).toBe(false);
    expect(feedback).toContain('> Second paragraph text');
    expect(feedback).toContain('待保存的意见');
  });

  it('编辑批注被清空时拦截发送并回到编辑框，不静默发送旧意见', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    addCommentOnText('First paragraph text', '旧意见');

    fireEvent.click(screen.getByLabelText('newChat.planReview.editComment'));
    const editInput = screen.getByLabelText(
      'newChat.planReview.editCommentPlaceholder',
    ) as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByLabelText('newChat.planReview.editCommentPlaceholder')).toBe(editInput);
    expect(editInput.value).toBe('   ');
    expect(document.activeElement).toBe(editInput);

    fireEvent.change(editInput, { target: { value: '新意见' } });
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond.mock.calls[0][2]).toContain('新意见');
  });

  it('最小化并恢复后保留未保存的新批注草稿并可直接发送', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    selectInPreview('First paragraph text');
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.addComment' }));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.commentPlaceholder'), {
      target: { value: '待保存的意见' },
    });

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.minimize'));
    expect(screen.queryByPlaceholderText('newChat.planReview.commentPlaceholder')).toBeNull();
    fireEvent.click(screen.getByLabelText('newChat.planReview.restoreAria'));

    const restored = screen.getByPlaceholderText(
      'newChat.planReview.commentPlaceholder',
    ) as HTMLTextAreaElement;
    expect(restored.value).toBe('待保存的意见');

    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));
    expect(onRespond).toHaveBeenCalledTimes(1);
    const feedback = onRespond.mock.calls[0][2] as string;
    expect(feedback).toContain('> First paragraph text');
    expect(feedback).toContain('待保存的意见');
  });

  it('进入计划编辑模式再退出时保留未保存的批注编辑', () => {
    render(<PlanReviewHarness />);
    addCommentOnText('First paragraph text', '原批注');
    fireEvent.click(screen.getByLabelText('newChat.planReview.editComment'));
    fireEvent.change(screen.getByLabelText('newChat.planReview.editCommentPlaceholder'), {
      target: { value: '修改中的意见' },
    });

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.edit'));
    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.exitEdit'));

    const editInput = screen.getByLabelText(
      'newChat.planReview.editCommentPlaceholder',
    ) as HTMLTextAreaElement;
    expect(editInput.value).toBe('修改中的意见');
  });

  it('在计划编辑模式下发送反馈仍会提交未保存的批注编辑', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    addCommentOnText('First paragraph text', '原批注');
    fireEvent.click(screen.getByLabelText('newChat.planReview.editComment'));
    fireEvent.change(screen.getByLabelText('newChat.planReview.editCommentPlaceholder'), {
      target: { value: '修改中的意见' },
    });

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.edit'));
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).toHaveBeenCalledTimes(1);
    const [, approved, feedback] = onRespond.mock.calls[0];
    expect(approved).toBe(false);
    expect(feedback).toContain('修改中的意见');
    expect(feedback).not.toContain('原批注');
  });

  it('从最小化恢复后编辑批注被清空时同样拦截发送并恢复预览', () => {
    const onRespond = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} />);
    addCommentOnText('First paragraph text', '旧意见');
    fireEvent.click(screen.getByLabelText('newChat.planReview.editComment'));
    fireEvent.change(screen.getByLabelText('newChat.planReview.editCommentPlaceholder'), {
      target: { value: '' },
    });

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.minimize'));
    fireEvent.click(screen.getByLabelText('newChat.planReview.submitFeedbackAria'));

    expect(onRespond).not.toHaveBeenCalled();
    const editInput = screen.getByLabelText(
      'newChat.planReview.editCommentPlaceholder',
    ) as HTMLTextAreaElement;
    expect(editInput.value).toBe('');
    expect(document.activeElement).toBe(editInput);
  });

  it('纯选区进入最小化后恢复不会重新出现评论入口', () => {
    render(<PlanReviewHarness />);
    selectInPreview('First paragraph text');
    expect(screen.getByTestId('plan-selection-comment-entry')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.minimize'));
    fireEvent.click(screen.getByLabelText('newChat.planReview.restoreAria'));

    expect(screen.queryByTestId('plan-selection-comment-entry')).toBeNull();
  });

  it('切换半高、最小化并恢复不丢批注', () => {
    render(<PlanReviewHarness />);
    addCommentOnText('First paragraph text', '保留这条批注');
    expect(screen.getByText('保留这条批注')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.minimize'));
    expect(screen.queryByText('保留这条批注')).toBeNull();
    fireEvent.click(screen.getByLabelText('newChat.planReview.restoreAria'));
    expect(screen.getByText('保留这条批注')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.collapseHalf'));
    expect(screen.getByText('保留这条批注')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.expand'));
    expect(screen.getByText('保留这条批注')).toBeTruthy();
  });

  it('取消计划与 requestId 变化都会清理批注', () => {
    const onCancel = vi.fn();
    const { rerender } = render(<PlanReviewHarness onCancel={onCancel} />);
    addCommentOnText('First paragraph text', '取消后不应保留');
    fireEvent.click(screen.getByLabelText('newChat.planReview.cancel (Esc)'));
    expect(onCancel).toHaveBeenCalledWith('req-1');
    expect(screen.queryByText('取消后不应保留')).toBeNull();

    addCommentOnText('Second paragraph text', '切换请求后不应保留');
    expect(screen.getByText('切换请求后不应保留')).toBeTruthy();
    rerender(<PlanReviewHarness requestId="req-2" onCancel={onCancel} />);
    expect(screen.queryByText('切换请求后不应保留')).toBeNull();
  });

  it('编辑态与大纲选区不产生评论入口，切换编辑态会收起已选入口', () => {
    render(<PlanReviewHarness />);

    selectElementText(screen.getByText('newChat.planReview.outlineLabel'));
    expect(screen.queryByTestId('plan-selection-comment-entry')).toBeNull();

    selectInPreview('First paragraph text');
    expect(screen.getByTestId('plan-selection-comment-entry')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('newChat.planReview.toolbar.edit'));
    expect(screen.queryByTestId('plan-selection-comment-entry')).toBeNull();
    const editor = screen.getByRole('textbox', { name: 'newChat.planReview.toolbar.edit' });
    (editor as HTMLTextAreaElement).focus();
    (editor as HTMLTextAreaElement).setSelectionRange(0, 3);
    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(screen.queryByTestId('plan-selection-comment-entry')).toBeNull();
  });

  it('聚焦选区引用时回车和 Escape 不会批准或取消计划', () => {
    const onRespond = vi.fn();
    const onCancel = vi.fn();
    render(<PlanReviewHarness onRespond={onRespond} onCancel={onCancel} />);

    selectInPreview('First paragraph text');
    const entry = screen.getByTestId('plan-selection-comment-entry');
    const quote = within(entry).getByRole('blockquote');
    quote.focus();
    expect(document.activeElement).toBe(quote);

    fireEvent.keyDown(quote, { key: 'Enter' });
    fireEvent.keyDown(quote, { key: 'Escape' });

    expect(onRespond).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('plan-selection-comment-entry')).toBe(entry);
  });

  it('半高预览中可用键盘聚焦多行引用并保存完整批注', () => {
    const quote = Array.from({ length: 30 }, (_, index) => String(index + 1)).join('\n');
    render(
      <PlanViewerCard
        pending={{ requestId: 'multiline', plan: quote, planFilePath: '/repo/plan.md' }}
        viewerState="half"
        workingDir="/repo"
        lastExpandedState="half"
        onStateChange={vi.fn()}
      />,
    );
    const paragraph = within(screen.getByTestId('plan-markdown')).getByRole('paragraph');
    selectElementText(paragraph);

    const entry = screen.getByTestId('plan-selection-comment-entry');
    const quotePreview = within(entry).getByRole('blockquote');
    expect(quotePreview.tabIndex).toBe(0);
    quotePreview.focus();
    expect(document.activeElement).toBe(quotePreview);

    fireEvent.click(within(entry).getByRole('button', { name: 'newChat.planReview.addComment' }));
    fireEvent.change(within(entry).getByRole('textbox'), { target: { value: '检查每一行' } });
    fireEvent.click(within(entry).getByRole('button', { name: 'newChat.planReview.saveComment' }));

    const comments = screen.getByRole('region', { name: 'newChat.planReview.commentsLabel' });
    expect(within(comments).getByRole('blockquote').textContent).toBe(quote);
    expect(within(comments).getByText('检查每一行')).toBeTruthy();
  });

  it('过长的选区片段按稳定规则截断', () => {
    const longPlan = `${'甲'.repeat(450)}乙`;
    render(
      createElement(PlanViewerCard, {
        pending: { requestId: 'long', plan: longPlan, planFilePath: '/repo/plan.md' },
        viewerState: 'expanded',
        workingDir: '/repo',
        lastExpandedState: 'expanded',
        onStateChange: vi.fn(),
      }),
    );
    selectInPreview(longPlan);
    const entry = screen.getByTestId('plan-selection-comment-entry');
    const quote = entry.querySelector('blockquote')?.textContent ?? '';
    expect(quote).toBe(`${'甲'.repeat(400)}…`);
  });
});
