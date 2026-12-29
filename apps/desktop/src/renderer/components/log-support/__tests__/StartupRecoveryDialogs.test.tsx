// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
const mocks = vi.hoisted(() => ({
  auth: { dataOwnerId: '' }, candidates: vi.fn(), send: vi.fn(), startupSummary: vi.fn(),
  get: vi.fn(), prepare: vi.fn(), dismiss: vi.fn(), prefill: vi.fn(), error: vi.fn(), info: vi.fn(),
  db: { coverHeld: false, localDbGateStatus: 'ready' },
}));
vi.mock('@/contexts/AppShellCoverContext', () => ({ useAppShellCover: () => mocks.db }));
vi.mock('@/contexts/LoginHandoffContext', () => ({ useLoginHandoff: () => ({ brandStageMounted: false }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { sendUiTrigger: mocks.send } }));
vi.mock('@/lib/composerDraftStore', () => ({
  draftHasContent: vi.fn(), getDraft: vi.fn(), plainTextToTiptapDoc: vi.fn(), saveDraft: vi.fn(),
}));
vi.mock('@/state/newMakerDraft', () => ({ resetDraftWorkspaceTargets: vi.fn() }));
vi.mock('@/lib/errorDiagnosisPrompt', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/errorDiagnosisPrompt')>(), prefillErrorDiagnosisDraft: mocks.prefill,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, info: mocks.info } }));
import { STARTUP_AUTO_RESUME_NOTICE_MS, StartupRecoveryDialogs } from '../StartupRecoveryDialogs';
beforeAll(async () => {
  await i18next.use(initReactI18next).init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } }, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.dataOwnerId = crypto.randomUUID();
  mocks.candidates.mockResolvedValue([]);
  mocks.startupSummary.mockResolvedValue({ mode: 'disabled', count: 0 });
  mocks.send.mockResolvedValue(undefined);
  mocks.db.coverHeld = false;
  mocks.db.localDbGateStatus = 'ready';
  mocks.get.mockResolvedValue({ count: 1, details: 'exit summary' });
  mocks.prepare.mockResolvedValue({ count: 1, details: 'exit summary', logs: 'redacted evidence', logsUnavailable: false });
  mocks.dismiss.mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessions: {
      interruptedResumeCandidates: mocks.candidates,
      startupAutoResumeSummary: mocks.startupSummary,
      getMany: async () => [{ id: 'unfinished', title: '未完成任务', source: 'desktop', agentKind: 'cc', workingDir: '/example', createdAt: new Date().toISOString() }],
    } },
    getCrashDiagnosis: mocks.get, prepareCrashDiagnosis: mocks.prepare, dismissCrashDiagnosis: mocks.dismiss,
  } });
});
afterEach(cleanup);
it('waits for release notes then prepares a reviewable diagnosis draft when no tasks need recovery', async () => {
  const view = render(<MemoryRouter><StartupRecoveryDialogs suspended /></MemoryRouter>);
  await waitFor(() => expect(mocks.get).toHaveBeenCalled());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(mocks.prepare).not.toHaveBeenCalled();
  view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '诊断问题' }));
  await waitFor(() => expect(mocks.prefill).toHaveBeenCalledTimes(1));
  expect(mocks.prefill.mock.calls[0][0]).toContain('redacted evidence');
  expect(mocks.prefill.mock.calls[0][0]).toContain('exit summary');
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);

});
it('dismisses without preparing evidence or a task', async () => {
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '暂不处理' }));
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.prefill).not.toHaveBeenCalled();
});
it('keeps the dialog open for retry when preparation fails', async () => {
  mocks.prepare.mockRejectedValueOnce(new Error('IPC unavailable'));
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '诊断问题' }));
  await waitFor(() => expect(mocks.error).toHaveBeenCalled());
  expect(mocks.dismiss).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '诊断问题' }));
  await waitFor(() => expect(mocks.prefill).toHaveBeenCalledTimes(1));
});

