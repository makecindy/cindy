// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { InteractionOutcome, PendingPermission } from '@/lib/makerChatStore';
import type { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { CompanionDecisionReminder } from '../CompanionDecisionPanel';
import { answerDecisionPermission } from '../companionDecisionActions';
import { getDecisionSubmission, resetCompanionDecisionStoreForTests } from '../companionDecisionStore';
import type { BotWorkspaceTaskItem } from '../useBotWorkspaceData';
import { useCompanionDecisions } from '../useCompanionDecisions';

const mocks = vi.hoisted(() => ({
  refresh: vi.fn<(sessionId: string) => Promise<boolean>>(),
  respond: vi.fn<(sessionId: string, result: unknown, options: { onOutcome: (outcome: InteractionOutcome) => void }) => void>(),
  devices: [{ deviceId: 'pc', connected: true }],
  generation: 0,
  connectionGeneration: 0,
  pendingPermission: null as PendingPermission | null,
  realDevices: null as typeof remoteProjectsStore | null,
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => {
  const t = (key: string, options?: { count?: number }) => options?.count === undefined ? key : `${key}:${options.count}`;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    respondToPermission: mocks.respond,
    peekPendingInteractions: () => ({ pendingAskUser: null, pendingPermission: mocks.pendingPermission }),
    refreshPendingInteractions: mocks.refresh,
    subscribePendingInteractions: () => () => {},
  },
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => null }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteDevices: () => mocks.realDevices?.getDeviceList() ?? mocks.devices,
  remoteProjectsStore: {
    getDeviceList: () => mocks.realDevices?.getDeviceList() ?? mocks.devices,
    getSessionDeviceId: (sessionId: string) => mocks.realDevices ? mocks.realDevices.getSessionDeviceId(sessionId) : 'pc',
    getDeviceConnectionGeneration: (deviceId: string) => mocks.realDevices?.getDeviceConnectionGeneration(deviceId) ?? mocks.connectionGeneration,
  },
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  getRemoteSessionActivity: () => null,
  getRemoteLiveGeneration: () => mocks.generation,
  useRemoteSessionActivityRevision: () => mocks.generation,
}));
vi.mock('@/components/chat/AskUserQuestionBubble', () => ({ toAskQuestionContextMessages: () => [] }));
vi.mock('@/state/agentIslandActivity', () => ({ useAgentIslandActivitiesFor: () => new Map() }));
vi.mock('../botStore', () => ({ useBotProfiles: () => [], canonicalBotSessionId: () => null }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({ enabled: false }) }));
vi.mock('../companionWorkerWaits', () => ({ listAttentionWorkers: () => [], subscribeAttentionWorkers: () => () => {} }));
vi.mock('../localSessionWaits', () => ({ useWaitingSessionIds: () => new Set() }));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [], useRemoteCindyIds: () => new Set() }));

const task: BotWorkspaceTaskItem = {
  session: { id: 'task', title: 'Synthetic task', deviceLinkDeviceId: 'pc', deviceLinkDeviceName: 'PC' } as Session,
  status: 'awaiting', bucket: null, inboxSection: null, attention: null, unreadDone: false, isRunning: false,
  automatic: false, activityAt: 0, workingPhase: null, compactDetail: null, startedAtMs: null,
};
const permission = (requestId: string): PendingPermission => ({
  requestId, toolName: 'Bash', input: { command: 'git status' },
});

function Harness({ listed }: { listed: boolean }) {
  const decisions = useCompanionDecisions({ id: 'partner' }, { inbox: listed ? [task] : [], working: [] }, 'main');
  return <CompanionDecisionReminder name="Synthetic partner" mainSessionId="main" {...decisions} />;
}

const reminder = () => document.querySelector<HTMLButtonElement>('[data-companion-decision-reminder]');
const panel = () => screen.getByRole('dialog');
const allow = () => screen.queryByRole('button', { name: 'bots.decisions.allowOnce' });
const status = () => getDecisionSubmission('pc:task:one')?.status;
const remoteApproval = () => ({
  kind: 'permission' as const, key: 'pc:task:one', requestId: 'one', sessionId: 'task', contentSessionId: 'task',
  deviceId: 'pc', deviceName: 'PC', title: task.session.title, permission: permission('one'), preview: 'git status',
});

