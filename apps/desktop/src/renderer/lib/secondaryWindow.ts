import { useSyncExternalStore } from 'react';

import type { SecondaryWindowAssignment } from '../../shared/secondaryWindow';

let activeAssignment: SecondaryWindowAssignment | null = null;
let initialRightSidebarClaimArmed: boolean | null = null;
const assignmentSubscribers = new Set<() => void>();

function notifyAssignmentSubscribers(): void {
  for (const subscriber of [...assignmentSubscribers]) subscriber();
}

function readSearchParam(name: string): string | null {
  try {
    const value = new URLSearchParams(window.location.search).get(name);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function isSecondaryWindow(): boolean {
  return readSearchParam('secondaryWindow') === '1';
}

export function isPrewarmedSecondaryWindowQuery(): boolean {
  return isSecondaryWindow() && readSearchParam('spare') === '1';
}

export function isSecondaryWindowWaitingForAssignment(): boolean {
  return isPrewarmedSecondaryWindowQuery() && activeAssignment === null;
}

export function subscribeSecondaryWindowAssignment(cb: () => void): () => void {
  assignmentSubscribers.add(cb);
  return () => {
    assignmentSubscribers.delete(cb);
  };
}

export function useIsSecondaryWindowWaitingForAssignment(): boolean {
  return useSyncExternalStore(
    subscribeSecondaryWindowAssignment,
    isSecondaryWindowWaitingForAssignment,
  );
}

export function getSecondaryWindowAssignment(): SecondaryWindowAssignment | null {
  return activeAssignment;
}

export function applySecondaryWindowAssignment(assignment: SecondaryWindowAssignment): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('spare');
  url.searchParams.set('bootSession', assignment.sessionId);
  if (assignment.deviceId) url.searchParams.set('bootDevice', assignment.deviceId);
  else url.searchParams.delete('bootDevice');
  if (assignment.messageClientId) url.searchParams.set('bootMessage', assignment.messageClientId);
  else url.searchParams.delete('bootMessage');
  window.history.replaceState(window.history.state, '', url);
  activeAssignment = assignment;
  initialRightSidebarClaimArmed = true;
  notifyAssignmentSubscribers();
}

export function consumePendingSecondaryWindowRightSidebarClaim(): boolean {
  if (!isSecondaryWindow()) return false;
  if (initialRightSidebarClaimArmed === null) {
    initialRightSidebarClaimArmed =
      !isPrewarmedSecondaryWindowQuery() && readSearchParam('bootSession') !== null;
  }
  if (!initialRightSidebarClaimArmed) return false;
  initialRightSidebarClaimArmed = false;
  return true;
}

export function getBootSessionId(): string | null {
  if (activeAssignment?.sessionId) return activeAssignment.sessionId;
  return readSearchParam('bootSession');
}

export function getBootDeviceId(): string | null {
  if (activeAssignment) return activeAssignment.deviceId ?? null;
  return readSearchParam('bootDevice');
}

export function getBootMessageClientId(): string | null {
  if (activeAssignment) return activeAssignment.messageClientId ?? null;
  return readSearchParam('bootMessage');
}

export function __resetSecondaryWindowStateForTests(): void {
  activeAssignment = null;
  initialRightSidebarClaimArmed = null;
  assignmentSubscribers.clear();
}
