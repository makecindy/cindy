import type { DataOwnerPushStamp } from './dataOwnerPush.js';

export interface BatchPermissionExpectation extends DataOwnerPushStamp {
  agentKind: 'cc' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
  permissionMode: string;
  activeTurnStartedAt: number | null;
  runtimeGeneration: number;
}
