// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}(${JSON.stringify(vars)})` : key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBots: () => [] }));
vi.mock('@/features/bots/BotCollaborationCard', () => ({
  BotSessionTaskCard: () => null,
  BotSessionTaskMessageTrace: () => null,
}));
vi.mock('@/features/bots/BotSessionTaskResultCard', () => ({
  BotSessionTaskResultCard: () => null,
}));

vi.mock('@/features/learn/LearnStatusCard', () => ({
  LearnStatusCard: () => null,
}));

vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: () => null,
}));

import { SystemCard } from '@/components/chat/SystemCard';
import { foldAutoResumedErrors } from '@/lib/autoResumePresentation';

afterEach(() => {
  cleanup();
});

describe('SystemCard 压缩分隔条', () => {
  it.each([
    { name: '前后都已知', data: { trigger: 'auto', preTokens: 486_723, postTokens: 45_177 },
      stats: 'chat.systemCard.compact.tokensBeforeAfter({"before":"486.7k","after":"45.2k"})' },
    { name: '只知道压缩前', data: { trigger: 'auto', preTokens: 486_723 }, stats: null },
    { name: 'Codex 报 0', data: { trigger: 'auto', preTokens: 0, postTokens: 0, durationMs: 0 }, stats: null },
    { name: '压缩后没有变小', data: { trigger: 'manual', preTokens: 10_289, postTokens: 11_816 }, stats: null },
  ])('$name', ({ data, stats }) => {
    render(<SystemCard cardType="compact" data={data} />);
    const separator = screen.getByRole('separator', { name: 'chat.systemCard.compact.aria' });
    expect(separator.textContent).toContain(
      data.trigger === 'manual' ? 'chat.systemCard.compact.manual' : 'chat.systemCard.compact.auto',
    );
    if (stats) expect(separator.textContent).toContain(stats);
    else expect(separator.textContent).not.toMatch(/tokens|·/);
  });
});

