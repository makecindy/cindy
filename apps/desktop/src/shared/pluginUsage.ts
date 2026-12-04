import type { PluginUsageKind, PluginUsageSource } from '@cindy/plugin-protocol';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from './dataOwnerPush.js';
import { isGhostInstanceId } from './pluginIdentity.js';

/** Personal records belong to the executing host's account database. */
export type PluginUsageOutcome = 'unknown' | 'succeeded' | 'failed' | 'timed-out' | 'cancelled';
export type PluginUsageEntryKind = PluginUsageKind;

export interface PluginViewUsageActivation {
  eventId: string;
  instanceId: string;
  kind: Extract<PluginUsageKind, 'main-view' | 'panel' | 'task-view'>;
  source: PluginUsageSource;
  owner: DataOwnerPushStamp;
  revision: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function parsePluginViewUsageActivation(value: unknown): PluginViewUsageActivation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { eventId, instanceId, kind, source, owner, revision } = value as Record<string, unknown>;
  if (!isGhostInstanceId(instanceId) || typeof revision !== 'string' || !UUID_PATTERN.test(revision) ||
      typeof eventId !== 'string' || !UUID_PATTERN.test(eventId) ||
      !isDataOwnerPushStamp(owner) ||
      (kind !== 'main-view' && kind !== 'panel' && kind !== 'task-view') ||
      (source !== 'user' && source !== 'automatic' && source !== 'unspecified')) return undefined;
  const { dataOwnerId, ownerGeneration } = owner;
  return { eventId, instanceId, kind, source, owner: { dataOwnerId, ownerGeneration }, revision };
}

export interface PluginUsageSummary {
  subjectId: string;
  recordingStartedAt: number;
  lastUsedAt: number | null;
  callsLast7Days: number;
  totalCalls: number;
  until: number;
  deviceName: string;
  recentTasks: { sessionId: string; title: string; lastUsedAt: number }[];
}

/** Host-verified source, never supplied by a plugin or renderer. */
export interface PluginUsageIdentity {
  ghostId: string;
  displayName: string;
  revision: string;
  sourceKind: 'server' | 'git-market' | 'local-market' | 'manual';
  stableKey: string | null;
  pluginId: string | null;
  organizationId: string | null;
  sourceKey: string | null;
  serverRoot: string | null;
  version: string | null;
  releaseId: string | null;
  reportingScope?: 'public' | 'organization' | 'personal';
  verifiedServerRoot?: string;
}

export interface PluginUsageHandle {
  subjectId: string;
  historyGeneration: number;
  identity: PluginUsageIdentity;
  reportTarget?: PluginUsageReportTarget | null;
  recorded?: boolean;
}

export interface PluginUsageReportTarget {
  serverRoot: string;
  pluginId: string;
  ownerId: string;
  scope: 'public' | 'organization';
  organizationId: string | null;
}

export interface PluginUsageReportRow {
  callId: string;
  subjectId: string;
  historyGeneration: number;
  releaseId: string;
  occurredAt: number;
  reportTarget: string;
  attemptCount: number;
}

export type PluginUsageTransaction =
  | {
      action: 'bind';
      identity: PluginUsageIdentity;
      newId: string;
      now: number;
      previousRevision?: string;
    }
  | {
      action: 'accept';
      handle: PluginUsageHandle;
      callId: string;
      toolName: string;
      sessionId: string | null;
      occurredAt: number;
      entryKind?: PluginUsageEntryKind;
    }
  | { action: 'settle'; handle: PluginUsageHandle; callId: string; outcome: PluginUsageOutcome }
  | { action: 'clear'; subjectId: string | null; now: number }
  | { action: 'detach'; ghostId: string }
  | {
      action: 'report';
      updates: {
        row: PluginUsageReportRow;
        state: 'pending' | 'sent' | 'rejected';
        nextAttemptAt: number | null;
      }[];
    };
