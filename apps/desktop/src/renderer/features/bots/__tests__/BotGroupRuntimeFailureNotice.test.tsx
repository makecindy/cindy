// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotGroupCapabilityNotice } from '../BotGroupCapabilityNotice';
import { BotGroupInlineFailureNote, BotGroupRuntimeFailureNotice } from '../BotGroupRuntimeFailureNotice';
import zhCN from '../../../i18n/locales/zh-CN/common.json';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, params?: { name?: string }) => {
  const code = key.split('.').at(-1)!;
  const values = key.includes('.capability.') ? zhCN.bots.groupChat.notice.capability
    : key.includes('.effortRecovery.') ? zhCN.bots.groupChat.notice.effortRecovery
    : key.includes('.runtimeFailureReason.') ? zhCN.bots.groupChat.notice.runtimeFailureReason
    : key.includes('.runtimeFailureDiagnostic.') ? zhCN.bots.groupChat.notice.runtimeFailureDiagnostic
    : key.includes('.errorBanner.') ? zhCN.chat.errorBanner
    : key.includes('.failureHint.') ? zhCN.bots.groupChat.failureHint
    : zhCN.bots.groupChat.notice.runtimeFailure;
  return String(values[code as keyof typeof values] ?? key).replace('{{name}}', params?.name ?? '');
} }) }));
afterEach(cleanup);

describe('group failure notice', () => {
  it('renders inline failure note and reveals failure details in popover on click', () => {
    render(<BotGroupInlineFailureNote members={[]} failures={[{
      executionId: 'e9',
      epoch: 3,
      sourceMessageId: 'm1',
      botId: 'b1',
      botName: 'Nova',
      code: 'RUNTIME_TIMEOUT',
      planId: null,
      updatedAt: 450,
    }]} />);
    const trigger = screen.getByTestId('bot-group-inline-failure');
    expect(trigger.textContent).toContain('Nova');
    fireEvent.click(trigger);
    expect(screen.getByTestId('bot-group-inline-failure-popover').textContent).toContain('回复超时');
  });

  it.each([
    ['BOT_EFFORT_UNSUPPORTED', '伙伴设置'],
    ['GROUP_BOT_EFFORT_UNSUPPORTED', '本群运行设置'],
  ])('directs only the owned member to the setting that rejected %s', (errorCode, target) => {
    const member = { botId: 'b1', name: 'Nova', actorKind: 'bot' as const, isOwned: true, avatar: '', avatarColor: 'gray', status: 'active' as const };
    const diagnostic = { stage: 'dispatch' as const, summary: 'Unsupported effort', errorCode, recordedAt: 1 };
    render(<BotGroupInlineFailureNote members={[member]} failures={[{
      executionId: 'e1', epoch: 1, sourceMessageId: 'm1', botId: 'b1', botName: member.name,
      code: 'RUNTIME_ERROR', planId: null, localDiagnostic: diagnostic,
    }]} />);
    const trigger = screen.getByTestId('bot-group-inline-failure');
    expect(trigger.textContent).toContain('推理强度');
    fireEvent.click(trigger);
    expect(screen.getByTestId('bot-group-inline-failure-popover').textContent).toContain(target);
    const { container, rerender } = render(<BotGroupRuntimeFailureNotice name={member.name} member={member} code="RUNTIME_ERROR" diagnostic={diagnostic} />);
    expect(container.textContent).toContain(target);
    rerender(<BotGroupRuntimeFailureNotice name={member.name} member={{ ...member, isOwned: false }} code="RUNTIME_ERROR" diagnostic={diagnostic} />);
    expect(container.textContent).not.toContain(target);
    rerender(<BotGroupRuntimeFailureNotice name={member.name} member={member} code="RUNTIME_ERROR" diagnostic={{ ...diagnostic, stage: 'runtime' }} />);
    expect(container.textContent).not.toContain(target);
  });

  it('uses defined semantic surface and border tokens inside the inline failure details popover', () => {
    render(<BotGroupInlineFailureNote members={[]} failures={[
      {
        executionId: 'e1',
        epoch: 1,
        sourceMessageId: 'm1',
        botId: 'b1',
        botName: 'Nova',
        code: 'RUNTIME_ERROR',
        planId: null,
        updatedAt: 450,
        localDiagnostic: {
          stage: 'runtime',
          httpStatus: 502,
          errorCode: 'bad_gateway',
          summary: 'upstream bad gateway',
          recordedAt: 1,
        },
      },
      {
        executionId: 'e2',
        epoch: 1,
        sourceMessageId: 'm1',
        botId: 'b2',
        botName: 'Aster',
        code: 'RUNTIME_TIMEOUT',
        planId: null,
        updatedAt: 460,
      },
    ]} />);
    fireEvent.click(screen.getByTestId('bot-group-inline-failure'));
    const popover = screen.getByTestId('bot-group-inline-failure-popover');
    const diagnostic = screen.getByTestId('bot-group-failure-diagnostic');
    expect(diagnostic.className).toContain('border-[var(--border-default)]');
    expect(diagnostic.className).toContain('bg-[var(--surface)]');
    expect(popover.innerHTML).not.toContain('--border-subtle');
    expect(popover.innerHTML).not.toContain('--surface-secondary');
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
