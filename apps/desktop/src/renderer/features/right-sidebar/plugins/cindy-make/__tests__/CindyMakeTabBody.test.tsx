// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatSessionFileValue } from '@/components/chat/ChatSessionFileContext';
import type { TabKindHostContext } from '../../../types';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/cindy-make/CindyMakePreflightDialog', () => ({ CindyMakePreflightDialog: () => null }));
vi.mock('@/lib/messageService', () => ({ list: vi.fn(async (sessionId: string) => [{
  id: `row-${sessionId}`, sessionId, clientId: `row-${sessionId}`, role: 'assistant',
  content: `history:${sessionId}`, createdAt: '2026-11-12T00:00:00Z', toolUseId: null, agentMeta: null,
}]) }));
vi.mock('@/lib/sessionService', () => ({ get: vi.fn(async () => ({ agentKind: 'codex', remoteHostId: null })) }));
vi.mock('@/voice-input/useFieldVoiceInput', () => ({ useFieldVoiceInput: () => ({ displayText: '', buttonProps: {}, noticeProps: {} }) }));
vi.mock('@/voice-input/VoiceInputButton', () => ({ VoiceInputButton: () => null }));
vi.mock('@/voice-input/FieldVoiceInputNotice', () => ({ FieldVoiceInputNotice: () => null }));
// 消息列表本身很重；这里只保留它构造会话文件上下文的那一步，看侧栏给出的执行端是否让
// 本地-only 能力(嵌入媒体的任务目录搜索)按归属开关。
vi.mock('@/components/chat/MessageStream', () => ({
  MessageStream: (props: { sessionId: string; workingDir: string; remoteHostId?: string | null; ownerDeviceId?: string | null; messages: Array<{ content: string }> }) => {
    const value = useChatSessionFileValue(props.sessionId, props.workingDir, props.remoteHostId, props.ownerDeviceId);
    return <div data-testid="stream" data-local-confirmed={String(value.localConfirmed)} data-origin={value.origin.kind}>{props.messages.map(row => row.content).join('|')}</div>;
  },
}));

import { CindyMakeTabBody } from '../CindyMakeTabBody';
import { makerChatStore } from '@/lib/makerChatStore';
import * as messageService from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

let onPatched: ((payload: { sessionId: string; patch: Partial<Session> }) => void) | undefined;
const hiddenListeners = new Set<(hidden: boolean) => void>();
function projection(sessionId: string) {
  return { sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
    queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
    error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null };
}
const subscribe = () => () => {};
const remoteInvoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
  const sessionId = args[0] as string;
  if (channel === 'local-db:messages:view') throw new Error('UNSUPPORTED_CAPABILITY');
  if (channel === 'local-db:messages:list') return messageService.list(sessionId);
  if (channel === 'local-db:sessions:get') return sessionService.get(sessionId);
  if (channel === 'maker:input:get-projection') return projection(sessionId);
  if (channel === 'maker:get-pending-interactions') return [];
  throw new Error(`Unexpected remote channel: ${channel}`);
});
const owner = { remoteHostId: null, deviceLinkDeviceId: null };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  __resetStickySessionOriginForTest();
  ownerTesting.reset();
  setDataOwnerGeneration('owner-a');
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    maker: {
      input: { getProjection: vi.fn(async (sessionId: string) => projection(sessionId)) },
      onEvent: subscribe, onStatusChanged: subscribe, onInputProjection: subscribe,
      onInteractionRequest: subscribe, onInteractionDismissed: subscribe,
      getPendingInteractions: vi.fn(async () => []),
    },
    localDb: {
      sessionsPush: { onPatched: (callback: typeof onPatched) => {
        onPatched = callback;
        return () => { onPatched = undefined; };
      } },
      messages: { onCreated: subscribe, onDeleted: subscribe, onErrorPersisted: subscribe },
    },
    deviceLink: { invoke: remoteInvoke, onRemotePush: subscribe, onStatusChanged: subscribe, onPresenceChanged: subscribe },
    onWindowHiddenChange: (callback: (hidden: boolean) => void) => {
      hiddenListeners.add(callback);
      return () => { hiddenListeners.delete(callback); };
    },
  } });
  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession('s1');
  makerChatStore.purgeSession('s2');
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  ownerTesting.reset();
  hiddenListeners.clear();
  document.documentElement.removeAttribute('data-app-hidden');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function archive(sessionId = 's1') {
  act(() => onPatched?.({ sessionId, patch: { status: 'archived' } }));
}


function ctx(owner: Pick<TabKindHostContext, 'remoteHostId' | 'deviceLinkDeviceId'>): TabKindHostContext {
  return {
    tabId: 'tab', sessionId: 's1', workdir: '/task', patchState: () => {}, onVisibilityChange: () => {},
    setCloseInterceptor: () => () => {}, ...owner,
  };
}

describe('CindyMakeTabBody task ownership', () => {

  it.each([
    ['a confirmed-local task', { remoteHostId: null, deviceLinkDeviceId: null }, 'true', 'local'],
    ['a task on another device', { remoteHostId: null, deviceLinkDeviceId: 'mac-a' }, 'false', 'local'],
    ['a task whose device is not resolved yet', { remoteHostId: null, deviceLinkDeviceId: undefined }, 'false', 'local'],
    ['an SSH task', { remoteHostId: 'host-1', deviceLinkDeviceId: null }, 'false', 'ssh'],
  ] as const)('passes the host ownership of %s to the message stream', async (_label, owner, localConfirmed, origin) => {
    await act(async () => render(<CindyMakeTabBody state={{ taskSessionId: null }} ctx={ctx(owner)} active={false} />));
    const stream = screen.getByTestId('stream');
    expect(stream.getAttribute('data-local-confirmed')).toBe(localConfirmed);
    expect(stream.getAttribute('data-origin')).toBe(origin);
  });
});

