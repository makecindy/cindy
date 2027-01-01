import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../../../desktop/src/main/device-link/broadcast-tap.js';

const SCHEDULE_CHANGED_MERGE_MS = 1_000;

type PublishScheduleChanged = (event: { type: 'changed'; scheduleId: string }) => void;

let publish: PublishScheduleChanged | null = null;
const pending = new Set<string>();

export function bindHostScheduleChanged(next: PublishScheduleChanged | null): void {
  publish = next;
}

export function notifyHostScheduleChanged(scheduleId: string): void {
  if (!publish || !scheduleId) return;
  const scope = captureDataOwnerBroadcastScope();
  const key = JSON.stringify([scope.ownerStamp?.dataOwnerId, scope.ownerStamp?.ownerGeneration, scheduleId]);
  if (pending.has(key)) return;
  pending.add(key);
  setTimeout(() => {
    pending.delete(key);
    if (isDataOwnerBroadcastScopeCurrent(scope)) publish?.({ type: 'changed', scheduleId });
  }, SCHEDULE_CHANGED_MERGE_MS).unref();
}
