import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostPluginPickOwner } from './hostPluginPickDialogCore.js';

export const HOST_PLUGIN_TASK_FOCUS_METHOD = 'plugin.focusTask';

export interface HostPluginTaskFocusRequest {
  readonly method: typeof HOST_PLUGIN_TASK_FOCUS_METHOD;
  readonly nonce: string;
  readonly documentId: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly sessionId: string;
}

export interface HostPluginTaskFocusReply {
  readonly nonce: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly documentId: string;
  readonly sessionId: string;
  readonly focused: true;
}

const NONCE_PATTERN = /^[0-9a-f-]{36}$/i;
const SESSION_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
const NONCE_HISTORY = 256;

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isHostPluginTaskFocusRequest(value: unknown): value is HostPluginTaskFocusRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return c.method === HOST_PLUGIN_TASK_FOCUS_METHOD && typeof c.nonce === 'string' && NONCE_PATTERN.test(c.nonce)
    && boundedText(c.documentId, 200) && boundedText(c.ownerId, 200) && isGeneration(c.ownerGeneration)
    && typeof c.sessionId === 'string' && SESSION_PATTERN.test(c.sessionId);
}

export function isHostPluginTaskFocusReply(value: unknown): value is HostPluginTaskFocusReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return typeof c.nonce === 'string' && NONCE_PATTERN.test(c.nonce) && boundedText(c.ownerId, 200)
    && isGeneration(c.ownerGeneration) && boundedText(c.documentId, 200)
    && typeof c.sessionId === 'string' && SESSION_PATTERN.test(c.sessionId) && c.focused === true;
}

export function createHostPluginTaskFocus<TWindow>(deps: {
  readOwner(): HostPluginPickOwner | null;
  isBoundaryPending(): boolean;
  findDocumentWindow(documentId: string): { window: TWindow; signal: AbortSignal } | undefined;
  isMainWindow(window: TWindow): boolean;
  openSession(window: TWindow, sessionId: string): void;
}) {
  const used = new Set<string>();

  return async function handlePlatformRequest(
    raw: unknown,
    owner: HostPluginPickOwner,
    signal: AbortSignal,
  ): Promise<HostPluginTaskFocusReply> {
    signal.throwIfAborted();
    if (!isHostPluginTaskFocusRequest(raw)) throw createIpcError('INVALID_PARAMS', 'Invalid plugin task focus request');
    if (used.has(raw.nonce)) throw createIpcError('PERMISSION_DENIED', 'Plugin task focus request already used');
    used.add(raw.nonce);
    if (used.size > NONCE_HISTORY) used.delete(used.values().next().value!);
    const current = deps.readOwner();
    if (deps.isBoundaryPending() || raw.ownerId !== owner.ownerId || raw.ownerGeneration !== owner.ownerGeneration
      || current?.ownerId !== owner.ownerId || current.ownerGeneration !== owner.ownerGeneration) {
      throw createIpcError('OWNER_CHANGED', 'Plugin task focus owner changed');
    }
    const found = deps.findDocumentWindow(raw.documentId);
    if (!found || found.signal.aborted || !deps.isMainWindow(found.window)) {
      throw createIpcError('PERMISSION_DENIED', 'Original main window unavailable');
    }
    deps.openSession(found.window, raw.sessionId);
    return {
      nonce: raw.nonce,
      ownerId: owner.ownerId,
      ownerGeneration: owner.ownerGeneration,
      documentId: raw.documentId,
      sessionId: raw.sessionId,
      focused: true,
    };
  };
}