describe('SystemCard auto-resume 行', () => {
  it('无中断信息(silent-stop) → 保持分隔条形态,且用它**自己**的文案 key', () => {
    render(<SystemCard cardType="auto-resume" data={{}} />);
    expect(screen.getByRole('separator')).toBeTruthy();
    expect(screen.getByText('chat.systemCard.autoResumeSeparator.label')).toBeTruthy();
    for (const reconnectKey of [
      'chat.systemCard.autoResume.label',
      'chat.systemCard.autoResume.labelNeutral',
      'chat.systemCard.autoResume.labelFailed',
    ]) {
      expect(
        screen.queryByText(reconnectKey),
        `${reconnectKey} 属于重连行,不该出现在分隔条上`,
      ).toBeNull();
    }
  });

  it('带中断信息 + outcome=failed → 三态活动行显示「重新连接未成功」', () => {
    render(
      <SystemCard
        cardType="auto-resume"
        data={{
          error: 'API Error: Connection closed mid-response.',
          attempt: 2,
          maxAttempts: 5,
          sessionTotal: 3,
          outcome: 'failed',
        }}
      />,
    );
    expect(screen.getByText('chat.systemCard.autoResume.labelFailed')).toBeTruthy();
    expect(screen.queryByRole('separator')).toBeNull();
  });

  it.each([
    { reason: undefined, label: 'chat.systemCard.autoResumePending.labelWithProgress' },
    { reason: 'codex_reconnect_stalled', label: 'chat.systemCard.autoResumePending.continuingWithProgress' },
  ])('未回填 + 正在飞 → 显示当前重连或续跑次数 ($reason)', ({ reason, label }) => {
    render(
      <SystemCard
        cardType="auto-resume"
        data={{ reason, error: 'Connection timed out.', attempt: 1, maxAttempts: 5 }}
        autoResumeInFlight
      />,
    );
    expect(
      screen.getByText(
        `${label}({"attempt":1,"total":5})`,
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText('chat.systemCard.autoResume.labelNeutral'),
      '正在飞的时候不该显示中性静态文案',
    ).toBeNull();
  });

  it('供应商组换电脑进行中 → 「正在换一台电脑继续」,不带先不呈现的原始错误', () => {
    render(
      <SystemCard
        cardType="auto-resume-pending"
        data={{
          error: "You've hit your session limit",
          attempt: 0,
          maxAttempts: 0,
          sessionTotal: 0,
          groupSwitchPending: { cause: 'usage-limit' },
        }}
      />,
    );
    expect(screen.getByText('chat.systemCard.autoResumePending.groupSwitch')).toBeTruthy();
    expect(screen.queryByText(/session limit/)).toBeNull();
    expect(screen.queryByText('chat.systemCard.autoResumePending.label')).toBeNull();
  });

  it('供应商组等回原电脑后在原电脑继续 → 「已重新连上 {电脑}，继续运行」,读不到名称时不写电脑名', () => {
    const { unmount } = render(
      <SystemCard
        cardType="auto-resume"
        data={{
          reason: 'usage-limit-reset',
          attempt: 1,
          maxAttempts: 1,
          sessionTotal: 0,
          agentReconnect: { computer: 'Mac mini' },
        }}
      />,
    );
    expect(
      screen.getByText('chat.systemCard.autoResume.agentReconnect.named({"computer":"Mac mini"})'),
    ).toBeTruthy();
    unmount();
    render(
      <SystemCard
        cardType="auto-resume"
        data={{ reason: 'usage-limit-reset', attempt: 1, maxAttempts: 1, sessionTotal: 0, agentReconnect: {} }}
      />,
    );
    expect(screen.getByText('chat.systemCard.autoResume.agentReconnect.unnamed')).toBeTruthy();
  });

  it('已回填时 inFlight 不参与:终态优先,仍定格 ✓ / ✗', () => {
    render(
      <SystemCard
        cardType="auto-resume"
        data={{ error: 'boom', attempt: 2, maxAttempts: 5, outcome: 'succeeded' }}
        autoResumeInFlight
      />,
    );
    expect(screen.getByText('chat.systemCard.autoResume.label')).toBeTruthy();
    expect(
      screen.queryByText(
        'chat.systemCard.autoResumePending.labelWithProgress({"attempt":2,"total":5})',
      ),
    ).toBeNull();
  });

  it('带中断信息但 outcome 未回填 → 中性文案(落库记录永不显示"进行中",不变量 I6)', () => {
    render(
      <SystemCard
        cardType="auto-resume"
        data={{ error: 'socket hang up', attempt: 1, maxAttempts: 5 }}
      />,
    );
    expect(screen.getByText('chat.systemCard.autoResume.labelNeutral')).toBeTruthy();
  });

  it('四个 locale 里分隔条文案与重连文案是两条独立的 key(值不得相同)', () => {
    const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
    for (const locale of locales) {
      const raw = readFileSync(
        resolve(__dirname, '..', 'i18n', 'locales', locale, 'common.json'),
        'utf8',
      );
      const card = JSON.parse(raw).chat.systemCard;
      const separator = card.autoResumeSeparator?.label;
      const reconnected = card.autoResume?.label;
      expect(typeof separator, `${locale}: 分隔条缺少自己的文案`).toBe('string');
      expect(separator.length, `${locale}: 分隔条文案为空`).toBeGreaterThan(0);
      expect(separator, `${locale}: 分隔条不能复用重连成功态文案`).not.toBe(reconnected);
    }
  });

  it('活动行不设 aria-label:无障碍名要包含中断原因摘要', () => {
    render(
      <SystemCard
        cardType="auto-resume"
        data={{
          error: 'API Error: 502 upstream unreachable',
          attempt: 1,
          maxAttempts: 5,
          outcome: 'succeeded',
        }}
      />,
    );
    const button = screen.getByRole('button');
    expect(button.className.split(/\s+/)).toContain('group');
    expect(button.getAttribute('aria-label')).toBeNull();
    expect(button.textContent).toContain('chat.systemCard.autoResume.label');
    expect(button.textContent).toContain('502 upstream unreachable');
  });

  it('仅有 outcome 时仍保留 18px 三角槽,不画三角,也不挂 group', () => {
    render(<SystemCard cardType="auto-resume" data={{ outcome: 'succeeded' }} />);
    const button = screen.getByRole('button');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.className.split(/\s+/)).not.toContain('group');
    const slot = button.lastElementChild;
    expect(slot?.className).toContain('w-[18px]');
    expect(slot?.className).toContain('h-[18px]');
    expect(slot?.className).toContain('ml-auto');
    expect(slot?.querySelector('svg')).toBeNull();
  });
});

