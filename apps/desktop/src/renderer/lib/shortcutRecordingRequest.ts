import type { AppShortcutId } from '../../shared/appShortcuts';

const REQUEST_TTL_MS = 10_000;
let pending: { id: AppShortcutId; at: number } | null = null;

export function requestShortcutRecording(id: AppShortcutId, now = Date.now()): void {
  pending = { id, at: now };
}

export function takeShortcutRecordingRequest(now = Date.now()): AppShortcutId | null {
  const request = pending;
  pending = null;
  return request && now - request.at <= REQUEST_TTL_MS ? request.id : null;
}
