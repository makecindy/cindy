/** Mobile adapter for the shared desktop/mobile work activity projection. */
import {
  buildWorkRhythm,
  projectLiveWorkPreview,
  projectWorkActivities,
  workBeatForStep,
  type ProjectableWorkChild,
  type ProjectedThinkingActivity,
  type ProjectedToolActivity,
  type ProjectedWorkActivity,
  type WorkActivityMessageLike,
  type WorkActivityProjection,
  type WorkBeat,
} from '@cindy/maker-shared/work-activity-projection';

import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import type { MobileWorkChildItem, MobileWorkGroupItem } from '@/session/messageRenderModel';

export interface MobileWorkActivityMessage extends WorkActivityMessageLike {
  normalized: NormalizedRemoteMessage;
}

export type MobileProjectedToolActivity = ProjectedToolActivity<MobileWorkActivityMessage>;
export type MobileProjectedThinkingActivity = ProjectedThinkingActivity;
export type MobileProjectedWorkActivity = ProjectedWorkActivity<MobileWorkActivityMessage>;
export type MobileWorkActivityProjection = WorkActivityProjection<MobileWorkActivityMessage>;

/** Compare the data consumed by WorkToolActivityRow, not projection wrappers. */
export function sameMobileWorkToolActivity(
  previous: MobileProjectedToolActivity,
  next: MobileProjectedToolActivity,
): boolean {
  return previous === next || (
    previous.key === next.key
    && previous.message.normalized === next.message.normalized
    && previous.status === next.status
    && previous.toolResult === next.toolResult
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
    const settledIds = new Set<string>();
    for (const message of toolCalls) {
      if (message.normalized.secondaryBody !== undefined) {
        resultMap.set(message.clientId, message.normalized.secondaryBody);
      }
      if (message.normalized.toolSettled === true) settledIds.add(message.clientId);
    }
    return { kind: 'tools', key: child.key, toolCalls, resultMap, settledIds };
  }
  if (child.type === 'thinking') {
    return {
      kind: 'thinking',
      key: child.key,
      message: activityMessage(child.message, child.redacted),
    };
  }
  return { kind: child.type, key: child.key };
}

/** Folded running preview shared with Desktop and Host lines: the latest three activities,
 * with an older call that is still running pinned to the first row. */
export function projectLiveMobileWorkActivities(
  children: readonly MobileWorkChildItem[],
  isStreaming: boolean,
): MobileProjectedWorkActivity[] {
  return projectLiveWorkPreview(children.map(projectableChild), isStreaming).activities;
}

export function projectMobileWorkActivities(
  children: readonly MobileWorkChildItem[],
  isStreaming: boolean,
  preserveRepeatedReads = false,
): MobileWorkActivityProjection {
  return projectWorkActivities(children.map(projectableChild), isStreaming, preserveRepeatedReads);
}

/** Reconciled render items keep their identity while unchanged, so a streaming summary only
 *  classifies the steps of the group that is still growing. */
const beatsByGroup = new WeakMap<MobileWorkGroupItem, WorkBeat[]>();

function mobileGroupBeats(group: MobileWorkGroupItem): WorkBeat[] {
  let beats = beatsByGroup.get(group);
  if (!beats) {
    // A remote running group may carry only the Host's latest lines before its details load.
    const lines = group.isStreaming ? group.deferred?.lines : undefined;
    const steps = lines?.length ? lines : projectMobileWorkActivities(group.children, group.isStreaming === true).activities;
    beats = steps.map(workBeatForStep);
    beatsByGroup.set(group, beats);
  }
  return beats;
}

/**
 * Serialised rhythm bar of a work summary (`2341|13e2`: digit = tick height, `e` = failed step,
 * `|` between groups). A string lets the strip skip re-rendering until a tick changes.
 */
export function mobileWorkFoldRhythm(children: readonly MobileWorkChildItem[]): string {
  const groups = children.flatMap((child) => (child.type === 'work_group' ? [mobileGroupBeats(child)] : []));
  return buildWorkRhythm(groups)
    .map((cluster) => cluster.map((beat) => `${beat.level}${beat.error ? 'e' : ''}`).join(''))
    .join('|');
}
