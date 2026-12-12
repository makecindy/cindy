// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';

const navigate = vi.hoisted(() => vi.fn());
const forkAtMessage = vi.hoisted(() => vi.fn());
const saveDraft = vi.hoisted(() => vi.fn());
const emitRefresh = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const getSessionDeviceId = vi.hoisted(() => vi.fn());
const refreshRemoteDeviceSessions = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn());
const confirmThree = vi.hoisted(() => vi.fn());
const getForkCapabilities = vi.hoisted(() => vi.fn());
const requestFork = vi.hoisted(() => vi.fn());

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({
    t: (key: string, values?: { members?: string }) => values?.members ? key + ' ' + values.members : key,
  }),
}));

vi.mock('@/lib/httpClient', () => ({
  ApiError: class ApiError extends Error {
    code: string;

    constructor(code = 'UNKNOWN', status = 0, message = code) {
      super(message);
      void status;
      this.code = code;
    }
  },
}));

vi.mock('@/lib/sessionService', () => ({
  forkAtMessage, getForkCapabilities, requestFork,
}));
vi.mock('../components/chat/ForkTargetPicker', () => ({ ForkTargetPicker: () => null }));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft,
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitRefresh,
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: toastError, success: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId,
}));

vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions,
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm, confirmThree }),
}));

import { useForkAtMessage } from '../components/chat/useForkAtMessage';
import { SessionNavigationModeProvider } from '../features/cc-agent/embeddedSessionNavigation';
import { ApiError } from '@/lib/httpClient';

