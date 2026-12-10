import { useSyncExternalStore } from 'react';
import {
  getProvisionalDraftProjectTaskId,
  subscribeProvisionalDraftTaskId,
} from '../lib/provisionalDraftTaskId';

export function useProvisionalDraftProjectTaskId(): string | null {
  return useSyncExternalStore(subscribeProvisionalDraftTaskId, getProvisionalDraftProjectTaskId);
}