describe('SystemCard 自动续跑行按中断原因写', () => {
  const recovered = (data: Record<string, unknown>) => ({
    reason: 'network-recovery',
    attempt: 1,
    maxAttempts: 3,
    sessionTotal: 0,
    outcome: 'succeeded',
    ...data,
  });
  const labelWithAttempt = (key: string) =>
    `chat.systemCard.autoResume.labelWithAttempt(${JSON.stringify({ label: key, attempt: 1, total: 3 })})`;

  it.each([
    {
      name: '上游在回复中途断流',
      data: { interruptionReason: 'upstream-stream-interrupted', error: 'The request failed during streaming.' },
      key: 'chat.systemCard.autoResume.labelStreamInterrupted',
    },
    {
      name: '旧记录没有原因码时按原始报错认出断流',
      data: { error: 'stream disconnected before completion: stream closed before response.completed' },
      key: 'chat.systemCard.autoResume.labelStreamInterrupted',
    },
    {
      name: 'Claude Code 旧记录保留中途断流原因',
      data: { error: 'API Error: Server error mid-response. The response above may be incomplete.' },
      key: 'chat.systemCard.autoResume.labelStreamInterrupted',
    },
    {
      name: '长时间没有回复',
      data: { interruptionReason: 'upstream_response_idle_timeout', error: 'No response from upstream' },
      key: 'chat.systemCard.autoResume.labelNoResponse',
    },
    {
      name: '服务端出错',
      data: { interruptionReason: 'upstream-server-error', error: 'Internal server error' },
      key: 'chat.systemCard.autoResume.labelServerError',
    },
    {
      name: '网络确实断过',
      data: { error: 'TypeError: fetch failed' },
      key: 'chat.systemCard.autoResume.labelNetworkRecovered',
    },
  ])('$name', ({ data, key }) => {
    render(<SystemCard cardType="auto-resume" data={recovered(data)} />);
    const row = screen.getByRole('button');
    expect(row.textContent).toBe(labelWithAttempt(key));
  });

  it.each([
    'OpenAI Responses stream ended before a terminal response event',
    'API Error: upstream stream error: terminated',
    'upstream stream error: socket reset',
    'upstream SSE stream ended before a terminal marker',
    'API Error: [upstream_stream_error] upstream SSE stream ended before a terminal marker',
    'stream disconnected before completion: upstream SSE stream ended before a terminal marker',
    'stream disconnected before completion: upstream stream error: terminated',
  ])('无原因码的断流报错并入续跑行后仍显示回复中途中断：%s', (content) => {
    const [row] = foldAutoResumedErrors([
      { clientId: 'error', role: 'error', content, isStreaming: false },
      { clientId: 'resume', role: 'user', content: '', isStreaming: false,
        systemCardType: 'auto-resume', systemCardData: recovered({}) },
    ]);
    render(<SystemCard cardType="auto-resume" data={row?.systemCardData} />);
    const button = screen.getByRole('button', { expanded: false });
    expect(button.textContent).toBe(labelWithAttempt('chat.systemCard.autoResume.labelStreamInterrupted'));
    fireEvent.click(button);
    expect(screen.getByText(content)).toBeTruthy();
  });

  it.each([
    { cardType: 'auto-resume-pending', role: 'assistant', reason: 'upstream-stream-interrupted',
      label: 'chat.systemCard.autoResumePending.labelWithProgress({"attempt":1,"total":3})' },
    { cardType: 'auto-resume', role: 'user', reason: undefined,
      label: 'chat.systemCard.autoResume.labelNeutral' },
  ] as const)('$cardType 并入的报错只在展开后可见', ({ cardType, role, reason, label }) => {
    const error = 'The request failed during streaming.';
    const [continuation] = foldAutoResumedErrors([
      { clientId: 'error', role: 'error', content: error, isStreaming: false, errorReason: reason },
      { clientId: 'resume', role, content: '', isStreaming: false, systemCardType: cardType,
        systemCardData: { attempt: 1, maxAttempts: 3 } },
    ]);
    const onDiagnoseError = vi.fn();
    render(<SystemCard cardType={cardType} data={continuation?.systemCardData} onDiagnoseError={onDiagnoseError} />);

    const row = screen.getByRole('button', { expanded: false });
    expect(row.textContent).toBe(label);
    fireEvent.click(row);
    expect(screen.getByText(error)).toBeTruthy();
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(onDiagnoseError).toHaveBeenCalledWith({ message: label, details: error, reason });
  });

  it('展开后给出脱敏的原始报错和诊断入口，诊断带上中断原因', () => {
    const onDiagnoseError = vi.fn();
    render(
      <SystemCard
        cardType="auto-resume"
        data={recovered({
          interruptionReason: 'upstream-stream-interrupted',
          error: 'The request failed during streaming. Authorization: Bearer sk-live-abcdef123456',
        })}
        onDiagnoseError={onDiagnoseError}
      />,
    );
    expect(screen.queryByText('chat.errorBanner.diagnose')).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    const detail = screen.getByText(/The request failed during streaming\./);
    expect(detail.textContent).not.toContain('sk-live-abcdef123456');
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(onDiagnoseError).toHaveBeenCalledWith({
      message: labelWithAttempt('chat.systemCard.autoResume.labelStreamInterrupted'),
      details: detail.textContent,
      reason: 'upstream-stream-interrupted',
    });
  });
});

