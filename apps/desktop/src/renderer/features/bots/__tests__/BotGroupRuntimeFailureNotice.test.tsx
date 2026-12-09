// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    : key.includes('.errorBanner.') ? zhCN.chat.errorBanner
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
    render(<BotGroupInlineFailureNote members={[]} groupId="g1" failures={[{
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

  it('explains an unclaimed attempt in an error notice card without claiming offline or suggesting another model', () => {
    render(<BotGroupRuntimeFailureNotice name="A" code="RUNTIME_TIMEOUT" reason="unclaimed_timeout" />);
    const card = screen.getByRole('alert');
    expect(card.getAttribute('data-notice-tone')).toBe('error');
    expect(card.textContent).toContain('未能在等待期限内开始处理');
    expect(card.textContent).toContain('这次请求已结束');
    expect(card.textContent).toContain('伙伴的所属成员');
    expect(card.textContent).toContain('网络是否连接');
    expect(card.textContent).not.toMatch(/已离线|已关机|其他可用模型/);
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
    expect(container.textContent).toContain('回复超时');
  });
  it('does not override another error with an inapplicable timeout reason', () => {
    const { container } = render(<BotGroupRuntimeFailureNotice name="A" code="AUTH_REQUIRED" reason="unclaimed_timeout" />);
    expect(container.textContent).toContain('重新认证');
  });
  it('shows the image failure summary and recovery advice in separate tiers', () => {
    render(<BotGroupRuntimeFailureNotice name="m" code="IMAGE_INPUT_UNSUPPORTED" />);
    const card = screen.getByRole('alert');
    expect(card.textContent).toContain('当前模型不支持图片');
    expect(card.textContent).toContain('请切换到支持图片的模型后再试');
    expect(card.textContent).not.toContain('视觉桥');
  });
  it.each([
    ['REMOTE_DEVICE_LIMIT', '设备'],
    ['REMOTE_TOTAL_LIMIT', '任务总数'],
  ])('explains %s with a recovery action', (code, reason) => {
    render(<BotGroupRuntimeFailureNotice name="Bot" code={code} />);
    const text = screen.getByRole('alert').textContent ?? '';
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
    const text = screen.getByRole('alert').textContent ?? '';
    expect(text).toContain('模型服务暂时繁忙');
    expect(text).toContain('稍后重新发送');
    expect(text).toContain('其他可用模型');
  });
  it('toggles and copies executor-local redacted error details only when localDiagnostic is present', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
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
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining('maximum context length exceeded')));
    expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起错误详情' }));
    expect(screen.queryByText(/maximum context length exceeded/)).toBeNull();
  });
});

describe('group operation capability notice', () => {
  it.each([
    ['GROUP_AUTHORIZATION_REQUIRED', '群内授权已失效'],
    ['GROUP_AUTHORIZATION_UNAVAILABLE', '暂时无法核验'],
    ['ATTACHMENTS_UNAVAILABLE', '部分附件未交给'],
  ])('shows the actual reason %s in a warning notice card without red error tone', (code, reason) => {
    render(<BotGroupCapabilityNotice name="Writer" code={code} />);
    const card = screen.getByRole('status');
    expect(card.getAttribute('data-notice-tone')).toBe('warning');
    expect(card.textContent).toContain('Writer');
    expect(card.textContent).toContain(reason);
    expect(card.textContent).not.toContain('回复失败');
  });
  it('does not expose an unknown diagnostic', () => {
    const { container } = render(<BotGroupCapabilityNotice name="Writer" code="private diagnostic" />);
    expect(container.textContent).toBe('');
  });
});
