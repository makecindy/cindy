// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import type { SessionReference } from '../../../../../shared/sessionReference';

import { prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { RunHistoryCard } from '../RunHistoryCard';
import { RunHistoryPane } from '../RunHistoryPane';

const history = vi.hoisted(() => ({
  runs: [] as ScheduleRun[],
  runsScheduleId: 'schedule-a',
  error: null as string | null,
}));
vi.mock('../../hooks/useRuns', () => ({
  useRuns: () => ({ ...history, runsItemKey: `local:${history.runsScheduleId}`, hasLoaded: true, loading: false }),
}));
vi.mock('../../hooks/useSessionReferences', () => ({
  useSessionReferences: () => new Map(),
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: [] }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalDataOwnerGeneration: () => 0,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  clearSessionAttentionMany: vi.fn(),
}));
vi.mock('../../hooks/useProjectLabel', () => ({
  useProjectLabel: () => (workingDir: string) => workingDir,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { id?: string; name?: string; details?: string }) => {
      if (options?.details) return `${key} ${options.details}`;
      return options?.id || options?.name ? `${key} ${options.id ?? options.name}` : key;
    },
    i18n: { exists: () => true },
  }),
}));

vi.mock('@/lib/errorDiagnosisPrompt', () => ({
  buildErrorDiagnosisPrompt: (_t: unknown, url: string | null, source: { details: string }) => `${url ?? 'no session'}\n${source.details}`,
  prefillErrorDiagnosisDraft: vi.fn((_prompt: string, target?: { deviceId?: string | null; deviceName?: string | null }) => ({
    workspacePrompt: 'dialogue',
    workspaceTargetRequest: {
      requestId: 'mock-req',
      deviceId: target?.deviceId ?? null,
      deviceName: target?.deviceName ?? null,
      workingDir: null,
      explicitNoProject: true,
    },
  })),
  resolveErrorDiagnosisTarget: vi.fn((target?: { deviceId?: string | null; deviceName?: string | null }) => ({
    deviceId: target?.deviceId ?? null,
    deviceName: target?.deviceName ?? null,
    draftKey: target?.deviceId ? `__new_maker_draft__:device:${target.deviceId}` : '__new_maker_draft__',
    routeState: {
      workspacePrompt: 'dialogue',
      workspaceTargetRequest: {
        requestId: 'mock-req',
        deviceId: target?.deviceId ?? null,
        deviceName: target?.deviceName ?? null,
        workingDir: null,
        explicitNoProject: true,
      },
    },
  })),
}));
afterEach(cleanup);

function renderRun(run: ScheduleRun, sessionReference?: SessionReference) {
  return render(
    <MemoryRouter>
      <RunHistoryCard run={run} agentKind="codex" sessionReference={sessionReference} />
    </MemoryRouter>,
  );
}

it.each([
  '飞书通知没有发出。机器人未连接。',
  'Feishu notification delivery is unconfirmed. Check Feishu.',
  'Feishu notification not sent. The request was rejected (-230001).',
])('keeps the success status and only shows the notification summary: %s', summary => {
  renderRun({
    id: 'notified', scheduleId: 'schedule-1', status: 'success', firedAt: 1,
    resultText: summary + '\n\nPrivate task output',
  });
  expect(screen.getByText('scheduler.runs.status.success')).toBeTruthy();
  expect(screen.getByText(summary)).toBeTruthy();
  expect(screen.queryByText(/Private task output/)).toBeNull();
});

it('shows both notification outcomes after delivery summaries without exposing the task body', () => {
  const summary = '飞书通知是否送达未知，请到飞书查看。\n企业微信群通知没有发出。发送时出错。';
  renderRun({
    id: 'both', scheduleId: 'schedule-1', status: 'success', firedAt: 1,
    feishuNeedsConfirmation: false, groupNeedsConfirmation: false,
    resultText: '文字已送达飞书\n卡片已送达飞书\n\n群消息已送达\n\n' + summary + '\n\nPrivate task output',
  });
  expect(screen.getByText(summary.replace('\n', ' '))).toBeTruthy();
  expect(screen.queryByText(/Private task output|已送达/)).toBeNull();
});

