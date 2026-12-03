import type { GhostManifest } from './manifest.js';

/** Host → plugin panel webview IPC channel / message type for panel lifecycle notifications. */
export const GHOST_PANEL_LIFECYCLE_CHANNEL = 'panel-lifecycle' as const;

/** Plugin panel webview → host IPC channel / message type for detach acknowledgement. */
export const GHOST_PANEL_DETACH_READY_CHANNEL = 'detach-ready' as const;

/** Default and maximum bounded wait budget (ms) before detaching a plugin panel webview. */
export const GHOST_PANEL_DETACH_DEADLINE_MS = 1_500;

export const GHOST_PANEL_LIFECYCLE_PHASES = ['will-detach'] as const;
export type GhostPanelLifecyclePhase = (typeof GHOST_PANEL_LIFECYCLE_PHASES)[number];

export const GHOST_PANEL_DETACH_REASONS = [
  'move',
  'popout',
  'merge-back',
  'teardown',
  'foreground-recover',
] as const;
export type GhostPanelDetachReason = (typeof GHOST_PANEL_DETACH_REASONS)[number];

export type GhostPanelViewKind = 'panel' | 'mainView' | 'taskView';

/** Host → plugin panel message sent before a panel webview is detached or unmounted. */
export interface GhostPanelLifecycleMessage {
  type: typeof GHOST_PANEL_LIFECYCLE_CHANNEL;
  phase: GhostPanelLifecyclePhase;
  reason: GhostPanelDetachReason;
  deadlineMs: number;
  /** Per-notification identifier echoed back by the plugin in `detach-ready`. */
  requestId: string;
}

/** Plugin panel → host acknowledgement that pending edits have been flushed before detach. */
export interface GhostPanelDetachReadyMessage {
  type: typeof GHOST_PANEL_DETACH_READY_CHANNEL;
  requestId: string;
}

const MAX_DETACH_REQUEST_ID_LENGTH = 128;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isGhostPanelDetachReason(value: unknown): value is GhostPanelDetachReason {
  return (
    typeof value === 'string' &&
    (GHOST_PANEL_DETACH_REASONS as readonly string[]).includes(value)
  );
}

export function isValidGhostPanelDetachRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_DETACH_REQUEST_ID_LENGTH
  );
}

export function parseGhostPanelLifecycleMessage(raw: unknown): GhostPanelLifecycleMessage | null {
  if (!isPlainObject(raw)) return null;
  if (raw.type !== GHOST_PANEL_LIFECYCLE_CHANNEL) return null;
  if (raw.phase !== 'will-detach') return null;
  if (!isGhostPanelDetachReason(raw.reason)) return null;
  if (
    typeof raw.deadlineMs !== 'number' ||
    !Number.isFinite(raw.deadlineMs) ||
    raw.deadlineMs <= 0 ||
    raw.deadlineMs > GHOST_PANEL_DETACH_DEADLINE_MS
  ) {
    return null;
  }
  if (!isValidGhostPanelDetachRequestId(raw.requestId)) return null;
  return {
    type: GHOST_PANEL_LIFECYCLE_CHANNEL,
    phase: 'will-detach',
    reason: raw.reason,
    deadlineMs: raw.deadlineMs,
    requestId: raw.requestId,
  };
}

export function isGhostPanelLifecycleMessage(raw: unknown): raw is GhostPanelLifecycleMessage {
  return parseGhostPanelLifecycleMessage(raw) !== null;
}

export function parseGhostPanelDetachReadyMessage(
  raw: unknown,
): GhostPanelDetachReadyMessage | null {
  if (!isPlainObject(raw)) return null;
  if (raw.type !== GHOST_PANEL_DETACH_READY_CHANNEL) return null;
  if (!isValidGhostPanelDetachRequestId(raw.requestId)) return null;
  return {
    type: GHOST_PANEL_DETACH_READY_CHANNEL,
    requestId: raw.requestId,
  };
}

export function isGhostPanelDetachReadyMessage(raw: unknown): raw is GhostPanelDetachReadyMessage {
  return parseGhostPanelDetachReadyMessage(raw) !== null;
}

/** Whether the given manifest view explicitly opts into the `will-detach` handshake. */
export function ghostViewSupportsDetachHandshake(
  manifest: Pick<GhostManifest, 'panel' | 'mainView' | 'taskView'>,
  view: GhostPanelViewKind,
): boolean {
  return manifest[view]?.detachHandshake === true;
}