it('explains an externally killed window process while keeping diagnosis and dismissal available', async () => {
  Object.assign(window.electronAPI, { platform: 'win32' });
  mocks.get.mockResolvedValue({ count: 1, details: 'exit summary', cause: 'window-process-killed' });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText(zhCN.crashDiagnosis.windowProcessKilled.title);
  expect(screen.getByText(zhCN.crashDiagnosis.windowProcessKilled.description)).toBeTruthy();
  expect(screen.getByRole('alertdialog').textContent).not.toContain(zhCN.crashDiagnosis.windowsHangHint);
  expect(screen.queryByText(zhCN.crashDiagnosis.title)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.description)).toBeNull();
  expect(screen.getByRole('button', { name: '暂不处理' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '诊断问题' }));
  await waitFor(() => expect(mocks.prefill).toHaveBeenCalledTimes(1));
  expect(mocks.prefill.mock.calls[0][0]).toContain('redacted evidence');
  expect(mocks.prefill.mock.calls[0][0]).toContain('exit summary');
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);
});

it('explains a main renderer crash while keeping diagnosis and dismissal available', async () => {
  Object.assign(window.electronAPI, { platform: 'win32' });
  mocks.get.mockResolvedValue({ count: 1, details: 'exit summary', cause: 'renderer-crashed' });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText('Cindy 上次的界面进程崩溃了');
  expect(screen.getByText('主窗口的界面进程崩溃，导致 Cindy 退出。要诊断原因吗？我们会把退出信息和脱敏日志整理成任务草稿，供你检查后发送。')).toBeTruthy();
  expect(screen.getByRole('alertdialog').textContent).not.toContain(zhCN.crashDiagnosis.windowsHangHint);
  expect(screen.queryByText(zhCN.crashDiagnosis.title)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.description)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.windowProcessKilled.title)).toBeNull();
  expect(screen.getByRole('button', { name: '暂不处理' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '诊断问题' }));
  await waitFor(() => expect(mocks.prefill).toHaveBeenCalledTimes(1));
  expect(mocks.prefill.mock.calls[0][0]).toContain('Cindy 上次的界面进程崩溃了');
  expect(mocks.prefill.mock.calls[0][0]).toContain('redacted evidence');
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);
});

it('explains a renderer out-of-memory exit without assuming which window closed while keeping diagnosis and dismissal available', async () => {
  Object.assign(window.electronAPI, { platform: 'win32' });
  mocks.get.mockResolvedValue({ count: 1, details: 'exit summary', cause: 'renderer-oom' });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText('Cindy 上次的界面进程内存不足了');
  expect(screen.getByText('界面进程因内存不足退出，导致 Cindy 关闭。要诊断原因吗？我们会把退出信息和脱敏日志整理成任务草稿，供你检查后发送。')).toBeTruthy();
  expect(screen.getByRole('alertdialog').textContent).not.toContain(zhCN.crashDiagnosis.windowsHangHint);
  expect(screen.queryByText(zhCN.crashDiagnosis.title)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.description)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.windowProcessKilled.title)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.rendererCrashed.title)).toBeNull();
  expect(screen.getByRole('button', { name: '暂不处理' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '诊断问题' }));
  await waitFor(() => expect(mocks.prefill).toHaveBeenCalledTimes(1));
  expect(mocks.prefill.mock.calls[0][0]).toContain('Cindy 上次的界面进程内存不足了');
  expect(mocks.prefill.mock.calls[0][0]).toContain('redacted evidence');
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);
});

it('explains how to verify a hang on Windows without diagnosing one from a missing exit record', async () => {
  Object.assign(window.electronAPI, { platform: 'win32' });
  mocks.get.mockResolvedValue({ count: 1, details: JSON.stringify({
    kind: 'abnormal', version: '0.1.202', startedAt: '2026-12-24T01:13:06.023Z',
    lastHeartbeatAt: '2026-12-25T02:14:31.001Z', aliveAtLeastSec: 90084, heartbeatIntervalSec: 30,
  }) });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText(zhCN.crashDiagnosis.title);
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain('如果 Windows 事件查看器中有与此次退出时间相符的 Cindy AppHang 记录，说明应用当时无响应。');
  expect(dialog.textContent).toContain(zhCN.crashDiagnosis.description);
  expect(mocks.prepare).not.toHaveBeenCalled();
});