async function advance(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function report(outcome: InteractionOutcome) {
  act(() => { mocks.respond.mock.calls[0]![2].onOutcome(outcome); });
}

async function start(unconfirmed = true) {
  const view = render(<Harness listed />);
  await advance();
  fireEvent.click(reminder()!);
  await advance(500);
  fireEvent.click(allow()!);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
  if (unconfirmed) report('unconfirmed');
  await advance();
  mocks.refresh.mockClear();
  return async (online: boolean, listed = true) => {
    mocks.devices = [{ deviceId: 'pc', connected: online }];
    view.rerender(<Harness listed={listed} />);
    await advance();
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.generation = 0;
  mocks.connectionGeneration = 0;
  mocks.devices = [{ deviceId: 'pc', connected: true }];
  mocks.pendingPermission = permission('one');
  mocks.refresh.mockReset().mockResolvedValue(true);
  mocks.respond.mockClear();
  resetCompanionDecisionStoreForTests();
});
afterEach(() => {
  cleanup();
  mocks.realDevices?.clear();
  mocks.realDevices = null;
  vi.useRealTimers();
});

it('counts only the replacement request after a previously retryable request is cancelled', async () => {
  const show = await start();
  await show(false);
  await show(true);
  expect(status()).toBe('retry');
  await show(false);
  mocks.pendingPermission = permission('two');
  await show(true);

  expect(status()).toBe('noLongerPending');
  expect(reminder()?.textContent).toBe('bots.decisions.waiting:1');
  expect(within(panel()).getByText('bots.decisions.waiting:1')).toBeTruthy();
  expect(within(panel()).getAllByRole('button', { name: 'bots.decisions.allowOnce' })).toHaveLength(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it('settles the panel once a fresh read clears its last retryable request even after the source disappears', async () => {
  const show = await start();
  await show(false, false);
  await show(true, false);
  expect(within(panel()).getByText('bots.decisions.open.complex')).toBeTruthy();

  mocks.pendingPermission = null;
  act(() => { window.dispatchEvent(new Event('focus')); });
  await advance();
  expect(within(panel()).getByText('bots.decisions.noLongerPending')).toBeTruthy();
  await advance(1_000);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(reminder()).toBeNull();
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it('rechecks once when the panel is reopened after the reconnect read failed', async () => {
  const show = await start();
  await show(false);
  mocks.refresh.mockResolvedValueOnce(false);
  await show(true);
  expect(status()).toBe('unconfirmed');
  expect(allow()).toBeNull();

  const read = Promise.withResolvers<boolean>();
  mocks.refresh.mockReturnValueOnce(read.promise);
  fireEvent.click(reminder()!);
  fireEvent.click(reminder()!);
  await advance();
  fireEvent.click(reminder()!);
  fireEvent.click(reminder()!);
  await advance();
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(allow()).toBeNull();
  read.resolve(true);
  await advance(60_000);

  expect(allow()).toBeTruthy();
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it.each([false, true])('checks an unconfirmed receipt that arrives after reconnect started (read still running: %s)', async (reading) => {
  const show = await start(false);
  await show(false);
  const read = Promise.withResolvers<boolean>();
  if (reading) mocks.refresh.mockReturnValueOnce(read.promise);
  await show(true);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);

  report('unconfirmed');
  if (reading) {
    await advance();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(allow()).toBeNull();
    read.resolve(false);
  }
  await advance(60_000);
  expect(status()).toBe('retry');
  expect(allow()).toBeTruthy();
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it.each([false, true])('locks a previously retryable request on a second reconnect (failed read: %s)', async (failed) => {
  const show = await start();
  await show(false);
  await show(true);
  expect(allow()).toBeTruthy();

  await show(false);
  mocks.generation++;
  const read = Promise.withResolvers<boolean>();
  mocks.refresh.mockReturnValueOnce(read.promise);
  await show(true);
  if (failed) {
    read.resolve(false);
    await advance();
  }
  expect(allow()).toBeNull();
  expect(answerDecisionPermission(remoteApproval(), true)).toBe(false);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
  if (!failed) {
    read.resolve(true);
    await advance();
    expect(allow()).toBeTruthy();
  }
});

it('revalidates on reopen after the source disappears and the second reconnect read fails', async () => {
  const show = await start();
  await show(false);
  await show(true);
  expect(allow()).toBeTruthy();

  await show(false, false);
  mocks.generation++;
  mocks.refresh.mockResolvedValueOnce(false);
  await show(true);
  fireEvent.click(reminder()!);
  const read = Promise.withResolvers<boolean>();
  mocks.refresh.mockReturnValueOnce(read.promise);
  fireEvent.click(reminder()!);
  await advance();

  expect(mocks.refresh).toHaveBeenCalledTimes(3);
  expect(allow()).toBeNull();
  expect(answerDecisionPermission(remoteApproval(), true)).toBe(false);
  read.resolve(true);
  await advance();
  expect(allow()).toBeTruthy();
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it('rejects an old retry at the action entry point before a batched connection change renders', async () => {
  const show = await start();
  await show(false);
  await show(true);
  expect(allow()).toBeTruthy();

  mocks.connectionGeneration++;
  mocks.refresh.mockResolvedValueOnce(false);
  expect(answerDecisionPermission(remoteApproval(), true)).toBe(false);
  await show(true);
  await show(true);
  expect(allow()).toBeNull();
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it('does not unlock on a late retry outcome from an earlier connection', async () => {
  const show = await start(false);
  await show(false);
  mocks.generation++;
  await show(true);
  const read = Promise.withResolvers<boolean>();
  mocks.refresh.mockReturnValueOnce(read.promise);
  report('retry');
  await advance();
  expect(allow()).toBeNull();
  expect(answerDecisionPermission(remoteApproval(), true)).toBe(false);
  read.resolve(true);
  await advance();
  expect(allow()).toBeTruthy();
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
});

it.each([false, true])('revalidates a cached retry across partner unmounts (failed refresh: %s)', async (failed) => {
  const { remoteProjectsStore: devices } = await vi.importActual<typeof import('@/features/device-link/remoteProjectsStore')>(
    '@/features/device-link/remoteProjectsStore',
  );
  mocks.realDevices = devices;
  devices.setDeviceSessions('pc', 'PC', [task.session]);
  await start();
  const initialRead = mocks.refresh.mock.calls.length;
  act(() => window.dispatchEvent(new Event('focus')));
  await advance();
  expect(mocks.refresh).toHaveBeenCalledTimes(initialRead + 1);
  expect(status()).toBe('retry');
  cleanup();

  devices.markDeviceDisconnected('pc');
  devices.setDeviceSessions('pc', 'PC', [task.session]);
  const read = Promise.withResolvers<boolean>();
  mocks.refresh.mockReturnValueOnce(read.promise);
  const view = render(<Harness listed />);
  await advance();
  const reopenedRead = Promise.withResolvers<boolean>();
  if (failed) {
    read.resolve(false);
    await advance();
    mocks.refresh.mockReturnValueOnce(reopenedRead.promise);
  }
  const refreshes = mocks.refresh.mock.calls.length;
  fireEvent.click(reminder()!);
  await advance(500);
  view.rerender(<Harness listed />);
  expect(allow()).toBeNull();
  expect(answerDecisionPermission(remoteApproval(), true)).toBe(false);
  expect(mocks.respond).toHaveBeenCalledTimes(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(refreshes + (failed ? 1 : 0));
  fireEvent.click(reminder()!);
  fireEvent.click(reminder()!);
  await advance(500);
  expect(mocks.refresh).toHaveBeenCalledTimes(refreshes + (failed ? 1 : 0));
  expect(allow()).toBeNull();
  (failed ? reopenedRead : read).resolve(true);
  await advance();
  expect(allow()).toBeTruthy();
  expect(mocks.respond).toHaveBeenCalledTimes(1);
  fireEvent.click(allow()!);
  expect(mocks.respond).toHaveBeenCalledTimes(2);
});

it('keeps an already confirmed retry within the same connection across repeated partner switches', async () => {
  const show = await start();
  await show(false);
  await show(true);
  expect(status()).toBe('retry');
  cleanup();
  mocks.refresh.mockResolvedValue(false);

  for (let i = 0; i < 2; i++) {
    render(<Harness listed />);
    await advance();
    fireEvent.click(reminder()!);
    await advance(500);
    expect(allow()).toBeTruthy();
    expect(mocks.respond).toHaveBeenCalledTimes(1);
    cleanup();
  }
});
