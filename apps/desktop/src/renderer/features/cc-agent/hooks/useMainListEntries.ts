import { useMemo } from 'react';
import {
  buildMainListEntries,
  type BuildMainListEntriesInput,
  type MainListPriorityContext,
} from '../lib/mainListModel';

const EMPTY_ATTENTION_IDS: ReadonlySet<string> = new Set<string>();

export function useMainListEntries(input: BuildMainListEntriesInput) {
  const { projects, dialogues, unclassified, groupBy, groupDialogue, groupAutomation, groupIm, groupPlugin,
    hideEmptyProjects, sortBy, projectOrder, manualProjectOrder, manualSessionOrders, projectKeyScope, notifications,
    scheduleSessionIndex } = input;
  const inputPriorityContext = input.priorityContext;
  const runningSessionIds = inputPriorityContext?.runningSessionIds;
  const remoteRunningRows = inputPriorityContext?.remoteRunningRows;
  const remotePriorityByRow = inputPriorityContext?.remotePriorityByRow;
  const runningActivityAtByRow = inputPriorityContext?.runningActivityAtByRow;
  const hasRunningActivity = (runningActivityAtByRow?.size ?? 0) > 0;
  const recencyPriorityContext = useMemo<MainListPriorityContext | undefined>(() => {
    if ((sortBy !== 'recency' && sortBy !== 'manual') || !hasRunningActivity || !runningSessionIds || !runningActivityAtByRow) {
      return undefined;
    }
    return {
      runningSessionIds,
      remoteRunningRows,
      remotePriorityByRow,
      runningActivityAtByRow,
      attentionSessionIds: EMPTY_ATTENTION_IDS,
    };
  }, [sortBy, hasRunningActivity, runningSessionIds, remoteRunningRows, remotePriorityByRow, runningActivityAtByRow]);
  const priorityContext =
    sortBy === 'priority'
      ? inputPriorityContext
      : sortBy === 'recency' || sortBy === 'manual'
        ? recencyPriorityContext
        : undefined;
  return useMemo(() => buildMainListEntries({
    projects, dialogues, unclassified, groupBy, groupDialogue, groupAutomation, groupIm, groupPlugin,
    hideEmptyProjects, sortBy, projectOrder, manualProjectOrder, manualSessionOrders, projectKeyScope, notifications,
    scheduleSessionIndex, priorityContext,
  }), [projects, dialogues, unclassified, groupBy, groupDialogue, groupAutomation, groupIm, groupPlugin,
    hideEmptyProjects, sortBy, projectOrder, manualProjectOrder, manualSessionOrders, projectKeyScope, notifications,
    scheduleSessionIndex, priorityContext]);
}
