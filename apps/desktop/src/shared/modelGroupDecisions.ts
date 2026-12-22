import type {
  ModelGroupAgentKind,
  ModelGroupTraceQuota,
  ModelGroupTraceWhy,
} from './modelGroups.js';

export const MODEL_GROUP_DECISIONS_IPC = 'model-groups:decisions' as const;

export const MODEL_GROUP_DECISIONS_MAX = 50;

export interface ModelGroupDecision {
  at: number;
  groupType: 'route';
  groupId: string;
  groupName: string;
  outcome: 'routed' | 'unavailable';
  agentKind?: ModelGroupAgentKind;
  providerId?: string;
  model?: string;
  agentDeviceId?: string;
  accountId?: string;
  modelName?: string;
  sourceName?: string;
  effort?: string;
  why?: ModelGroupTraceWhy;
  quota?: ModelGroupTraceQuota | null;
  limitedUntilMs?: number | null;
}
