import { partnerSessionIdentityKey } from '@cindy/maker-shared/partner-workspace-tasks';
import type { MobileGoalLimitsInput } from '@cindy/maker-shared/device-link-contract';

export interface GoalFormDraft {
  objective: string;
  limits: MobileGoalLimitsInput;
  limitsTouched: boolean;
}

const goalFormDrafts = new Map<string, GoalFormDraft>();

export function goalFormDraftKey(deviceId: string | null | undefined, sessionId: string): string {
  return partnerSessionIdentityKey({ id: sessionId, deviceLinkDeviceId: deviceId });
}

export function readGoalFormDraft(key: string): GoalFormDraft | null {
  return goalFormDrafts.get(key) ?? null;
}

export function writeGoalFormDraft(key: string, draft: GoalFormDraft): void {
  goalFormDrafts.set(key, draft);
}

export function clearGoalFormDraft(key: string): void {
  goalFormDrafts.delete(key);
}

export function clearGoalFormDraftsForSession(sessionId: string): void {
  const suffix = `:${sessionId}`;
  for (const key of goalFormDrafts.keys()) {
    if (key.endsWith(suffix)) goalFormDrafts.delete(key);
  }
}

export function clearAllGoalFormDrafts(): void {
  goalFormDrafts.clear();
}