describe('useForkAtMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requestFork.mockReset();
    confirm.mockReset();
    confirmThree.mockReset();
    localStorage.clear();
    forkAtMessage.mockResolvedValue({ id: 'forked-session' });
    getSessionDeviceId.mockReturnValue(undefined);
    confirm.mockResolvedValue(true);
    getForkCapabilities.mockResolvedValue({});
    confirmThree.mockResolvedValue('cancel');
  });

  it('starts an ordinary request while a team receipt is pending', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, forkTeamContext: true, handoffMembers: ['Review'] });
    confirm.mockResolvedValueOnce(false);
    confirmThree.mockResolvedValueOnce('confirm').mockResolvedValueOnce('tertiary');
    requestFork.mockResolvedValueOnce({ state: 'pending' }).mockResolvedValueOnce({ state: 'complete', session: { id: 'old-team' } });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'lead', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    await act(async () => { await result.current(); });
    const [first, next] = requestFork.mock.calls.map(([request]) => request);
    expect(confirmThree).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmText: 'chat.forkRecovery.check' }));
    expect(next.action).toBe('create');
    expect(next.requestId).not.toBe(first.requestId);
    expect(next.forkTeamContext).toBeUndefined();
    expect(next.allowPluginHandoff).toBeUndefined();
    expect(requestFork).toHaveBeenCalledTimes(2);
  });

  it('retries only the last confirmed ordinary choice', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, forkTeamContext: true, handoffMembers: ['Review'] });
    confirm.mockResolvedValueOnce(false);
    confirmThree.mockResolvedValueOnce('confirm').mockResolvedValueOnce('tertiary').mockResolvedValueOnce('confirm');
    requestFork.mockResolvedValueOnce({ state: 'pending' }).mockResolvedValueOnce({state:'failed'}).mockResolvedValueOnce({state:'complete',session:{id:'another-team'}});
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'lead', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    await act(async () => { await result.current(); });
    const [first,,third] = requestFork.mock.calls.map(([request]) => request);
    expect(third.action).toBe('create');
    expect(third.forkTeamContext).toBeUndefined();
    expect(third.allowPluginHandoff).toBeUndefined();
    expect(third.requestId).not.toBe(first.requestId);
  });

  it.each(['confirm', 'tertiary', 'cancel'])('applies the collaboration fork choice %s', async choice => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, forkTeamContext: true, handoffMembers: ['Review'] });
    confirmThree.mockResolvedValue(choice);
    requestFork.mockResolvedValue({ state: 'complete', session: { id: 'forked' } });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'lead', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    expect(confirm).not.toHaveBeenCalled();
    expect(confirmThree.mock.calls[0]?.[0].description).toContain('forkTeamHandoff Review');
    if (choice === 'cancel') {
      expect(requestFork).not.toHaveBeenCalled();
      expect(localStorage.length).toBe(0);
    } else {
      expect(requestFork).toHaveBeenCalledTimes(1);
      expect(requestFork.mock.calls[0]![0].allowPluginHandoff).toBe(choice === 'confirm' || undefined);
      expect(requestFork.mock.calls[0]![0].forkTeamContext).toBe(choice === 'confirm' || undefined);
    }
  });

  it.each(['failed', 'not-sent'])('forgets %s before cancel so the anchor can fork again', async state => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockResolvedValueOnce({ state }).mockResolvedValueOnce({ state: 'complete', session: { id: 'fresh' } });
    const first = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await first.result.current(); });
    const initial = requestFork.mock.calls[0]![0];
    expect(localStorage.length).toBe(0);
    first.unmount();
    const reopened = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await reopened.result.current(); });
    expect(requestFork.mock.calls[1]![0].requestId).not.toBe(initial.requestId);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/fresh');
  });
  it('drops a failed handoff selection on cancel and returns to ordinary native fork', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockResolvedValueOnce({ state: 'failed' }).mockResolvedValueOnce({ state: 'complete', session: { id: 'native' } });
    confirmThree.mockResolvedValueOnce('tertiary').mockResolvedValueOnce('cancel');
    const target = { agentKind: 'pi', model: 'chosen', providerId: null, agentDeviceId: null };
    confirm.mockImplementation(async options => { options.content?.props.onChange(target); return true; });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    await act(async () => { await result.current(); });
    expect(requestFork.mock.calls[1]![0].target).toEqual(target);
    expect(requestFork.mock.calls[2]![0].target).toBeUndefined();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/native');
  });
  it('keeps a refused write recoverable with its original ID instead of assuming no child exists', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1 });
    requestFork.mockRejectedValueOnce(new ApiError('PERMISSION_DENIED', 0, 'access changed'))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'committed-before-refusal' } });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await expect(result.current()).rejects.toThrow('access changed'); });
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!).action).toBe('status');
    await act(async () => { await result.current(); });
    expect(requestFork.mock.calls[1]![0]).toEqual({ ...requestFork.mock.calls[0]![0], action: 'status' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/committed-before-refusal');
  });
  it('resets an old refused handoff after status confirms failure, so ordinary retry is native', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockRejectedValueOnce(new ApiError('PERMISSION_DENIED', 0, 'target refused'))
      .mockResolvedValueOnce({ state: 'failed' }).mockResolvedValueOnce({ state: 'complete', session: { id: 'native' } });
    confirmThree.mockResolvedValueOnce('tertiary').mockResolvedValueOnce('confirm');
    const target = { agentKind: 'pi', model: 'chosen', providerId: null, agentDeviceId: null };
    confirm.mockImplementation(async options => { options.content?.props.onChange(target); return true; });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await expect(result.current()).rejects.toThrow('target refused'); });
    await act(async () => { await result.current(); });
    expect(requestFork.mock.calls[2]![0]).toEqual({ ...requestFork.mock.calls[1]![0], action: 'status' });
    expect(requestFork.mock.calls[3]![0].target).toBeUndefined();
    expect(requestFork.mock.calls[3]![0].requestId).not.toBe(requestFork.mock.calls[1]![0].requestId);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/native');
  });
  it('finds a pending fork with the same request and navigates once', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockResolvedValueOnce({ state: 'pending' })
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'found-child' }, outcome: 'native' });
    confirmThree.mockResolvedValueOnce('confirm');
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    const [create, status] = requestFork.mock.calls.map(call => call[0]);
    expect(create.action).toBe('create');
    expect(status).toEqual({ ...create, action: 'status' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/found-child');
    expect(forkAtMessage).not.toHaveBeenCalled();
  });

  it('requires an explicit model choice before recovering an unavailable history', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'handoff-child' }, outcome: 'history-handoff' });
    confirmThree.mockResolvedValueOnce('tertiary');
    const target = { agentKind: 'pi', model: 'model-c', providerId: 'provider-c', agentDeviceId: null };
    confirm.mockImplementation(async options => {
      if (options.content) options.content.props.onChange(target);
      return true;
    });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    const [native, recovery] = requestFork.mock.calls.map(call => call[0]);
    expect(native.target).toBeUndefined();
    expect(recovery.target).toEqual(target);
    expect(recovery.requestId).not.toBe(native.requestId);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/handoff-child');
  });

  it('keeps the committed request when remote navigation preparation fails', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1 });
    getSessionDeviceId.mockReturnValue('task-computer');
    requestFork.mockResolvedValue({ state: 'complete', session: { id: 'existing-child' }, outcome: 'native' });
    refreshRemoteDeviceSessions.mockRejectedValueOnce(new Error('list response lost'));
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await expect(result.current()).rejects.toThrow('list response lost'); });
    await act(async () => { await result.current(); });
    expect(requestFork.mock.calls[1]![0].requestId).toBe(requestFork.mock.calls[0]![0].requestId);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/existing-child');
  });

  it('ignores a reply after switching the source task', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1 });
    let finish!: (value: unknown) => void;
    requestFork.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(({ id }) => useForkAtMessage({ sessionId: id, messageClientId: 'anchor' }),
      { initialProps: { id: 'first' } });
    let running!: Promise<void>;
    await act(async () => { running = result.current(); });
    rerender({ id: 'second' });
    await act(async () => { finish({ state: 'complete', session: { id: 'old-child' } }); await running; });
    expect(navigate).not.toHaveBeenCalled();
    expect(saveDraft).not.toHaveBeenCalled();
  });
  it('reuses the pending request ID after reopening the source task', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'found-after-reopen' }, outcome: 'native' });
    const first = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await first.result.current(); });
    const initial = requestFork.mock.calls[0]![0];
    first.unmount();
    const reopened = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await reopened.result.current(); });
    expect(requestFork.mock.calls[1]![0].requestId).toBe(initial.requestId);
    expect(requestFork.mock.calls[1]![0].action).toBe('status');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/found-after-reopen');
  });
  it('shows localized Codex preparation error on v1 and releases the request for native retry', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork
      .mockRejectedValueOnce(new ApiError('CODEX_FORK_STATE_UNAVAILABLE', 0, CODEX_RESUME_NOT_READY_WIRE_MESSAGE))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'retried-native' }, outcome: 'native' });
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await expect(result.current()).rejects.toThrow(CODEX_RESUME_NOT_READY_WIRE_MESSAGE); });
    expect(toastError).toHaveBeenCalledWith('chat.errorBanner.codexResumeNotReady');
    expect(confirmThree).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    await act(async () => { await result.current(); });
    expect(requestFork.mock.calls[1]![0].action).toBe('create');
    expect(requestFork.mock.calls[1]![0].requestId).not.toBe(requestFork.mock.calls[0]![0].requestId);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/retried-native');
  });
  it('clears saved status when the completed child was deleted (NOT_FOUND) so the next click forks fresh', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockRejectedValueOnce(new ApiError('NOT_FOUND', 0, 'Fork result is unavailable'))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'recreated' }, outcome: 'native' });
    const first = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await first.result.current(); });
    const initialId = requestFork.mock.calls[0]![0].requestId;
    first.unmount();
    const reopened = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await expect(reopened.result.current()).rejects.toThrow('Fork result is unavailable'); });
    expect(requestFork.mock.calls[1]![0]).toMatchObject({ requestId: initialId, action: 'status' });
    expect(localStorage.length).toBe(0);
    await act(async () => { await reopened.result.current(); });
    expect(requestFork.mock.calls[2]![0].action).toBe('create');
    expect(requestFork.mock.calls[2]![0].requestId).not.toBe(initialId);
    expect(requestFork.mock.calls[2]![0].target).toBeUndefined();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/recreated');
  });
  it('releases a confirmed remote-unavailable failure so retry starts a fresh create without polling status', async () => {
    getForkCapabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
    requestFork
      .mockRejectedValueOnce(new ApiError('PRECONDITION_FAILED', 0, '[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'native-after-retry' }, outcome: 'native' });
    confirmThree.mockResolvedValueOnce('confirm');
    const { result } = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await result.current(); });
    expect(requestFork).toHaveBeenCalledTimes(2);
    expect(requestFork.mock.calls[1]![0].action).toBe('create');
    expect(requestFork.mock.calls[1]![0].requestId).not.toBe(requestFork.mock.calls[0]![0].requestId);
    expect(confirmThree).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/native-after-retry');
  });
  it('keeps a saved uncertain request when the task computer no longer supports v1', async () => {
    getForkCapabilities.mockResolvedValueOnce({ forkRequestVersion: 1 }).mockResolvedValueOnce({});
    requestFork.mockResolvedValueOnce({ state: 'unknown' });
    const first = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await first.result.current(); });
    first.unmount();
    const reopened = renderHook(() => useForkAtMessage({ sessionId: 'source', messageClientId: 'anchor' }));
    await act(async () => { await reopened.result.current(); });
    expect(forkAtMessage).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(1);
    expect(toastError).toHaveBeenCalledWith('chat.forkRecovery.update');
  });

  it('forks when the target history message is stable', async () => {
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
        draftText: 'by the way',
      }),
    );

    await act(async () => {
      await result.current();
    });

    expect(forkAtMessage).toHaveBeenCalledWith('source-session', 'message-1');
    expect(saveDraft).toHaveBeenCalledWith('forked-session', {
      text: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'by the way' }],
          },
        ],
      },
      attachments: [],
    });
    expect(emitRefresh).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/cc-agent/forked-session');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('carries parsed quotes into the prefilled draft as inline chips', async () => {
    const draftDocument = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerQuote',
              attrs: {
                text: 'quoted line',
                sourcePath: 'src/a.ts',
                startLine: null,
                endLine: null,
              },
            },
            { type: 'text', text: 'body' },
          ],
        },
      ],
    };
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
        draftDocument,
      }),
    );

    await act(async () => {
      await result.current();
    });

    expect(saveDraft).toHaveBeenCalledWith('forked-session', {
      text: draftDocument,
      attachments: [],
    });
  });

  it('prefills quote-only messages (empty body must not skip saveDraft)', async () => {
    const draftDocument = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerQuote',
              attrs: {
                text: 'only quote',
                sourcePath: null,
                startLine: null,
                endLine: null,
              },
            },
          ],
        },
      ],
    };
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
        draftDocument,
      }),
    );

    await act(async () => {
      await result.current();
    });

    expect(saveDraft).toHaveBeenCalledWith('forked-session', {
      text: draftDocument,
      attachments: [],
    });
  });

  it('blocks when the target message itself is unstable', async () => {
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
        forkBlocked: true,
      }),
    );

    await act(async () => {
      await result.current();
    });

    expect(forkAtMessage).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith('chat.userMessage.forkBusy');
  });

  it('does not fork or navigate from a sidebar-embedded session view', async () => {
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(SessionNavigationModeProvider, { mode: 'sidebar-embedded', children });
    const { result } = renderHook(
      () =>
        useForkAtMessage({
          sessionId: 'worker-session',
          messageClientId: 'message-1',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current();
    });

    expect(forkAtMessage).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('shows the Codex state diagnostic when fork preparation fails', async () => {
    forkAtMessage.mockRejectedValueOnce(
      new ApiError('CODEX_FORK_STATE_UNAVAILABLE', 0, 'rollout missing'),
    );
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
      }),
    );

    await act(async () => {
      await expect(result.current()).rejects.toThrow('rollout missing');
    });

    expect(toastError).toHaveBeenCalledWith('chat.userMessage.forkErrors.codexStateUnavailable');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('shows the localized retry message when safe fork preparation is blocked', async () => {
    forkAtMessage.mockRejectedValueOnce(
      new ApiError('CODEX_FORK_STATE_UNAVAILABLE', 0, CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
    );
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
      }),
    );

    await act(async () => {
      await expect(result.current()).rejects.toThrow(CODEX_RESUME_NOT_READY_WIRE_MESSAGE);
    });

    expect(toastError).toHaveBeenCalledWith('chat.errorBanner.codexResumeNotReady');
    expect(toastError).not.toHaveBeenCalledWith(
      'chat.userMessage.forkErrors.codexStateUnavailable',
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_capacity] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.capacity',
    ],
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_rate] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.rate',
    ],
    [
      '[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] per-device limit reached',
      'chat.remoteError.REMOTE_AGENT_DEVICE_LIMIT',
    ],
    [
      '[REMOTE_AGENT_BUSY] too many running tasks',
      'chat.remoteError.REMOTE_AGENT_BUSY',
    ],
  ])('maps fork status failure %s to %s', async (wireError, expectedKey) => {
    getForkCapabilities.mockResolvedValueOnce({ forkRequestVersion: 1, historyHandoff: true });
    requestFork
      .mockResolvedValueOnce({ state: 'pending' })
      .mockRejectedValueOnce(new Error(wireError));
    confirmThree.mockResolvedValueOnce('confirm');
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
      }),
    );

    await act(async () => {
      await expect(result.current()).rejects.toThrow(wireError);
    });

    expect(toastError).toHaveBeenCalledWith(expectedKey);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_capacity] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.capacity',
    ],
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_rate] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.rate',
    ],
    [
      '[REMOTE_AGENT_UNAVAILABLE] offline',
      'chat.forkRecovery.unavailableDescription',
    ],
  ])('shows %s recovery reason in v1 create confirm dialog (%s)', async (wireError, expectedDescription) => {
    getForkCapabilities.mockResolvedValueOnce({ forkRequestVersion: 1, historyHandoff: true });
    requestFork.mockRejectedValueOnce(new Error(wireError));
    confirmThree.mockResolvedValueOnce('cancel');
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
      }),
    );

    await act(async () => {
      await result.current();
    });

    expect(confirmThree).toHaveBeenCalledWith(expect.objectContaining({
      description: expectedDescription,
    }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_capacity] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.capacity',
    ],
    [
      '[REMOTE_AGENT_BUSY] too many running tasks',
      'chat.remoteError.REMOTE_AGENT_BUSY',
    ],
    [
      '[REMOTE_AGENT_PEER_TOO_OLD] update host',
      'chat.forkRecovery.update',
    ],
  ])('maps legacy forkAtMessage failure %s to %s', async (wireError, expectedToast) => {
    getForkCapabilities.mockResolvedValueOnce({});
    forkAtMessage.mockRejectedValueOnce(new Error(wireError));
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
      }),
    );

    await act(async () => {
      await result.current();
    });

    expect(toastError).toHaveBeenCalledWith(expectedToast);
    expect(navigate).not.toHaveBeenCalled();
  });
});