it.each([
  'Private task output',
  'Private task output\n\n飞书通知没有发出。机器人未连接。',
  '飞书通知没有发出。机器人未连接。\nPrivate task output',
  '飞书通知没有发出。Private task output',
  'Feishu notification not sent. The request was rejected (1234567890123).',
])('does not surface arbitrary successful output or quoted diagnostics: %s', resultText => {
  renderRun({ id: 'regular', scheduleId: 'schedule-1', status: 'success', firedAt: 1, resultText });
  expect(screen.queryByText(/Private task output|通知没有发出|notification not sent/)).toBeNull();
});

it.each(['running', 'success', 'skipped', 'failed'] as const)('shows the sleep catch-up note separately for a %s run', status => {
  const note = 'Catch-up after sleep. Originally scheduled for 2026-12-14 14:05:00 UTC.';
  renderRun({
    id: 'sleep-catch-up', scheduleId: 'schedule-1', status, firedAt: Date.parse('2026-12-14T18:00:00Z'),
    resultText: status === 'skipped' ? '[QUEUE_WAIT_TIMEOUT] Original output\n\n' + note : note,
    ...(status === 'failed' ? { errorMsg: 'pre-run hook timed out after 180000ms' } : {}),
  });
  expect(screen.getByText('scheduler.runs.sleepCatchUp')).toBeTruthy();
  expect(screen.queryByText(note)).toBeNull();
  if (status === 'skipped') expect(screen.getByText('[QUEUE_WAIT_TIMEOUT] Original output', { exact: false })).toBeTruthy();
  if (status === 'failed') {
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(screen.getByText('pre-run hook timed out after 180000ms')).toBeTruthy();
  }
});

describe('RunHistoryCard automation host refusals', () => {
  it.each([
    ['HOST_NOT_SELECTED', 'notSelected', null], ['HOST_MISMATCH', 'mismatch', 'Selected computer'],
    ['HOST_LEASE_DENIED', 'leaseDenied', 'Selected computer'], ['HOST_UNAVAILABLE', 'unavailable', null],
    ['HOST_EXECUTION_TARGET_INVALID', 'targetInvalid', null], ['HOST_CONTEXT_CHANGED', 'contextChanged', null],
  ] as const)('shows the saved %s diagnosis without script details', (reason, key, selectedDeviceName) => {
    const { container } = renderRun({
      id: 'host-refusal', scheduleId: 'schedule-1', status: 'skipped', firedAt: 1, finishedAt: 2, readAt: 2,
      resultText: 'Only the selected primary computer can start this automation.',
      preRunHookResult: { status: 'skipped', decision: 'skip', exitCode: null, durationMs: 0,
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
        automationHost: { reason, attemptedDeviceId: 'test-executor', selectedDeviceName, hostOnly: true } },
    });
    expect(screen.getByText(`scheduler.runs.automationHost.${key}`, { exact: false })).toBeTruthy();
    if (selectedDeviceName) expect(screen.getByText(`scheduler.runs.automationHost.selectedDevice ${selectedDeviceName}`, { exact: false })).toBeTruthy();
    else expect(screen.queryByText('scheduler.runs.automationHost.selectedDevice', { exact: false })).toBeNull();
    expect(screen.getByText('scheduler.runs.automationHost.attemptedDevice test-executor', { exact: false })).toBeTruthy();
    expect(container.querySelector('details')).toBeNull();
  });
});

