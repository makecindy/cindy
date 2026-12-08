// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { acknowledgeGroupFailure } from '../botReadState';
import { BotGroupCapabilityNotice } from '../BotGroupCapabilityNotice';
import { BotGroupInlineFailureNote, BotGroupRuntimeFailureNotice } from '../BotGroupRuntimeFailureNotice';
import zhCN from '../../../i18n/locales/zh-CN/common.json';

vi.mock('../botReadState', () => ({ acknowledgeGroupFailure: vi.fn(async () => true) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, params?: { name?: string }) => {
  const code = key.split('.').at(-1)!;
  const values = key.includes('.capability.') ? zhCN.bots.groupChat.notice.capability
    : key.includes('.runtimeFailureReason.') ? zhCN.bots.groupChat.notice.runtimeFailureReason
    : key.includes('.runtimeFailureDiagnostic.') ? zhCN.bots.groupChat.notice.runtimeFailureDiagnostic
    : key.includes('.failureHint.') ? zhCN.bots.groupChat.failureHint
    : zhCN.bots.groupChat.notice.runtimeFailure;
  return String(values[code as keyof typeof values] ?? key).replace('{{name}}', params?.name ?? '');
} }) }));
afterEach(cleanup);

describe('group failure notice', () => {
  it('acknowledges only a visible failure in the active pane and drops queued callbacks after leaving it', async () => {
    const report = vi.mocked(acknowledgeGroupFailure);
    report.mockClear();
    let observe!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof observe) { observe = callback; }
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => { focus.mockRestore(); vi.unstubAllGlobals(); });
    const renderNotice = (groupId?: string) => <BotGroupRuntimeFailureNotice name="Nova" code="RUNTIME_TIMEOUT"
      groupId={groupId} noticeId="execution-failure:e1:2" updatedAt={300} />;
    const view = render(renderNotice('g1'));
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    expect(report).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    observe([{ isIntersecting: false, intersectionRatio: 0 }]);
    fireEvent.focus(window);
    expect(report).not.toHaveBeenCalled();
    view.container.setAttribute('aria-hidden', 'true');
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    expect(report).not.toHaveBeenCalled();
    view.container.removeAttribute('aria-hidden');
    await Promise.resolve();
    expect(report).toHaveBeenCalledExactlyOnceWith('thread:failure.g1.e1.2', 300);
    view.rerender(renderNotice());
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    expect(report).toHaveBeenCalledTimes(1);
  });

  // Unit: inline failure note must acknowledge each visible failure so sidebar red-dot clearing works after replacing standalone rows.
  // Gap: prior acknowledgement tests only exercised standalone BotGroupRuntimeFailureNotice, not BotGroupInlineFailureNote.
  // Minimal failing input: BotGroupInlineFailureNote with groupId and a valid execution failure becoming visible in a focused pane.
  it('acknowledges visible inline failure notes for sidebar red-dot clearing', async () => {
    const report = vi.mocked(acknowledgeGroupFailure).mockReset().mockResolvedValue(true);
    let observe!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof observe) { observe = callback; }
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => { focus.mockRestore(); vi.unstubAllGlobals(); });
    render(<BotGroupInlineFailureNote groupId="g1" failures={[{
      executionId: 'e9',
      epoch: 3,
      sourceMessageId: 'm1',
      botId: 'b1',
      botName: 'Nova',
      code: 'RUNTIME_TIMEOUT',
      planId: null,
      updatedAt: 450,
    }]} />);
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    await Promise.resolve();
    expect(report).toHaveBeenCalledExactlyOnceWith('thread:failure.g1.e9.3', 450);
  });

  it('explains an unclaimed attempt without claiming the computer is offline or suggesting another model', () => {
    const { container } = render(<BotGroupRuntimeFailureNotice name="A" code="RUNTIME_TIMEOUT" reason="unclaimed_timeout" />);
    expect(container.textContent).toContain('未能在等待期限内开始处理');
    expect(container.textContent).toContain('本次请求已结束');
    expect(container.textContent).toContain('伙伴的所属成员');
    expect(container.textContent).toContain('网络是否连接');
    expect(container.textContent).not.toMatch(/已离线|已关机|其他可用模型/);
  });
  it('retries a failed read on the next viewing and coalesces pending and completed writes', async () => {
    const report = vi.mocked(acknowledgeGroupFailure).mockReset().mockResolvedValue(true).mockResolvedValueOnce(false);
    let observe!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof observe) { observe = callback; }
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => { focus.mockRestore(); vi.unstubAllGlobals(); });
    const view = render(<BotGroupRuntimeFailureNotice name="Nova" code="RUNTIME_TIMEOUT"
      groupId="g1" noticeId="execution-failure:e1:2" updatedAt={300} />);
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    fireEvent.focus(window);
    expect(report).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    observe([{ isIntersecting: false, intersectionRatio: 0 }]);
    fireEvent.focus(window);
    expect(report).toHaveBeenCalledTimes(1);
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith('thread:failure.g1.e1.2', 300);
    await Promise.resolve();
    fireEvent.focus(window);
    expect(report).toHaveBeenCalledTimes(2);
    view.unmount();
    observe([{ isIntersecting: true, intersectionRatio: 1 }]);
    expect(report).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, 'future-reason'])('keeps the generic timeout for older or unknown reasons: %s', reason => {
    const { container } = render(<BotGroupRuntimeFailureNotice name="A" code="RUNTIME_TIMEOUT" reason={reason} />);
    expect(container.textContent).toContain('本次回复超时');
  });
  it('does not override another error with an inapplicable timeout reason', () => {
    const { container } = render(<BotGroupRuntimeFailureNotice name="A" code="AUTH_REQUIRED" reason="unclaimed_timeout" />);
    expect(container.textContent).toContain('重新认证');
  });
  it('shows the image failure and recovery through an image-capable model', () => {
    render(<BotGroupRuntimeFailureNotice name="m" code="IMAGE_INPUT_UNSUPPORTED" />);
    expect(screen.getByText(/当前模型不支持图片/).textContent).toContain('请切换到支持图片的模型。');
    expect(screen.getByText(/当前模型不支持图片/).textContent).not.toContain('视觉桥');
  });
  it.each([
    ['REMOTE_DEVICE_LIMIT', '设备'],
    ['REMOTE_TOTAL_LIMIT', '任务总数'],
  ])('explains %s with a recovery action', (code, reason) => {
    render(<BotGroupRuntimeFailureNotice name="Bot" code={code} />);
    const text = screen.getByText(/已达上限/).textContent;
    expect(text).toContain('Bot');
    expect(text).toContain(reason);
    expect(text).toContain('远程与分享');
  });
  it('does not render an unknown or private diagnostic as group content', () => {
    const { container } = render(<BotGroupRuntimeFailureNotice name="m" code="private-token-and-path" />);
    expect(container.textContent).toBe('');
  });
  it('explains upstream capacity and offers a retry without attributing it to request frequency', () => {
    render(<BotGroupRuntimeFailureNotice name="m" code="UPSTREAM_OVERLOADED" />);
    expect(screen.getByText(/模型服务暂时繁忙/).textContent).toContain('稍后重新发送');
    expect(screen.getByText(/模型服务暂时繁忙/).textContent).toContain('其他可用模型');
  });
  it('toggles executor-local redacted error details only when localDiagnostic is present', () => {
    render(
      <BotGroupRuntimeFailureNotice
        name="Cindy"
        code="RUNTIME_ERROR"
        diagnostic={{
          stage: 'runtime',
          httpStatus: 400,
          errorCode: 'context_length_exceeded',
          summary: 'maximum context length exceeded',
          recordedAt: 1,
        }}
      />,
    );
    expect(screen.queryByText(/maximum context length exceeded/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看错误详情' }));
    expect(screen.getByText(/maximum context length exceeded/).textContent).toContain('http=400');
    expect(screen.getByText(/maximum context length exceeded/).textContent).toContain('code=context_length_exceeded');
    fireEvent.click(screen.getByRole('button', { name: '收起错误详情' }));
    expect(screen.queryByText(/maximum context length exceeded/)).toBeNull();
  });
});

describe('group operation capability notice', () => {
  it.each([
    ['GROUP_AUTHORIZATION_REQUIRED', '群内授权已失效'],
    ['GROUP_AUTHORIZATION_UNAVAILABLE', '暂时无法核验'],
    ['ATTACHMENTS_UNAVAILABLE', '部分附件未交给'],
  ])('shows the actual reason %s with a next action', (code, reason) => {
    const { container } = render(<BotGroupCapabilityNotice name="Writer" code={code} />);
    expect(container.textContent).toContain('Writer');
    expect(container.textContent).toContain(reason);
    expect(container.textContent).not.toContain('回复失败');
  });
  it('does not expose an unknown diagnostic', () => {
    const { container } = render(<BotGroupCapabilityNotice name="Writer" code="private diagnostic" />);
    expect(container.textContent).toBe('');
  });
});
