import { useEffect, useState } from 'react';
import {
  buildSubagentRunStatusIndex,
  type SubagentRunStatusIndex,
} from '@cindy/maker-shared/agent-task';
import type { SubagentRun, SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isCurrentSubagentRunsChange } from '@/features/right-sidebar/plugins/subagents/subagentChangeFence';

export interface SubagentRunStatuses {
  readonly index: SubagentRunStatusIndex;
  readonly complete: boolean;
}

const EMPTY_INDEX: SubagentRunStatusIndex = new Map();
const UNKNOWN_STATUSES: SubagentRunStatuses = { index: EMPTY_INDEX, complete: false };
const LIST_PAGE_LIMIT = 100;
const MAX_LIST_PAGES = 10;
const CHANGE_DEBOUNCE_MS = 50;

function sameStatusIndex(a: SubagentRunStatusIndex, b: SubagentRunStatusIndex): boolean {
  if (a.size !== b.size) return false;
  for (const [key, status] of a) {
    if (b.get(key) !== status) return false;
  }
  return true;
}

function hasUnattributedRunningRun(runs: readonly SubagentRun[]): boolean {
  return runs.some((run) => run.status === 'running' && !run.parentToolUseId);
}

interface SubagentRunStatusInput {
  sessionId: string | null | undefined;
  deviceId?: string | null;
  enabled?: boolean;
}

export function useSubagentRunStatusIndex(input: SubagentRunStatusInput): SubagentRunStatusIndex {
  return useSubagentRunStatuses(input).index;
}

export function useSubagentRunStatuses(input: SubagentRunStatusInput): SubagentRunStatuses {
  const { sessionId, deviceId, enabled = true } = input;
  const local = !(typeof deviceId === 'string' && deviceId.length > 0);
  const [state, setState] = useState<{ sessionId: string; statuses: SubagentRunStatuses } | null>(
    null,
  );

  useEffect(() => {
    if (!enabled || !local || !sessionId) return;
    const api = window.electronAPI?.localDb?.subagentRuns;
    if (!api) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let readSeq = 0;

    const read = async (): Promise<void> => {
      const seq = ++readSeq;
      const owner = getDataOwnerGeneration();
      const runs: SubagentRun[] = [];
      let cursor: string | undefined;
      let supported = true;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const request = { sessionId, limit: LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) };
        const response = (await api.list(request)) as SubagentRunsListResponse;
        if (disposed || seq !== readSeq || !isDataOwnerGenerationCurrent(owner)) return;
        supported = response.supported;
        if (!supported) break;
        runs.push(...response.runs);
        cursor = response.nextCursor;
        if (!cursor) break;
      }
      const index = runs.length > 0 ? buildSubagentRunStatusIndex(runs) : EMPTY_INDEX;
      const complete = supported && !cursor && !hasUnattributedRunningRun(runs);
      setState((previous) => {
        if (previous?.sessionId !== sessionId) return { sessionId, statuses: { index, complete } };
        const sameIndex = sameStatusIndex(previous.statuses.index, index);
        if (sameIndex && previous.statuses.complete === complete) return previous;
        return {
          sessionId,
          statuses: { index: sameIndex ? previous.statuses.index : index, complete },
        };
      });
    };
    const refresh = (): void => {
      const seq = readSeq + 1;
      const owner = getDataOwnerGeneration();
      void read().catch(() => {
        if (disposed || seq !== readSeq || !isDataOwnerGenerationCurrent(owner)) return;
        setState({ sessionId, statuses: UNKNOWN_STATUSES });
      });
    };

    refresh();
    const unsubscribe = api.onChanged((payload, ownerStamp) => {
      if (!isCurrentSubagentRunsChange(payload, ownerStamp, sessionId)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(refresh, CHANGE_DEBOUNCE_MS);
    });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [enabled, local, sessionId]);

  if (!enabled || !local || !sessionId || state?.sessionId !== sessionId) return UNKNOWN_STATUSES;
  return state.statuses;
}
