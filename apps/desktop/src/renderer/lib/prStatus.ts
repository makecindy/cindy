export {
  MAX_STATUS_QUERIES,
  PR_STATUS_REFRESH_INTERVAL_MS,
  prStatusKey,
} from '@cindy/maker-shared';

import { prStatusKey } from '@cindy/maker-shared';
import type { PrStatusResult, SessionPrRef } from './gitContext.types';

export const MAX_STATUS_BATCH = 10;
export const MAX_TASK_STATUS_QUERIES = 30;
export const CHAT_LINK_HOVER_SESSION_BUCKET = '__chat_link_hover__';

export function areAllTaskPrsMerged(
  refs: readonly SessionPrRef[],
  statuses: ReadonlyMap<string, PrStatusResult>,
  refreshError: boolean,
): boolean {
  return !refreshError && refs.length > 0 && refs.every((ref) => {
    const status = statuses.get(prStatusKey(ref));
    return status?.ok === true && status.status === 'merged';
  });
}
