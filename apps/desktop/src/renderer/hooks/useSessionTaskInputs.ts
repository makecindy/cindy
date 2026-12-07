/**
 * 订阅一个会话的 (messages, taskUpdates, isStreaming) 三元组(轻量选择器)。
 *
 * 后台任务面板与状态栏「后台命令」浮层共用:只挑这三个引用比对缓存,不走
 * useCCAgentChat 的重快照路径,流式文本等高频字段变更不触发重渲。
 * paused=true(不可见)时订阅挂空;恢复时 subscribe 引用变化触发 React 重订阅并
 * 重读快照,数据自动追平。
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';

import { makerChatStore, EMPTY_TASK_UPDATES } from '@/lib/makerChatStore';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

export interface SessionTaskInputs {
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
  isStreaming: boolean;
}

const EMPTY_MESSAGES: ChatMessage[] = [];
/** 无 sessionId 时的稳定空快照(useSyncExternalStore 要求引用稳定)。 */
const EMPTY_INPUTS: SessionTaskInputs = {
  messages: EMPTY_MESSAGES,
  taskUpdates: EMPTY_TASK_UPDATES,
  isStreaming: false,
};

export function useSessionTaskInputs(sessionId: string | null, paused: boolean): SessionTaskInputs {
  const cacheRef = useRef<{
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
    const cached = cacheRef.current;
    // 三个引用全等 → 返回缓存快照,React Object.is 短路,避免无关字段变更引发重渲。
    if (
      cached &&
      cached.messages === s.messages &&
      cached.taskUpdates === s.taskUpdates &&
      cached.isStreaming === s.isStreaming
    ) {
      return cached.snapshot;
    }
    const snapshot: SessionTaskInputs = {
      messages: s.messages,
      // taskUpdates 类型上可缺省(历史快照形态),缺省回落稳定空 Map。
      taskUpdates: s.taskUpdates ?? EMPTY_TASK_UPDATES,
      isStreaming: s.isStreaming,
    };
    cacheRef.current = { ...snapshot, snapshot };
    return snapshot;
  }, [sessionId]);

  return useSyncExternalStore(subscribeStore, getInputs);
}