// PR #15073 / review 4780619842: the actual mounted body must own a view only
// while shown. Store-only tests did not exercise this consumer. One persisted
// row + one authoritative archive push reproduces the blank local tab (unit).
describe('CindyMakeTabBody visible archive lifecycle', () => {
  it.each(['tab', 'shell', 'native', 'document', 'unmount'] as const)(
    'retains a visible local archive, releases on %s hide, and reloads when reopened', async (hide) => {
      const props = { state: { taskSessionId: null }, ctx: ctx(owner), active: true, shellVisible: true };
      const view = await act(async () => render(<CindyMakeTabBody {...props} />));
      expect(screen.getByTestId('stream').textContent).toBe('history:s1');
      archive();
      expect(screen.getByTestId('stream').textContent).toBe('history:s1');
      expect(makerChatStore.__hasSessionForTest('s1')).toBe(true);
      act(() => {
        if (hide === 'tab') view.rerender(<CindyMakeTabBody {...props} active={false} />);
        if (hide === 'shell') view.rerender(<CindyMakeTabBody {...props} shellVisible={false} />);
        if (hide === 'native') for (const callback of hiddenListeners) callback(true);
        if (hide === 'document') {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        }
        if (hide === 'unmount') view.unmount();
      });
      expect(makerChatStore.__hasSessionForTest('s1')).toBe(false);
      const reads = vi.mocked(messageService.list).mock.calls.length;
      makerChatStore.ensureInitialMessages('s1'); // background prefetch must not reopen
      expect(makerChatStore.__hasSessionForTest('s1')).toBe(false);
      expect(messageService.list).toHaveBeenCalledTimes(reads);
      await act(async () => {
        if (hide === 'native') for (const callback of hiddenListeners) callback(false);
        if (hide === 'document') {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
          document.dispatchEvent(new Event('visibilitychange'));
        }
        if (hide === 'unmount') render(<CindyMakeTabBody {...props} />);
        else view.rerender(<CindyMakeTabBody {...props} />);
      });
      expect(screen.getByTestId('stream').textContent).toBe('history:s1');
      expect(messageService.list).toHaveBeenCalledTimes(reads + 1);
    },
  );

  it.each(['tab', 'shell', 'native', 'document'] as const)('does not pin or load an initially %s-hidden spare tab', async (hide) => {
    if (hide === 'native') document.documentElement.setAttribute('data-app-hidden', '');
    if (hide === 'document') Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const props = { state: { taskSessionId: null }, ctx: ctx(owner), active: hide !== 'tab', shellVisible: hide !== 'shell' };
    const view = await act(async () => render(<CindyMakeTabBody {...props} />));
    expect(messageService.list).not.toHaveBeenCalled();
    archive();
    expect(makerChatStore.__hasSessionForTest('s1')).toBe(false);
    await act(async () => {
      document.documentElement.removeAttribute('data-app-hidden');
      if (hide === 'native') for (const callback of hiddenListeners) callback(false);
      if (hide === 'document') {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      }
      view.rerender(<CindyMakeTabBody {...props} active shellVisible />);
    });
    expect(screen.getByTestId('stream').textContent).toBe('history:s1');
  });

  it('keeps a shown but unfocused window protected', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await act(async () => render(<CindyMakeTabBody state={{ taskSessionId: null }} ctx={ctx(owner)} />));
    act(() => window.dispatchEvent(new Event('blur')));
    archive();
    expect(screen.getByTestId('stream').textContent).toBe('history:s1');
  });

  it('releases the previous session when the host switches tasks', async () => {
    const view = await act(async () => render(<CindyMakeTabBody state={{ taskSessionId: null }} ctx={ctx(owner)} />));
    archive();
    await act(async () => view.rerender(<CindyMakeTabBody state={{ taskSessionId: null }} ctx={{ ...ctx(owner), sessionId: 's2' }} />));
    expect(makerChatStore.__hasSessionForTest('s1')).toBe(false);
    expect(screen.getByTestId('stream').textContent).toBe('history:s2');
  });

  it('keeps remote ownership immune to local archive pushes and reconciles on visible return', async () => {
    remoteProjectsStore.setDeviceSessions('device-1', 'Remote', [{ id: 's1', status: 'active', title: 'Remote task' } as Session]);
    const props = { state: { taskSessionId: null }, ctx: ctx({ ...owner, deviceLinkDeviceId: 'device-1' }) };
    const view = await act(async () => render(<CindyMakeTabBody {...props} />));
    expect(screen.getByTestId('stream').textContent).toBe('history:s1');
    archive();
    expect(screen.getByTestId('stream').textContent).toBe('history:s1');
    act(() => view.rerender(<CindyMakeTabBody {...props} active={false} />));
    expect(makerChatStore.__hasSessionForTest('s1')).toBe(true);
    const reads = remoteInvoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list').length;
    await act(async () => view.rerender(<CindyMakeTabBody {...props} active />));
    expect(screen.getByTestId('stream').textContent).toBe('history:s1');
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list').length).toBeGreaterThan(reads);
  });

});