describe('RunHistoryPane diagnosis ownership', () => {
  const actions = { onRunNow: vi.fn(), onTogglePause: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn() };
  const schedule = (id: string, targetSessionId: string) => ({
    id, targetSessionId, name: id, status: 'active', agentKind: 'codex',
    manual: true, workspaceKind: 'dialogue', source: 'user',
  }) as Schedule;
  const pane = (value: Schedule) => (
    <MemoryRouter><RunHistoryPane schedule={value} {...actions} /></MemoryRouter>
  );

  it('recovers a missing delivery preview from this schedule’s run history without rerunning it', async () => {
    history.runsScheduleId = 'schedule-a';
    history.runs = [{
      id: 'unposted', scheduleId: 'schedule-a', status: 'success', firedAt: 1, finishedAt: 2,
      resultText: 'fixture output', groupNeedsConfirmation: true,
    }];
    const refresh = Promise.withResolvers<{ state: string; name: string; token: string }>();
    const preview = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce({ state: 'authorized', name: 'Fixture room' });
    const original = window.electronAPI;
    vi.stubGlobal('electronAPI', { ...original, maker: { ...original?.maker, schedule: { ...original?.maker?.schedule, groupDelivery: preview } } });
    try {
      render(pane(schedule('schedule-a', 'target-a')));
      expect(screen.getByText('scheduler.groupRunHistory')).toBeTruthy();
      const retry = await screen.findByRole('button', { name: 'scheduler.devicePicker.retry' });
      fireEvent.click(retry);
      expect(screen.getByRole('button', { name: 'scheduler.devicePicker.retry' })).toBe(retry);
      expect(retry.hasAttribute('disabled')).toBe(true);
      await act(async () => { refresh.resolve({ state: 'confirm', name: 'Fixture room', token: 'preview-token' }); });
      fireEvent.click(await screen.findByRole('button', { name: 'scheduler.groupConfirm Fixture room' }));
      await screen.findByText('scheduler.groupDeliveryBadge Fixture room');
      expect(preview).toHaveBeenLastCalledWith('schedule-a', 'preview-token');
      expect(actions.onRunNow).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the next plan’s sender and confirmation when a previous confirmation finishes late', async () => {
    const late = Promise.withResolvers<{ state: string; name: string }>();
    const preview = vi.fn(async (id: string, token?: string) => token ? late.promise :
      { state: 'confirm', name: id, token: 'current-token', senderName: 'Fixture sender' });
    const original = window.electronAPI;
    vi.stubGlobal('electronAPI', { ...original, maker: { ...original?.maker, schedule: { ...original?.maker?.schedule, groupDelivery: preview } } });
    try {
      history.runs = [];
      const { rerender } = render(pane(schedule('plan-a', 'target-a')));
      fireEvent.click(await screen.findByRole('button', { name: /scheduler.groupConfirm plan-a.*Fixture sender/ }));
      rerender(pane(schedule('plan-b', 'target-b')));
      await screen.findByRole('button', { name: /scheduler.groupConfirm plan-b.*Fixture sender/ });
      await act(async () => { late.resolve({ state: 'authorized', name: 'plan-a' }); });
      expect(screen.getByRole('button', { name: /scheduler.groupConfirm plan-b.*Fixture sender/ })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not use retained rows as evidence of group delivery after a history read fails', () => {
    history.runs = [{ id: 'old', scheduleId: 'plan-a', status: 'success', firedAt: 1, groupNeedsConfirmation: true }];
    history.runsScheduleId = 'plan-b';
    history.error = 'offline';
    try {
      render(pane(schedule('plan-b', 'target-b')));
      expect(screen.queryByText('scheduler.groupRunHistory')).toBeNull();
    } finally {
      history.error = null;
    }
  });

  it.each([undefined, 'recorded-task'])(
    'keeps retained run identity when switching schedules (recorded task: %s)',
    (sessionId) => {
      history.runsScheduleId = 'schedule-a';
      history.runs = [{
        id: 'run-a', scheduleId: 'schedule-a', sessionId, status: 'failed',
        firedAt: 1, finishedAt: 2, readAt: 2, errorMsg: 'failure from A',
      }];
      const { rerender } = render(pane(schedule('schedule-a', 'target-a')));
      rerender(pane(schedule('schedule-b', 'target-b')));
      fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
      fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
      const prompt = vi.mocked(prefillErrorDiagnosisDraft).mock.calls.at(-1)![0];
      expect(prompt).toContain('scheduleId: schedule-a\nrunId: run-a');
      expect(prompt).not.toContain('target-b');
      expect(prompt).toContain(sessionId ?? 'no session');
    },
  );

  it.each([false, true])('displays status-only skip guidance without counting it as output (structured: %s)', (structured) => {
    const resultText = '[PR_HOOK_STATUS_ONLY] Scheduled round checked PR status only; the pre-run hook was not executed. The hook runs when the selected PR change occurs. Set the trigger to any to run the hook every scheduled round.';
    history.runsScheduleId = 'schedule-a';
    history.runs = [{
      id: 'pr-check', scheduleId: 'schedule-a', status: 'skipped',
      firedAt: 1, finishedAt: 2, readAt: 2, resultText,
      ...(structured ? {
        preRunHookResult: {
          status: 'skipped', decision: 'skip', checkSource: 'pr-status', checkSucceeded: true,
          exitCode: null, durationMs: 1, stdout: '', stderr: '',
          stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
        },
      } : {}),
    }];
    render(pane(schedule('schedule-a', 'target-a')));
    expect(screen.getByText('scheduler.runs.prHookStatusOnlyRecovery')).toBeTruthy();
    expect(screen.queryByText(resultText)).toBeNull();
    expect(screen.queryByText(/scheduler\.runs\.preRun\.status\.skipped/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'scheduler.runs.filter.actionable' }));
    expect(screen.queryByText('scheduler.runs.prHookStatusOnlyRecovery')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'scheduler.runs.filter.all' }));
    expect(screen.getByText('scheduler.runs.prHookStatusOnlyRecovery')).toBeTruthy();
  });

  it('does not assign a later target to a run that never recorded a task', () => {
    history.runsScheduleId = 'schedule-a';
    history.runs = [{
      id: 'early-run', scheduleId: 'schedule-a', status: 'failed',
      firedAt: 1, finishedAt: 2, readAt: 2, errorMsg: 'early failure',
    }];
    render(pane(schedule('schedule-a', 'later-target')));
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(prefillErrorDiagnosisDraft).toHaveBeenLastCalledWith(
      expect.stringContaining('no session\nscheduleId: schedule-a\nrunId: early-run'),
      { deviceId: null },
    );
  });
});

