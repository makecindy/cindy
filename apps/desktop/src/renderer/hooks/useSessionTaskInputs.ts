import { useCallback, useRef, useSyncExternalStore } from 'react';

import { isStreamingContentOnlyUpdate } from '@/components/chat/streamingMessageProjection';
import { makerChatStore, EMPTY_TASK_UPDATES } from '@/lib/makerChatStore';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

export interface SessionTaskInputs {
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
  isStreaming: boolean;
}

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_INPUTS: SessionTaskInputs = {
  messages: EMPTY_MESSAGES,
  taskUpdates: EMPTY_TASK_UPDATES,
  isStreaming: false,
};

export function useSessionTaskInputs(sessionId: string | null, paused: boolean): SessionTaskInputs {
  const cacheRef = useRef<{
    sessionId: string;
    messages: ChatMessage[];
    taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
    isStreaming: boolean;
    snapshot: SessionTaskInputs;
  } | null>(null);

  const subscribeStore = useCallback(
    (cb: () => void) => {
      if (!sessionId || paused) return () => {};
      return makerChatStore.subscribe(sessionId, cb);
    },
    [sessionId, paused],
  );

  const getInputs = useCallback((): SessionTaskInputs => {
    if (!sessionId) return EMPTY_INPUTS;
    const s = makerChatStore.getSnapshot(sessionId);
    const taskUpdates = s.taskUpdates ?? EMPTY_TASK_UPDATES;
    const cached = cacheRef.current;
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.taskUpdates === taskUpdates &&
      cached.isStreaming === s.isStreaming &&
      (cached.messages === s.messages || isStreamingContentOnlyUpdate(cached.messages, s.messages))
    ) {
      return cached.snapshot;
    }
    const snapshot: SessionTaskInputs = {
      messages: s.messages,
      taskUpdates,
      isStreaming: s.isStreaming,
    };
    cacheRef.current = { sessionId, ...snapshot, snapshot };
    return snapshot;
  }, [sessionId]);

  return useSyncExternalStore(subscribeStore, getInputs);
}
