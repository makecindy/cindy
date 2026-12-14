import { mayRecordTurnUsage, turnUsageBroadcastScope } from './usage/turnUsageAdmission.js';

import { BrowserWindow } from './usageBroadcastPorts.js';

import type { ModelMismatchInfo } from '../shared/modelMismatch.js';
import { patchMessageAgentMeta } from './usageBroadcastPorts.js';
import { enqueueDurableWrite } from './usageBroadcastPorts.js';
import { createLogger } from './logger.js';
import * as broadcastTap from './device-link/broadcast-tap.js';

const log = createLogger('modelMismatchBroadcaster');
type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;

export const MESSAGE_MODEL_MISMATCH_CHANGED = 'usage:message-model-mismatch';

export interface MessageModelMismatchPayload {
  sessionId: string;
  clientId: string;
  modelMismatch: ModelMismatchInfo;
}

export interface ModelMismatchDeps {
  patchAgentMeta(
    sessionId: string,
    clientId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean>;
  enqueue<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
  broadcast(payload: MessageModelMismatchPayload): void;
  broadcastWithOwnerScope?(
    payload: MessageModelMismatchPayload,
    ownerScope: OwnerScope,
  ): void;
}

function captureOwnerScope(): OwnerScope {
  return broadcastTap.captureDataOwnerBroadcastScope?.() ?? null;
}

function isOwnerScopeCurrent(scope: OwnerScope): boolean {
  return scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false;
}

export function broadcastModelMismatchPayload(
  payload: MessageModelMismatchPayload,
  ownerScope: OwnerScope,
): void {
  if (ownerScope === null) {
    broadcastTap.tapWindowBroadcast(MESSAGE_MODEL_MISMATCH_CHANGED, payload);
  } else {
    broadcastTap.tapWindowBroadcast(
      MESSAGE_MODEL_MISMATCH_CHANGED,
      payload,
      ownerScope.ownerStamp,
    );
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (ownerScope === null) {
        win.webContents.send(MESSAGE_MODEL_MISMATCH_CHANGED, payload);
      } else {
        win.webContents.send(MESSAGE_MODEL_MISMATCH_CHANGED, payload, ownerScope.ownerStamp);
      }
    }
  }
}

const defaultDeps: ModelMismatchDeps = {
  patchAgentMeta: patchMessageAgentMeta,
  enqueue: enqueueDurableWrite,
  broadcast(payload) {
    broadcastModelMismatchPayload(payload, null);
  },
  broadcastWithOwnerScope(payload, ownerScope) {
    broadcastModelMismatchPayload(payload, ownerScope);
  },
};

export async function recordModelMismatchOnMessage(
  args: {
    sessionId: string;
    clientId: string;
    mismatch: ModelMismatchInfo;
  },
  deps: ModelMismatchDeps = defaultDeps,
): Promise<void> {
  const { sessionId, clientId, mismatch } = args;
  if (!sessionId || !clientId) return;
  if (!mismatch?.selected || !mismatch.actual) return;
  let ownerScope = captureOwnerScope();
  try {
    const patched = await deps.enqueue(`model-mismatch:${sessionId}:${clientId}`, () =>
      deps.patchAgentMeta(sessionId, clientId, { modelMismatch: mismatch }),
    );
    ownerScope = turnUsageBroadcastScope(ownerScope, captureOwnerScope);
    if (!patched || !mayRecordTurnUsage() || !isOwnerScopeCurrent(ownerScope)) return;
    const payload = { sessionId, clientId, modelMismatch: mismatch };
    if (deps.broadcastWithOwnerScope) {
      deps.broadcastWithOwnerScope(payload, ownerScope);
    } else {
      deps.broadcast(payload);
    }
  } catch (err) {
    log.warn('recordModelMismatchOnMessage failed:', err instanceof Error ? err.message : String(err));
  }
}