describe('成功切机后的来源错误展示', () => {
  const sourceError = '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection. Choose another available model and retry.';
  const switchedRow = (outcome: 'succeeded' | 'failed') => ({
    clientId: 'switch-resume',
    role: 'user' as const,
    content: '',
    isStreaming: false,
    systemCardType: 'auto-resume' as const,
    systemCardData: {
      agentSwitch: { from: 'local', to: 'remote', cause: 'unavailable' },
      error: sourceError,
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 1,
      outcome,
    },
  });

  it.each(['succeeded', 'failed'] as const)(
    'keeps the switch status (%s) without the previous device error suffix or diagnosis',
    (outcome) => {
      const [row] = foldAutoResumedErrors([switchedRow(outcome)]);
      const onDiagnoseError = vi.fn();
      render(
        <SystemCard
          cardType="auto-resume"
          data={row?.systemCardData}
          onDiagnoseError={onDiagnoseError}
        />,
      );

      const status = screen.getByRole('button');
      expect(status.textContent).toContain('local');
      expect(status.textContent).toContain('remote');
      expect(status.textContent).not.toContain('[MODEL_SELECTION_UNAVAILABLE]');
      fireEvent.click(status);
      expect(document.body.textContent).not.toContain(sourceError);
      expect(screen.queryByText('chat.systemCard.autoResume.detail.reason')).toBeNull();
      expect(screen.queryByText('chat.errorBanner.diagnose')).toBeNull();
      expect(screen.getByText(/chat\.systemCard\.autoResume\.detail\.attempt/)).toBeTruthy();
      expect(onDiagnoseError).not.toHaveBeenCalled();
    },
  );

  it('does not fold an earlier source error back into the recovered switch row', () => {
    const folded = foldAutoResumedErrors([
      { clientId: 'source-error', role: 'error', content: sourceError, isStreaming: false },
      switchedRow('succeeded'),
    ]);
    const [row] = folded;
    const onDiagnoseError = vi.fn();
    render(
      <SystemCard
        cardType="auto-resume"
        data={row?.systemCardData}
        onDiagnoseError={onDiagnoseError}
      />,
    );

    expect(folded).toHaveLength(1);
    expect(row?.clientId).toBe('switch-resume');
    expect(screen.getByRole('button').textContent).not.toContain('[MODEL_SELECTION_UNAVAILABLE]');
    fireEvent.click(screen.getByRole('button'));
    expect(document.body.textContent).not.toContain(sourceError);
    expect(screen.queryByText('chat.systemCard.autoResume.detail.reason')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.diagnose')).toBeNull();
    expect(onDiagnoseError).not.toHaveBeenCalled();
  });

  it('keeps a real failure that arrives after the recovered switch row', () => {
    const targetError = '403 Forbidden: This model is not available for this remote task.';
    const folded = foldAutoResumedErrors([
      { clientId: 'source-error', role: 'error', content: sourceError, isStreaming: false },
      switchedRow('succeeded'),
      { clientId: 'target-error', role: 'error', content: targetError, isStreaming: false },
    ]);

    expect(folded.map((message) => message.clientId)).toEqual(['switch-resume', 'target-error']);
    expect(folded[1]?.content).toBe(targetError);
  });

  it('hides the source error on a live switch row while keeping switch status visible', () => {
    render(
      <SystemCard
        cardType="auto-resume-pending"
        data={{
          agentSwitch: { from: 'local', to: 'remote', cause: 'unavailable' },
          error: sourceError,
          attempt: 1,
          maxAttempts: 3,
          sessionTotal: 1,
        }}
      />,
    );

    const status = screen.getByRole('button');
    expect(status.textContent).toContain('local');
    expect(status.textContent).toContain('remote');
    expect(status.textContent).not.toContain('[MODEL_SELECTION_UNAVAILABLE]');
  });

  it('keeps the actionable interruption detail while the source failure is not yet recovered', () => {
    const onDiagnoseError = vi.fn();
    render(
      <SystemCard
        cardType="auto-resume-pending"
        data={{
          error: sourceError,
          recoveryAction: 'switch-source',
          attempt: 1,
          maxAttempts: 3,
          sessionTotal: 1,
        }}
        onDiagnoseError={onDiagnoseError}
      />,
    );

    const status = screen.getByRole('button');
    expect(status.textContent).not.toContain('[MODEL_SELECTION_UNAVAILABLE]');
    fireEvent.click(status);
    expect(screen.getByText(sourceError)).toBeTruthy();
    expect(screen.getByText('chat.systemCard.autoResume.detail.reason')).toBeTruthy();
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(onDiagnoseError).toHaveBeenCalledWith({
      message: expect.any(String),
      details: sourceError,
      reason: undefined,
    });
  });

  it('uses the source-unavailable switch copy instead of the auth copy', () => {
    render(
      <SystemCard
        cardType="auto-resume"
        data={{
          agentSwitch: { from: 'local', to: 'remote', cause: 'source-unavailable' },
          attempt: 1,
          maxAttempts: 3,
          sessionTotal: 1,
          outcome: 'succeeded',
        }}
      />,
    );

    const status = screen.getByRole('button');
    expect(status.textContent).toContain('chat.systemCard.autoResume.agentSwitch.source-unavailable');
    expect(status.textContent).toContain('{"from":"local","to":"remote"}');
    expect(status.textContent).not.toContain('chat.systemCard.autoResume.agentSwitch.auth');
  });
});
