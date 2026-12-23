import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  getLatestMessageTodoState,
  isPlanUserBoundary,
} from '@cindy/maker-shared/message-render';

import { TodoListCard } from '@/components/chat/TodoListCard';
import { isStreamingTextOnlyUpdate } from '@/components/chat/streamingMessageProjection';
import type { ChatMessage } from '@/lib/makerChatStore';
import { cn } from '@/lib/utils';

const COMPLETED_PLAN_VISIBLE_MS = 2_000;

export interface PinnedPlanState {
  todoState: ReturnType<typeof getLatestMessageTodoState>;
  latestPlanUserBoundaryIndex: number;
}

export function createPinnedPlanStateProjection() {
  let previous:
    | { messages: readonly ChatMessage[]; taskHistoryMayBeIncomplete: boolean; state: PinnedPlanState }
    | undefined;
  return (messages: readonly ChatMessage[], taskHistoryMayBeIncomplete: boolean): PinnedPlanState => {
    if (
      previous &&
      previous.taskHistoryMayBeIncomplete === taskHistoryMayBeIncomplete &&
      isStreamingTextOnlyUpdate(previous.messages, messages)
    ) {
      previous = { ...previous, messages };
      return previous.state;
    }
    let latestPlanUserBoundaryIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (isPlanUserBoundary(messages[index])) {
        latestPlanUserBoundaryIndex = index;
        break;
      }
    }
    const state = {
      todoState: getLatestMessageTodoState(messages, { taskHistoryMayBeIncomplete }),
      latestPlanUserBoundaryIndex,
    };
    previous = { messages, taskHistoryMayBeIncomplete, state };
    return state;
  };
}

