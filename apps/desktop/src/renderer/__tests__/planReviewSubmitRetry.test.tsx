// @vitest-environment jsdom

import { useState, useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p data-testid="plan-body">{content}</p>,
}));
vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
  aroundClientId: vi.fn(async () => []),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ agentKind: 'codex', workingDir: '/repo' })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

import { PlanReviewCards } from '@/components/new-chat/PlanReviewCards';
import { makerChatStore, type PlanViewerState } from '@/lib/makerChatStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { toast } from '@/lib/toast';

const SESSION_ID = 'plan-review-submit-retry';
const COMMENT = 'Split this step';

type Receipt = { accepted: boolean };
type Decision = { behavior: string; dismissed?: boolean; reason?: string };

const resolveInteraction = vi.fn<(requestId: string, decision: Decision) => Promise<Receipt>>();
let waitingPlans: Array<{ request: Record<string, unknown>; persistId: string }> = [];
let emitRequest: (data: unknown) => void = () => undefined;

function installElectronBridge() {
  const maker = new Proxy<Record<string, unknown>>({
    input: {
      getProjection: async (sessionId: string) => ({
        sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
        queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
        error: null, recovery: null, errorRetryText: null,
      }),
    },
    onInteractionRequest: (callback: typeof emitRequest) => {
      emitRequest = callback;
      return () => undefined;
    },
    getPendingInteractions: async () => waitingPlans,
    resolveInteraction,
    listActive: async () => [],
  }, {
    get: (target, key: string) =>
      target[key] ?? (key.startsWith('on') ? () => () => undefined : async () => ({})),
  });
  Object.assign(window, {
    electronAPI: { platform: 'darwin', maker, localDb: { messages: { onCreated: () => () => undefined } } },
  });
}

function PlanPane() {
  const state = useSyncExternalStore(
    (listener) => makerChatStore.subscribe(SESSION_ID, listener),
    () => makerChatStore.getSnapshot(SESSION_ID),
  );
  const [viewerState, setViewerState] = useState<PlanViewerState>('expanded');
  if (!state.pendingPlanReview) return <p>settled</p>;
  return (
    <PlanReviewCards
      pending={state.pendingPlanReview}
      onAnnotationsChange={(requestId, annotations) =>
        makerChatStore.setPlanReviewAnnotations(SESSION_ID, requestId, annotations)}
      viewerState={viewerState}
      workingDir="/repo"
      lastExpandedState="expanded"
      onStateChange={setViewerState}
      onCancel={(requestId) => makerChatStore.cancelPlanReview(SESSION_ID, requestId)}
      onRespond={(requestId, approved, feedback) =>
        makerChatStore.respondToPlanReview(SESSION_ID, requestId, approved, feedback)}
    />
  );
}

function showPlan(requestId: string) {
  const request = { kind: 'plan_review', requestId, plan: `Plan ${requestId}`, planFilePath: '/repo/plan.md' };
  waitingPlans = [{ request, persistId: `message-${requestId}` }];
  act(() => emitRequest({ sessionId: SESSION_ID, request, persistId: `message-${requestId}` }));
}

function addComment() {
  const body = screen.getByTestId('plan-body');
  const range = document.createRange();
  range.selectNodeContents(body);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  act(() => { document.dispatchEvent(new Event('selectionchange')); });
  fireEvent.mouseUp(body);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.addComment' }));
  fireEvent.change(screen.getByPlaceholderText('newChat.planReview.commentPlaceholder'), {
    target: { value: COMMENT },
  });
  fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.saveComment' }));
}

const approveButton = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.planReview.approve' });
const sendButton = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.planReview.submitFeedbackAria' });
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function deferReceipt() {
  let settle!: (receipt: Receipt) => void;
  resolveInteraction.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  return (receipt: Receipt) => settle(receipt);
}

beforeEach(() => {
  resolveInteraction.mockReset().mockResolvedValue({ accepted: true });
  installElectronBridge();
  makerChatStore.initGlobalListeners();
  makerChatStore.setSessionRuntime(SESSION_ID, { agentKind: 'codex' });
  render(<PlanPane />);
});

