import { useSyncExternalStore } from 'react';
import type { ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import type { DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export interface ProjectFolderRegistration {
  directory: string;
  projectGrantScope: string;
  owner: DataOwnerGeneration;
}

export interface HeaderProjectMenu {
  project: ProjectNode;
  anchor: HTMLButtonElement;
}

let request: HeaderProjectMenu | null = null;
let settingsProject: ProjectNode | null = null;
let folderRegistration: ProjectFolderRegistration | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function setHeaderProjectMenu(next: HeaderProjectMenu | null) {
  request = next;
  for (const listener of listeners) listener();
}
export function useHeaderProjectMenu() {
  return useSyncExternalStore(subscribe, () => request);
}

export function setProjectSettings(next: ProjectNode | null) {
  settingsProject = next;
  for (const listener of listeners) listener();
}
export function useProjectSettings() {
  return useSyncExternalStore(subscribe, () => settingsProject);
}

let folderPickerRevision = 0;

export function beginProjectFolderPick() {
  const revision = ++folderPickerRevision;
  return () => revision === folderPickerRevision;
}

export function invalidateProjectFolderPick() {
  folderPickerRevision++;
}

export function setProjectFolderRegistration(next: ProjectFolderRegistration | null) {
  folderRegistration = next;
  for (const listener of listeners) listener();
}
export function getProjectFolderRegistration() {
  return folderRegistration;
}
export function useProjectFolderRegistration() {
  return useSyncExternalStore(subscribe, getProjectFolderRegistration);
}