export function PinnedPlanPanel({
  sessionId,
  messages,
  animated,
  width,
  taskHistoryMayBeIncomplete = false,
  visible = true,
  streaming = false,
  inlinePlanVisibility,
  className,
}: {
  sessionId: string | null;
  messages: readonly ChatMessage[];
  animated: boolean;
  width: CSSProperties['width'];
  taskHistoryMayBeIncomplete?: boolean;
  visible?: boolean;
  streaming?: boolean;
  inlinePlanVisibility?: { key: string; visible: boolean } | null;
  className?: string;
}): React.ReactElement | null {
  const planStateProjection = useMemo(createPinnedPlanStateProjection, [sessionId]);
  const { todoState, latestPlanUserBoundaryIndex } = planStateProjection(
    messages,
    taskHistoryMayBeIncomplete,
  );
  const insertion = todoState.insertion;
  const planBelongsToLatestTurn =
    todoState.latestInsertionIndex < 0 ||
    latestPlanUserBoundaryIndex <= todoState.latestInsertionIndex;
  const allDone = Boolean(
    insertion &&
    insertion.todos.length > 0 &&
    insertion.todos.every((todo) => todo.status === 'completed'),
  );
  const codexPlanAlive =
    insertion?.source === 'codex' &&
    insertion.sealed !== true &&
    planBelongsToLatestTurn &&
    (streaming || insertion.turnFailed === true);
  const supersededPlan = !planBelongsToLatestTurn;
  const retired =
    Boolean(insertion) &&
    (insertion?.sealed === true || supersededPlan || (allDone && !codexPlanAlive));
  const completedAtMs =
    insertion?.sealedAtMs ?? insertion?.updatedAtMs ?? Date.parse(insertion?.createdAt ?? '');
  const persistedCompletionDeadlineMs =
    retired && Number.isFinite(completedAtMs) && completedAtMs <= Date.now()
      ? completedAtMs + COMPLETED_PLAN_VISIBLE_MS
      : null;
  const [fallbackCompletionVisibility, setFallbackCompletionVisibility] = useState<{
    identity: string;
    deadlineMs: number;
  } | null>(null);
  const completionIdentity = insertion ? `${sessionId ?? 'unknown'}:${insertion.key}` : null;
  const fallbackDeadlineMs =
    retired && fallbackCompletionVisibility?.identity === completionIdentity
      ? fallbackCompletionVisibility.deadlineMs
      : null;
  const rawDeadlineMs =
    persistedCompletionDeadlineMs !== null && fallbackDeadlineMs !== null
      ? Math.max(persistedCompletionDeadlineMs, fallbackDeadlineMs)
      : (persistedCompletionDeadlineMs ?? fallbackDeadlineMs);
  const deadlineFloorRef = useRef<{ identity: string; deadlineMs: number } | null>(null);
  const floor = deadlineFloorRef.current;
  const completionDeadlineMs =
    rawDeadlineMs !== null && floor && completionIdentity && floor.identity === completionIdentity
      ? Math.max(rawDeadlineMs, floor.deadlineMs)
      : rawDeadlineMs;
  useEffect(() => {
    if (completionDeadlineMs === null || !completionIdentity) return;
    const current = deadlineFloorRef.current;
    if (current?.identity === completionIdentity && current.deadlineMs >= completionDeadlineMs)
      return;
    deadlineFloorRef.current = { identity: completionIdentity, deadlineMs: completionDeadlineMs };
  }, [completionDeadlineMs, completionIdentity]);
  const snapshotIdentity = insertion
    ? JSON.stringify([
        sessionId ?? 'unknown',
        insertion.key,
        insertion.updatedAtMs ?? insertion.createdAt ?? null,
        insertion.todos.map((todo) => [todo.status, todo.content]),
      ])
    : null;
  const completedPlanExpired = Boolean(
    completionDeadlineMs !== null && completionDeadlineMs <= Date.now(),
  );
  const completionRetirementEnabled = inlinePlanVisibility === undefined;
  const completedInlinePlan = !completionRetirementEnabled && retired;
  const [hiddenInsertionKey, setHiddenInsertionKey] = useState<string | null>(null);
  const [dismissedSnapshotIdentity, setDismissedSnapshotIdentity] = useState<string | null>(null);

  useEffect(() => {
    if (!insertion || !retired) {
      setHiddenInsertionKey(null);
      setFallbackCompletionVisibility(null);
      return;
    }

    if (completionDeadlineMs === null) {
      setHiddenInsertionKey(null);
      setFallbackCompletionVisibility({
        identity: completionIdentity ?? insertion.key,
        deadlineMs: Date.now() + COMPLETED_PLAN_VISIBLE_MS,
      });
      return;
    }

    const remainingMs = Math.max(0, completionDeadlineMs - Date.now());
    if (remainingMs === 0) {
      setHiddenInsertionKey(insertion.key);
      return;
    }

    setHiddenInsertionKey(null);
    const timer = window.setTimeout(() => {
      setHiddenInsertionKey(insertion.key);
    }, remainingMs);
    return () => window.clearTimeout(timer);
  }, [retired, completionDeadlineMs, completionIdentity, insertion?.key]);

  const hiddenByInlinePlan =
    inlinePlanVisibility === null ||
    (inlinePlanVisibility?.key === insertion?.key && inlinePlanVisibility?.visible === true);

  if (
    !visible ||
    hiddenByInlinePlan ||
    !insertion ||
    insertion.todos.length < 2 ||
    completedInlinePlan ||
    (completionRetirementEnabled &&
      (completedPlanExpired || hiddenInsertionKey === insertion.key)) ||
    dismissedSnapshotIdentity === snapshotIdentity
  )
    return null;

  return (
    <div
      data-pinned-plan="true"
      className={cn('mb-1.5 flex h-8 w-auto max-w-full shrink-0 items-center', className)}
    >
      <TodoListCard
        key={insertion.key}
        todos={insertion.todos}
        animated={animated && !retired}
        maxWidth={width}
        onDismiss={() => setDismissedSnapshotIdentity(snapshotIdentity)}
      />
    </div>
  );
}