afterEach(() => {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(SESSION_ID);
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('plan review submission recovery', () => {
  const failures = {
    disconnected: () => Promise.reject(new Error('offline')),
    'not accepted': () => Promise.resolve({ accepted: false }),
  };

  it.each([
    ['approve', 'disconnected', 'Enter', { behavior: 'allow' }],
    ['approve', 'not accepted', 'Enter', { behavior: 'allow' }],
    ['cancel', 'disconnected', 'Escape', { dismissed: true }],
    ['cancel', 'not accepted', 'Escape', { dismissed: true }],
  ] as const)('re-enables the shortcut and buttons after %s is %s', async (_action, failure, key, decision) => {
    showPlan('plan-1');
    resolveInteraction.mockImplementationOnce(failures[failure]);

    fireEvent.keyDown(document.body, { key });
    expect(approveButton().disabled).toBe(true);
    await flush();

    expect(toast.warning).toHaveBeenCalled();
    expect(approveButton().disabled).toBe(false);
    fireEvent.keyDown(document.body, { key });
    await flush();

    expect(resolveInteraction).toHaveBeenCalledTimes(2);
    expect(resolveInteraction.mock.calls[1]).toEqual(['plan-1', expect.objectContaining(decision)]);
    expect(screen.getByText('settled')).toBeTruthy();
  });

  it.each(['disconnected', 'not accepted'] as const)(
    'keeps comments when feedback is %s and sends them on retry', async (failure) => {
      showPlan('plan-1');
      addComment();
      resolveInteraction.mockImplementationOnce(failures[failure]);

      fireEvent.click(sendButton());
      await flush();

      expect(screen.getByText(COMMENT)).toBeTruthy();
      fireEvent.click(sendButton());
      await flush();

      expect(resolveInteraction).toHaveBeenCalledTimes(2);
      expect(resolveInteraction.mock.calls[1][1].reason).toContain(COMMENT);
      expect(screen.getByText('settled')).toBeTruthy();
    },
  );

  it('retries the submitted edit instead of the old saved comment after reopening', async () => {
    showPlan('plan-1');
    addComment();
    fireEvent.click(screen.getByLabelText('newChat.planReview.editComment'));
    fireEvent.change(screen.getByLabelText('newChat.planReview.editCommentPlaceholder'), {
      target: { value: 'Keep this step together' },
    });
    resolveInteraction.mockResolvedValueOnce({ accepted: false });
    fireEvent.click(sendButton());
    await flush();
    const first = resolveInteraction.mock.calls[0];
    expect(first[1].reason).toContain('Keep this step together');
    expect(first[1].reason).not.toContain(COMMENT);
    cleanup();
    render(<PlanPane />);
    expect(screen.getByText('Keep this step together')).toBeTruthy();
    expect(resolveInteraction).toHaveBeenCalledTimes(1);
    fireEvent.click(sendButton());
    await flush();
    expect(resolveInteraction.mock.calls[1]).toEqual(first);
  });

  it('keeps comments when approving or cancelling fails', async () => {
    showPlan('plan-1');
    addComment();
    for (const key of ['Enter', 'Escape']) {
      resolveInteraction.mockImplementationOnce(failures.disconnected);
      fireEvent.keyDown(document.body, { key });
      await flush();
      expect(screen.getByText(COMMENT)).toBeTruthy();
    }
    expect(resolveInteraction).toHaveBeenCalledTimes(2);
  });

  it('recovers after no receipt arrives in time', async () => {
    showPlan('plan-1');
    vi.useFakeTimers();
    deferReceipt();
    fireEvent.click(approveButton());
    await act(async () => { await vi.advanceTimersByTimeAsync(14_000); });
    expect(approveButton().disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
    expect(approveButton().disabled).toBe(false);
  });

  it('recovers when the remote connection is dropped before the submission fails', async () => {
    showPlan('plan-1');
    const origin = vi.spyOn(remoteProjectsStore, 'getSessionDeviceId');
    const settle = deferReceipt();
    fireEvent.click(approveButton());
    origin.mockReturnValue('another-connection');
    settle({ accepted: false });
    await flush();
    expect(approveButton().disabled).toBe(false);
  });

  it.each(['accepted', 'not accepted', 'disconnected'] as const)(
    'keeps the pending feedback locked across remount until the receipt is %s', async (result) => {
      showPlan('plan-1');
      addComment();
      const receipt = Promise.withResolvers<Receipt>();
      resolveInteraction.mockReturnValueOnce(receipt.promise);
      fireEvent.click(sendButton());
      const first = resolveInteraction.mock.calls[0];
      expect(first[1].reason).toContain(COMMENT);
      cleanup();
      render(<PlanPane />);

      expect(approveButton().disabled).toBe(true);
      expect(sendButton().disabled).toBe(true);
      fireEvent.click(sendButton());
      fireEvent.click(approveButton());
      fireEvent.keyDown(document.body, { key: 'Enter' });
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(resolveInteraction).toHaveBeenCalledTimes(1);

      if (result === 'disconnected') receipt.reject(new Error('offline'));
      else receipt.resolve({ accepted: result === 'accepted' });
      await flush();
      if (result !== 'accepted') {
        expect(screen.getByText(COMMENT)).toBeTruthy();
        expect(sendButton().disabled).toBe(false);
        expect(resolveInteraction).toHaveBeenCalledTimes(1);
        fireEvent.click(sendButton());
        await flush();
        expect(resolveInteraction).toHaveBeenCalledTimes(2);
        expect(resolveInteraction.mock.calls[1]).toEqual(first);
      }
      expect(screen.getByText('settled')).toBeTruthy();
      showPlan('plan-2');
      expect(screen.queryByText(COMMENT)).toBeNull();
    },
  );

  it('isolates matching request IDs across sessions and releases comments on purge', () => {
    showPlan('plan-1');
    addComment();
    const other = 'other-plan-session';
    try {
      act(() => emitRequest({ sessionId: other, ...waitingPlans[0] }));
      const second = makerChatStore.getSnapshot(other).pendingPlanReview;
      expect(second?.requestId).toBe('plan-1');
      expect(second?.annotations).toBeUndefined();
      expect(screen.getByText(COMMENT)).toBeTruthy();
      cleanup();
      makerChatStore.purgeSession(SESSION_ID);
      render(<PlanPane />);
      showPlan('plan-1');
      expect(screen.queryByText(COMMENT)).toBeNull();
    } finally {
      makerChatStore.purgeSession(other);
    }
  });

  it('discards saved comments when cancellation is accepted', async () => {
    showPlan('plan-1');
    addComment();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await flush();
    expect(screen.getByText('settled')).toBeTruthy();
    showPlan('plan-1');
    expect(screen.queryByText(COMMENT)).toBeNull();
  });

  it.each([true, false])('ignores a late result (accepted: %s) for an earlier plan', async (accepted) => {
    showPlan('plan-1');
    addComment();
    const settleFirst = deferReceipt();
    fireEvent.click(approveButton());
    showPlan('plan-2');
    expect(screen.queryByText(COMMENT)).toBeNull();
    expect(approveButton().disabled).toBe(false);
    addComment();
    const settleSecond = deferReceipt();
    fireEvent.click(sendButton());

    act(() => makerChatStore.setPlanReviewAnnotations(SESSION_ID, 'plan-1', []));
    settleFirst({ accepted });
    await flush();
    expect(approveButton().disabled).toBe(true);
    expect(screen.getByText(COMMENT)).toBeTruthy();
    expect(makerChatStore.getSnapshot(SESSION_ID).pendingPlanReview?.requestId).toBe('plan-2');

    settleSecond({ accepted: false });
    await flush();
    expect(approveButton().disabled).toBe(false);
    expect(screen.getByText(COMMENT)).toBeTruthy();
  });
});