describe('RunHistoryCard 会话引用状态', () => {
  it('保留历史记录但将软删除会话显示为不可点击状态', () => {
    renderRun(
      {
        id: 'run-deleted-session',
        scheduleId: 'schedule-1',
        sessionId: 'session-deleted',
        firedAt: 1,
        finishedAt: 11,
        status: 'success',
        readAt: 11,
      },
      {
        sessionId: 'session-deleted',
        state: 'deleted',
        status: 'deleted',
        title: 'Deleted session',
        agentKind: 'codex',
      },
    );

    expect(screen.getByText('scheduler.runs.sessionDeleted')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'scheduler.runs.openSession' })).toBeNull();
  });
});

describe('RunHistoryCard plugin engine refusals', () => {
  const prefix = 'Scheduled tasks is not available for tasks running on a plugin engine';
  const failedRun: ScheduleRun = {
    id: 'plugin-refusal', scheduleId: 'schedule-1', firedAt: 1, finishedAt: 2, status: 'failed',
  };

  it.each([
    ['. SSH automation targets must keep their current Harness.', 'boundPluginEngineSshRecovery'],
    ['. This plugin engine location cannot be used for scheduled tasks.', 'boundPluginEngineSelectionLocationRecovery'],
    ['. This plugin engine task location cannot be used for scheduled tasks.', 'boundPluginEngineTaskLocationRecovery'],
    [". An automation linked to a plugin engine task uses the task's own model; remove the model choice from the automation.", 'boundPluginEngineModelRecovery'],
    ['', 'boundPluginEngineRecovery'],
    ['. The linked task must run on this computer.', 'boundPluginEngineRecovery'],
  ])('shows the supported recovery for persisted error suffix %s', (suffix, key) => {
    const errorMsg = prefix + suffix;
    renderRun({ ...failedRun, errorMsg });
    expect(screen.getByText(`scheduler.runs.${key}`)).toBeTruthy();
    expect(screen.queryByText(/scheduler.*boundSession/)).toBeNull();
    expect(screen.queryByText(errorMsg)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(errorMsg)).toBeTruthy();
  });

  it.each([
    ['recorded-task', 'Synthetic task'],
    ['another-task', 'recorded-task'],
  ])('labels the recorded task with reference %s', (referenceId, expectedLabel) => {
    renderRun({ ...failedRun, errorMsg: prefix + '. SSH automation targets must keep their current Harness.',
      sessionId: 'recorded-task' }, {
      sessionId: referenceId, state: 'available', title: 'Synthetic task', agentDeviceId: 'current-device',
    });
    expect(screen.getByText(`scheduler.runs.boundPluginEngineSshRecovery scheduler.presentation.destination.boundSession ${expectedLabel}`)).toBeTruthy();
    expect(screen.queryByText(/current-device/)).toBeNull();
  });
});

