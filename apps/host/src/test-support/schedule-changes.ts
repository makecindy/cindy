import { bindHostScheduleChanged } from '../agent/schedule-changed.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';

export const SCHEDULE_CHANGED_WAIT_MS = 1_200;

export function collectScheduleChanges(after: (cleanup: () => void) => void) {
  const changes: Array<{ scheduleId: string; owner: string | null }> = [];
  bindHostScheduleChanged(event => {
    changes.push({ scheduleId: event.scheduleId, owner: getActiveDataOwnerPushStamp().dataOwnerId });
  });
  after(() => bindHostScheduleChanged(null));
  return changes;
}

export const scheduleChangesSent = () => new Promise<void>(resolve => { setTimeout(resolve, SCHEDULE_CHANGED_WAIT_MS); });
