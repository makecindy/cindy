import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export type LeadTeamEditorMode = 'default' | 'single' | 'team';
export type OpenLeadTeamEditor = (
  mode?: LeadTeamEditorMode,
  isActive?: () => boolean,
  restoreTeamId?: string,
  expectedWorkerIds?: readonly string[],
) => Promise<boolean>;

const leadEditors = new Map<string, { deviceId: string | null; owner: DataOwnerGeneration; open: OpenLeadTeamEditor }>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const unsubscribeOwner = subscribeDataOwnerGeneration(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeOwner();
  };
}

export function registerLeadWorkerCreationDialog(leadSessionId: string, deviceId: string | null, open: OpenLeadTeamEditor) {
  const entry = { deviceId, owner: getDataOwnerGeneration(), open };
  leadEditors.set(leadSessionId, entry);
  notify();
  return () => {
    if (leadEditors.get(leadSessionId) !== entry) return;
    leadEditors.delete(leadSessionId);
    notify();
  };
}

export function getLeadWorkerCreationDialog(leadSessionId: string, deviceId: string | null | undefined): OpenLeadTeamEditor | undefined {
  const entry = leadEditors.get(leadSessionId);
  return entry && entry.deviceId === deviceId && isDataOwnerGenerationCurrent(entry.owner) ? entry.open : undefined;
}

export function useLeadTeamEditor(leadSessionId: string | null | undefined, deviceId: string | null | undefined): OpenLeadTeamEditor | undefined {
  const read = () => leadSessionId && deviceId !== undefined ? getLeadWorkerCreationDialog(leadSessionId, deviceId) : undefined;
  return useSyncExternalStore(subscribe, read, read);
}