describe('RunHistoryCard 前置检查结果', () => {
  it('shows queue-timeout recovery even when the pre-run hook passed', () => {
    const resultText = '[QUEUE_WAIT_TIMEOUT] Prompt not dispatched within 30min. Use Run now after the session is idle.';
    renderRun({ id: 'queue-timeout', scheduleId: 'schedule-1', sessionId: 'busy-task',
      firedAt: 1, finishedAt: 1_800_001, status: 'skipped', readAt: 1_800_001, resultText,
      preRunHookResult: { status: 'passed', decision: 'run', durationMs: 1, exitCode: 0, timedOut: false, aborted: false,
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false },
    });
    expect(screen.getByText(resultText, { exact: false })).toBeTruthy();
    expect(screen.getByText('scheduler.runs.queueWaitTimeoutRecovery')).toBeTruthy();
    expect(screen.queryByText('scheduler.runs.prHookStatusOnlyRecovery')).toBeNull();
    expect(screen.getByText('scheduler.runs.status.skipped')).toBeTruthy();
    expect(screen.queryByText('chat.unreadFailedScheduleBanner.text')).toBeNull();
  });

  it('preserves explicit Codex model access denial in failed run history', () => {
    renderRun({ id: 'run-denial', scheduleId: 'schedule-1', firedAt: 1, status: 'failed',
      errorMsg: '[MODEL_SELECTION_UNAVAILABLE] Access denied: this connection cannot access the selected model. Choose another available model and retry.' });
    expect(screen.getByText('chat.errorBanner.modelAccessDenied')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi' }));
    expect(vi.mocked(prefillErrorDiagnosisDraft).mock.calls.at(-1)?.[0]).toContain('category: model-access-denied');
  });

  it.each(['', 'scheduled task auto-resume failed: '])('shows switch guidance with expandable diagnostics in failed run history (%s)', (prefix) => {
    renderRun({ id: 'run-selection', scheduleId: 'schedule-1', firedAt: 1,
      finishedAt: 2, status: 'failed', readAt: 2,
      errorMsg: prefix + '[MODEL_SELECTION_UNAVAILABLE] Scheduled model test is unavailable' });
    expect(screen.getByText('chat.remoteError.MODEL_SELECTION_UNAVAILABLE')).toBeTruthy();
    expect(screen.queryByText(/Scheduled model test/)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(/Scheduled model test/)).toBeTruthy();
  });
  it('localizes one-time rebuild recovery and preserves the stored diagnostics', () => {
    const errorMsg = 'schedule model switch requires rebuilding the session before dispatch (model "test"). The prompt was not sent. Use Run now to retry the automation.';
    renderRun({ id: 'rebuild', scheduleId: 'one-time', firedAt: 1, finishedAt: 2,
      status: 'failed', errorMsg });
    expect(screen.getByText('chat.unreadFailedScheduleBanner.modelRebuildRetry')).toBeTruthy();
    expect(screen.queryByText(errorMsg)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(errorMsg)).toBeTruthy();
  });

  it('diagnoses an execution failure before a task was created without fabricating a link', () => {
    renderRun({ id: 'early-run', scheduleId: 'schedule-1', firedAt: 1,
      finishedAt: 2, status: 'failed', errorMsg: 'provider mismatch' });
    expect(screen.queryByText('provider mismatch')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(prefillErrorDiagnosisDraft).toHaveBeenLastCalledWith(
      expect.stringContaining('no session\nscheduleId: schedule-1\nrunId: early-run'),
      { deviceId: null },
    );
  });

  it('forwards the remote device identity when diagnosing a remote automation failure', () => {
    vi.mocked(prefillErrorDiagnosisDraft).mockClear();
    render(
      <MemoryRouter>
        <RunHistoryCard
          run={{
            id: 'remote-run',
            scheduleId: 'schedule-1',
            sessionId: 'remote-session',
            firedAt: 1,
            finishedAt: 2,
            status: 'failed',
            errorMsg: 'remote execution error',
          }}
          agentKind="codex"
          deviceId="remote-dev-1"
          deviceName="Remote Box"
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(prefillErrorDiagnosisDraft).toHaveBeenLastCalledWith(
      expect.stringContaining('device=remote-dev-1'),
      { deviceId: 'remote-dev-1', deviceName: 'Remote Box' },
    );
  });
  it('通过结果显示摘要且默认折叠', () => {
    const { container } = renderRun({
      id: 'run-passed',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      readAt: 11,
      preRunHookResult: {
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        durationMs: 10,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
      },
    });

    expect(screen.getByText(/scheduler\.runs\.preRun\.status\.passed/)).toBeTruthy();
    expect(container.querySelector('details')?.open).toBe(false);
  });

  it('失败结果默认展开并展示错误、stdout、stderr 与截断提示', () => {
    const { container } = renderRun({
      id: 'run-failed',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'failed',
      errorMsg: 'pre-run hook failed',
      readAt: 11,
      preRunHookResult: {
        status: 'failed',
        decision: 'block',
        exitCode: 1,
        durationMs: 10,
        stdout: 'captured stdout',
        stderr: 'captured stderr',
        stdoutTruncated: true,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        error: 'command failed',
      },
    });

    expect(container.querySelector('details')?.open).toBe(true);
    expect(screen.getByText('command failed')).toBeTruthy();
    expect(screen.getByText('captured stdout')).toBeTruthy();
    expect(screen.getByText('captured stderr')).toBeTruthy();
    expect(screen.getByText(/scheduler\.runs\.preRun\.truncated/)).toBeTruthy();
  });

  it('shows a skipped PR poll without inventing a script decision or hook guidance', () => {
    renderRun({
      id: 'poll', scheduleId: 'schedule-1', firedAt: 1, finishedAt: 2, readAt: 2,
      triggerSource: 'pr-check', status: 'skipped',
      preRunHookResult: {
        status: 'skipped', decision: 'skip', checkSource: 'pr-status', checkSucceeded: true,
        exitCode: null, durationMs: 1, stdout: '', stderr: '',
        stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
      },
    });
    expect(screen.getByText('scheduler.runs.status.skipped')).toBeTruthy();
    expect(screen.queryByText(/scheduler\.runs\.preRun\.status\.skipped/)).toBeNull();
    expect(screen.queryByText('scheduler.runs.prHookStatusOnlyRecovery')).toBeNull();
  });

  it('keeps diagnostics when a PR poll fails', () => {
    renderRun({
      id: 'failed-poll', scheduleId: 'schedule-1', firedAt: 1, finishedAt: 2, readAt: 2,
      triggerSource: 'pr-check', status: 'failed',
      preRunHookResult: {
        status: 'failed', decision: 'block', checkSource: 'pr-status', error: 'Lookup failed',
        exitCode: null, durationMs: 1, stdout: '', stderr: '',
        stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
      },
    });
    expect(screen.getByText(/scheduler\.runs\.preRun\.status\.failed/)).toBeTruthy();
    expect(screen.getByText('Lookup failed')).toBeTruthy();
  });

  it('跳过结果默认折叠且隐藏零开销提示', () => {
    const { container } = renderRun({
      id: 'run-skipped',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 213,
      status: 'skipped',
      readAt: 213,
      costAttribution: 'zero',
      costUsd: 0,
      preRunHookResult: {
        status: 'skipped',
        decision: 'skip',
        exitCode: 2,
        durationMs: 209,
        stdout: 'CINDY_PRECHECK_OK',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
      },
    });

    expect(container.querySelector('details')?.open).toBe(false);
    expect(screen.getByText(/scheduler\.runs\.preRun\.status\.skipped/)).toBeTruthy();
    expect(screen.queryByText('scheduler.runs.runCost')).toBeNull();
  });
});

describe('RunHistoryCard 费用展示', () => {
  it('有真实费用时只显示费用，不同时显示估算价值或 Token', () => {
    renderRun({
      id: 'run-priced',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'exact',
      costUsd: 0.12,
      estimatedValueUsd: 0.2,
      totalTokens: 12_400,
    });

    expect(screen.getByText('scheduler.runs.runCost')).toBeTruthy();
    expect(screen.queryByText('scheduler.runs.runValue')).toBeNull();
    expect(screen.queryByText('scheduler.runs.runTokens')).toBeNull();
  });

  it('只有估算价值时改为显示 Token 用量', () => {
    renderRun({
      id: 'run-estimate-only',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'exact',
      estimatedValueUsd: 0.2,
      totalTokens: 12_400,
    });

    expect(screen.getByText('scheduler.runs.runTokens')).toBeTruthy();
    expect(screen.queryByText('scheduler.runs.runCost')).toBeNull();
    expect(screen.queryByText('scheduler.runs.runValue')).toBeNull();
  });

  it('不可可靠计价但有 Token 事实时显示 Token 用量', () => {
    renderRun({
      id: 'run-unavailable-token-usage',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'unavailable',
      totalTokens: 8_000,
    });

    expect(screen.getByText('scheduler.runs.runTokens')).toBeTruthy();
    expect(screen.queryByText('scheduler.runs.costUnavailable')).toBeNull();
  });

  it('不可可靠计价时不显示假 $0.00', () => {
    renderRun({
      id: 'run-unavailable-cost',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'unavailable',
    });

    expect(screen.getByText('scheduler.runs.costUnavailable')).toBeTruthy();
    expect(screen.queryByText(/scheduler\.runs\.runCost/)).toBeNull();
  });

  it('已确认真实零费用时显示 $0.00', () => {
    renderRun({
      id: 'run-zero-cost',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'zero',
      costUsd: 0,
      estimatedValueUsd: 0,
    });

    expect(screen.getByText('scheduler.runs.runCost')).toBeTruthy();
  });

  it('费用为零但存在真实 Token 消耗时优先显示 Token 用量', () => {
    renderRun({
      id: 'run-zero-cost-with-tokens',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'zero',
      costUsd: 0,
      totalTokens: 45_200,
    });

    expect(screen.getByText('scheduler.runs.runTokens')).toBeTruthy();
    expect(screen.queryByText('scheduler.runs.runCost')).toBeNull();
  });

  it.each([
    ['auto-resume english', 'scheduled task auto-resume failed: Selected model is at capacity. Please try a different model.'],
    ['structured envelope', '[UPSTREAM_OVERLOADED] Selected model is at capacity. Please try a different model.'],
    ['legacy localized IM prose', '⚠️ 模型服务繁忙：上游暂时没有可用容量。请直接在这里重发这条消息重试，或在 Cindy 里换一个模型。（在桌面端点「重试」也能继续任务，但结果不会回到这条消息里。）'],
  ])('将模型满载失败（%s）展示为专门的过载提示而非笼统运行失败', (_label, errorMsg) => {
    renderRun({
      id: 'run-model-overloaded',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'failed',
      errorMsg,
    });

    expect(screen.getByText('chat.unreadFailedScheduleBanner.modelOverloaded')).toBeTruthy();
  });

  it('将订阅额度受限失败直接展示为本地化限流文案，点击「让 AI 处理」预填到新建对话草稿', () => {
    vi.mocked(prefillErrorDiagnosisDraft).mockClear();
    const futureReset = Date.now() + 86_400_000;
    renderRun({
      id: 'run-sub-limited',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'failed',
      errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=${futureReset}`,
    });

    expect(screen.getByText('chat.subscriptionAccountError.limitedUntil')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi' }));
    expect(prefillErrorDiagnosisDraft).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prefillErrorDiagnosisDraft).mock.calls[0][0]).toContain('scheduler.aiResolve.singlePrompt');
  });
});