it('keeps the generic unexpected exit copy for other exit reasons', async () => {
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText(zhCN.crashDiagnosis.title);
  expect(screen.getByText(zhCN.crashDiagnosis.description)).toBeTruthy();
  expect(screen.queryByText(zhCN.crashDiagnosis.windowProcessKilled.title)).toBeNull();
  expect(screen.queryByText(zhCN.crashDiagnosis.windowProcessKilled.description)).toBeNull();
  expect(screen.getByRole('button', { name: '诊断问题' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '暂不处理' })).toBeTruthy();
  expect(screen.getByRole('alertdialog').textContent).not.toContain(zhCN.crashDiagnosis.windowsHangHint);
});

it.each(['darwin', 'linux'] as const)('omits the Windows hang hint for a generic unexpected exit on %s', async (platform) => {
  Object.assign(window.electronAPI, { platform });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText(zhCN.crashDiagnosis.title);
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain(zhCN.crashDiagnosis.description);
  expect(dialog.textContent).not.toContain(zhCN.crashDiagnosis.windowsHangHint);
});

it('leaves ordinary startup alone when there is no unexpected exit', async () => {
  mocks.get.mockResolvedValue(null);
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await waitFor(() => expect(mocks.candidates).toHaveBeenCalled());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(mocks.prepare).not.toHaveBeenCalled();
});

it.each(['continue', 'later', 'escape'])('shows diagnosis only after the recovery choice: %s', async (action) => {
  mocks.candidates.mockResolvedValue([{ sessionId: 'unfinished', interruptedAt: Date.now(), activity: null }]);
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await screen.findByText('未完成任务');
  expect(screen.queryByRole('button', { name: '诊断问题' })).toBeNull();
  if (action === 'escape') fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
  else fireEvent.click(screen.getByRole('button', { name: action === 'continue'
    ? i18next.t('chat.interruptedResumeDialog.continueSelected', { count: 1 })
    : i18next.t('chat.interruptedResumeDialog.later') }));
  await screen.findByRole('button', { name: '诊断问题' });
  await waitFor(() => expect(screen.queryByText('未完成任务')).toBeNull());
  if (action === 'continue') await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  else expect(mocks.send).not.toHaveBeenCalled();
});
it('waits for an unresolved task list before showing diagnosis', async () => {
  let finish!: (tasks: never[]) => void;
  mocks.candidates.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await waitFor(() => expect(mocks.get).toHaveBeenCalled());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await act(async () => finish([]));
  await screen.findByRole('button', { name: '诊断问题' });
});
it('waits for the startup resume marker and auto-continues without flashing the manual dialog', async () => {
  let resolveMarker!: (value: boolean) => void;
  mocks.candidates.mockResolvedValue([{ sessionId: 'unfinished', interruptedAt: Date.now(), activity: null }]);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessions: {
      interruptedResumeCandidates: mocks.candidates,
      getMany: async () => [{ id: 'unfinished', title: '未完成任务', source: 'desktop', agentKind: 'cc', workingDir: '/example', createdAt: new Date().toISOString() }],
    } },
    getCrashDiagnosis: mocks.get, prepareCrashDiagnosis: mocks.prepare, dismissCrashDiagnosis: mocks.dismiss,
    consumeStartupResumeInterruptedTasks: () => new Promise<boolean>((resolve) => { resolveMarker = resolve; }),
  } });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await waitFor(() => expect(mocks.candidates).toHaveBeenCalled());
  expect(screen.queryByText('未完成任务')).toBeNull();
  expect(screen.queryByRole('button', { name: '诊断问题' })).toBeNull();
  await act(async () => resolveMarker(true));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  await screen.findByRole('button', { name: '诊断问题' });
  expect(screen.queryByText('未完成任务')).toBeNull();
});

