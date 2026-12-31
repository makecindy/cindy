import {
  MAX_LIVE_WORK_ACTIVITIES,
  buildWorkRhythm,
  mergeWorkPhaseSummaries,
  projectLiveWorkPreview,
  projectRunningToolActivities,
  projectWorkActivities,
  summarizeWorkPhase,
  type ProjectableWorkChild,
  type ProjectedThinkingActivity,
  type ProjectedToolActivity,
  type ProjectedWorkActivity,
  type WorkActivityMessageLike,
  type WorkActivityProjection,
  type WorkPhaseSummary,
} from '@cindy/maker-shared/work-activity-projection';
import type { DeferredHistoryWork, HistoryWorkLine } from '@cindy/maker-shared/message-window';

import { readAcpToolPresentation } from '@cindy/maker-shared/message-normalize';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import type { MobileWorkChildItem, MobileWorkGroupItem } from '@/session/messageRenderModel';

export interface MobileWorkActivityMessage extends WorkActivityMessageLike {
  normalized: NormalizedRemoteMessage;
}

export type MobileProjectedToolActivity = ProjectedToolActivity<MobileWorkActivityMessage>;
export type MobileProjectedThinkingActivity = ProjectedThinkingActivity;
export type MobileProjectedWorkActivity = ProjectedWorkActivity<MobileWorkActivityMessage>;
export type MobileWorkActivityProjection = WorkActivityProjection<MobileWorkActivityMessage>;

export function sameMobileWorkToolActivity(
  previous: MobileProjectedToolActivity,
  next: MobileProjectedToolActivity,
): boolean {
  return previous === next || (
    previous.key === next.key
    && previous.message.normalized === next.message.normalized
    && previous.status === next.status
    && previous.toolResult === next.toolResult
    && previous.toolResultIsError === next.toolResultIsError
    && previous.repeatCount === next.repeatCount
    && previous.intentOverride?.action === next.intentOverride?.action
    && previous.intentOverride?.target === next.intentOverride?.target
    && previous.intentOverride?.path === next.intentOverride?.path
  );
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function activityMessage(
  normalized: NormalizedRemoteMessage,
  thinkingRedacted = false,
): MobileWorkActivityMessage {
  const sourceContent = readRecord(normalized.source.content);
  return {
    clientId: mobileWorkActivityKey(normalized),
    content: normalized.body,
    toolName: readString(sourceContent?.toolName) ?? readString(sourceContent?.name) ?? normalized.label,
    toolInput: sourceContent?.input,
    acp: readAcpToolPresentation(sourceContent),
    thinkingRedacted,
    normalized,
  };
}

export function mobileWorkActivityKey(message: NormalizedRemoteMessage): string {
  return message.source.clientId || message.source.id || message.key;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function projectableChild(
  child: MobileWorkChildItem,
): ProjectableWorkChild<MobileWorkActivityMessage> {
  if (child.type === 'tool_group') {
    const toolCalls = child.tools.map((tool) => activityMessage(tool));
    const resultMap = new Map<string, string>();
    const resultIsErrorMap = new Map<string, boolean>();
    const settledIds = new Set<string>();
    for (const message of toolCalls) {
      if (message.normalized.secondaryBody !== undefined) {
        resultMap.set(message.clientId, message.normalized.secondaryBody);
      }
      if (message.normalized.toolResultIsError !== undefined) {
        resultIsErrorMap.set(message.clientId, message.normalized.toolResultIsError);
      }
      if (message.normalized.toolSettled === true) settledIds.add(message.clientId);
    }
    return { kind: 'tools', key: child.key, toolCalls, resultMap, resultIsErrorMap, settledIds };
  }
  if (child.type === 'thinking') {
    return {
      kind: 'thinking',
      key: child.key,
      message: activityMessage(child.message, child.redacted),
    };
  }
  if (child.type === 'work_group') {
    return {
      kind: 'group',
      key: child.key,
      childItems: child.children.map(projectableChild),
    };
  }
  return { kind: child.type, key: child.key };
}

export function projectLiveMobileWorkActivities(
  children: readonly MobileWorkChildItem[],
  isStreaming: boolean,
): MobileProjectedWorkActivity[] {
  return projectLiveWorkPreview(children.map(projectableChild), isStreaming).activities;
}

export function projectRunningMobileToolActivities(
  children: readonly MobileWorkChildItem[],
): MobileProjectedToolActivity[] {
  return projectRunningToolActivities(children.map(projectableChild));
}

export function collectDeferredRunningMobileToolLines(
  children: readonly MobileWorkChildItem[],
  deferred?: DeferredHistoryWork,
  limit = MAX_LIVE_WORK_ACTIVITIES,
): Extract<HistoryWorkLine, { kind: 'tool' }>[] {
  const seen = new Set<string>();
  const running: Extract<HistoryWorkLine, { kind: 'tool' }>[] = [];
  const pushLines = (source?: DeferredHistoryWork) => {
    if (!source?.hasRunningTools || !source.lines?.length) return;
    for (const line of source.lines) {
      if (line.kind !== 'tool' || line.status !== 'running' || seen.has(line.key)) continue;
      seen.add(line.key);
      running.push(line);
    }
  };
  pushLines(deferred);
  const visit = (items: readonly MobileWorkChildItem[]) => {
    for (const child of items) {
      if (child.type !== 'work_group') continue;
      pushLines(child.deferred);
      visit(child.children);
    }
  };
  visit(children);
  return running.length > limit ? running.slice(-limit) : running;
}

export function projectMobileWorkActivities(
  children: readonly MobileWorkChildItem[],
  isStreaming: boolean,
  preserveRepeatedReads = false,
): MobileWorkActivityProjection {
  return projectWorkActivities(children.map(projectableChild), isStreaming, preserveRepeatedReads);
}

const summaryByGroup = new WeakMap<MobileWorkGroupItem, WorkPhaseSummary>();

function mobileGroupSummary(group: MobileWorkGroupItem): WorkPhaseSummary {
  let summary = summaryByGroup.get(group);
  if (!summary) {
    const lines = group.isStreaming ? group.deferred?.lines : undefined;
    summary = summarizeWorkPhase(
      lines?.length ? lines : projectMobileWorkActivities(group.children, group.isStreaming === true).activities,
    );
    summaryByGroup.set(group, summary);
  }
  return summary;
}

function mobilePhaseSummaries(children: readonly MobileWorkChildItem[]): WorkPhaseSummary[] {
  return children.flatMap((child) => (child.type === 'work_group' ? [mobileGroupSummary(child)] : []));
}

export function mobileWorkFoldRhythm(children: readonly MobileWorkChildItem[]): string {
  return buildWorkRhythm(mobilePhaseSummaries(children).map((phase) => phase.beats))
    .map((cluster) => cluster.map((beat) => `${beat.level}${beat.error ? 'e' : ''}`).join(''))
    .join('|');
}

export function mobileWorkFoldCounts(children: readonly MobileWorkChildItem[]): number[] {
  const { counts, failedCount } = mergeWorkPhaseSummaries(mobilePhaseSummaries(children));
  return [counts[1], counts[2], counts[3], counts[4], failedCount];
}
