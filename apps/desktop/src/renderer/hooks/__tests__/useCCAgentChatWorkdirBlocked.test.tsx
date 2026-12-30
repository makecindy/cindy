// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCCAgentChat } from '@/hooks/useCCAgentChat';
import { makerChatStore } from '@/lib/makerChatStore';
import type { AgentInputProjection } from '../../../shared/agentInputQueue';

const SID = 'workdir-blocked-queue-head';

const projection = (extra: Partial<AgentInputProjection> = {}): AgentInputProjection => ({
  sessionId: SID,
  turnInProgress: false,
  pendingQueue: [],
  steeringQueueClientIds: [],
  queuePaused: false,
  queueExpanded: false,
  queueInteractionLocks: [],
  queueEditLocks: [],
  queueAbortPending: false,
  error: null,
  recovery: null,
  errorRetryText: null,
  credentialSwitchWait: null,
  ...extra,
});

const queued = {
  clientId: 'queued-1',
  text: 'unsent message',
  chatMessage: { clientId: 'queued-1', role: 'user' as const, content: 'unsent message' },
} as unknown as NonNullable<AgentInputProjection['pendingQueue']>[number];

describe('useCCAgentChat with a workdir-blocked queue head', () => {
  let pushProjection: (projection: AgentInputProjection) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    const empty = projection();
    const api = {
      maker: {
        onEvent: () => () => undefined,
        onInputProjection: (cb: (projection: AgentInputProjection) => void) => {
          pushProjection = cb;
          return () => undefined;
        },
        input: {
          getProjection: vi.fn(() => new Promise<AgentInputProjection>(() => undefined)),
          clearError: vi.fn(async () => ({ projection: empty })),
        },
        onStatusChanged: () => () => undefined,
        onInteractionRequest: () => () => undefined,
        onInteractionDismissed: () => () => undefined,
        getPendingInteractions: vi.fn(async () => []),
        persistTurnErrorDeferred: vi.fn(async () => undefined),
      },
      localDb: {
        sessions: {
          get: vi.fn(() => new Promise(() => undefined)),
        },
        messages: {
          list: vi.fn(() => new Promise(() => undefined)),
          listPage: vi.fn(() => new Promise(() => undefined)),
          onMessagesDeleted: () => () => undefined,
        },
        onSessionErrorPersisted: () => () => undefined,
      },
      deviceLink: {
        onStatusChanged: () => () => undefined,
        onPresenceChanged: () => () => undefined,
      },
    };
    (window as unknown as { electronAPI?: unknown }).electronAPI = api;
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    cleanup();
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops treating the composer as busy once the missing workdir blocks the queue head', () => {
    const { result } = renderHook(
      () => useCCAgentChat(SID, undefined, { chatRealtime: true, streamTextToShell: false }),
    );
    expect(result.current.isAgentBusy).toBe(false);

    act(() => pushProjection(projection({ pendingQueue: [queued] })));
    expect(result.current.isAgentBusy).toBe(true);

    act(() => pushProjection(projection({
      pendingQueue: [queued],
      error: `WORKDIR_MISSING: working directory is missing for session ${SID}`,
      errorRetryText: 'unsent message',
      recovery: { kind: 'queue-head', clientId: 'queued-1', workdirFailureId: 'failure-1' },
    })));
    expect(result.current.isAgentBusy).toBe(false);
  });
});