it.each([
  ['resumed', '已自动继续 3 个上次中断的任务'],
  ['waiting-network', '发现 3 个上次中断的任务，将在网络恢复后自动继续'],
] as const)('shows a lightweight toast without blocking modal when main auto-resume reports %s', async (mode, expectedToast) => {
  mocks.get.mockResolvedValue(null);
  mocks.startupSummary.mockResolvedValue({ mode, count: 3 });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await waitFor(() => expect(mocks.info).toHaveBeenCalledWith(expectedToast, { duration: STARTUP_AUTO_RESUME_NOTICE_MS }));
  await waitFor(() => expect(mocks.candidates).toHaveBeenCalled());
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('still offers tasks auto-resume left behind in the batch dialog, only on explicit continue', async () => {
  mocks.startupSummary.mockResolvedValue({ mode: 'resumed', count: 2 });
  mocks.candidates.mockResolvedValue([{ sessionId: 'unfinished', interruptedAt: Date.now(), activity: null }]);
  Object.assign(window.electronAPI, { consumeStartupResumeInterruptedTasks: async () => true });
  render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await waitFor(() => expect(mocks.info).toHaveBeenCalledWith('已自动继续 2 个上次中断的任务', { duration: STARTUP_AUTO_RESUME_NOTICE_MS }));
  await screen.findByText('未完成任务');
  expect(mocks.send).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '诊断问题' })).toBeNull();
  fireEvent.click(screen.getByRole('button', {
    name: i18next.t('chat.interruptedResumeDialog.continueSelected', { count: 1 }),
  }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  expect(mocks.send.mock.calls[0][0]).toBe('unfinished');
  await screen.findByRole('button', { name: '诊断问题' });
});

it('waits until localDbGateStatus is ready before querying startupAutoResumeSummary', async () => {
  mocks.get.mockResolvedValue(null);
  mocks.db.localDbGateStatus = 'opening';
  mocks.startupSummary.mockResolvedValue({ mode: 'resumed', count: 2 });
  const view = render(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await Promise.resolve();
  expect(mocks.startupSummary).not.toHaveBeenCalled();

  mocks.db.localDbGateStatus = 'ready';
  view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  await waitFor(() => expect(mocks.startupSummary).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mocks.info).toHaveBeenCalledWith('已自动继续 2 个上次中断的任务', { duration: STARTUP_AUTO_RESUME_NOTICE_MS }));
});

it.each([false, true])('keeps the filtered recovery list when the database opens again (remaining: %s)', async hasRemaining => {
  const rows = ['已处理任务', '待处理任务'].map(sessionId => ({
    sessionId, interruptedAt: Date.now(), activity: null,
  }));
  mocks.candidates.mockResolvedValueOnce(rows).mockResolvedValueOnce(hasRemaining ? rows.slice(1) : []).mockResolvedValue(rows);
  Object.assign(window.electronAPI.localDb.sessions, {
    getMany: async (ids: string[]) => ids.map(id => ({
      id, title: id, source: 'desktop', agentKind: 'cc', workingDir: '/example',
      createdAt: new Date().toISOString(),
    })),
  });
  const newSummary = Promise.withResolvers<{ mode: 'none'; count: number }>();
  mocks.startupSummary.mockResolvedValueOnce({ mode: 'none', count: 0 }).mockReturnValueOnce(newSummary.promise);
  const view = render(<MemoryRouter><StartupRecoveryDialogs suspended /></MemoryRouter>);
  await waitFor(() => expect(mocks.candidates).toHaveBeenCalledOnce());
  view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  const expectFilteredDialog = () => {
    expect(screen.queryByRole('checkbox', { name: '已处理任务' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '待处理任务' }) !== null).toBe(hasRemaining);
    expect(screen.queryByRole('button', { name: '诊断问题' }) !== null).toBe(!hasRemaining);
  };
  await waitFor(expectFilteredDialog);

  mocks.db.localDbGateStatus = 'opening';
  view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  mocks.db.localDbGateStatus = 'ready';
  view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>);
  expect(mocks.startupSummary).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await act(async () => newSummary.resolve({ mode: 'none', count: 0 }));
  await waitFor(expectFilteredDialog);
});

it('explains shared service tasks and preserved history once after the window is ready', async () => {
  mocks.get.mockResolvedValue(null);
  Object.assign(window.electronAPI, { firstServiceConnection: true, hostClientMode: true });
  const view = render(<MemoryRouter><StartupRecoveryDialogs suspended /></MemoryRouter>);
  expect(mocks.info).not.toHaveBeenCalled();
  await act(async () => { view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>); });
  await waitFor(() => expect(mocks.info).toHaveBeenCalledWith(zhCN.profileHandover.SERVICE_HISTORY,
    expect.objectContaining({ title: zhCN.profileHandover.SERVICE_CONNECTED, pauseOnHover: true })));
  view.rerender(<MemoryRouter><StartupRecoveryDialogs suspended /></MemoryRouter>);
  await act(async () => { view.rerender(<MemoryRouter><StartupRecoveryDialogs /></MemoryRouter>); });
  expect(mocks.info).toHaveBeenCalledTimes(1);
});
