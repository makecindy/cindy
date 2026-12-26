import { isScopedPeer } from '@cindy/device-link';
import type { AgentKind } from '@cindy/model-providers/types';

import { draftModelMemoryFor } from './draftModelMemory';
import type {
  MobileModelMemoryAccessors,
  ModelMemoryAgent,
  ModelMemoryFast,
  ModelMemoryField,
} from './modelMemoryStore';

type SendToComputer = (
  agent: AgentKind,
  providerId: string,
  model: string,
  patch: { effort?: string; fast?: ModelMemoryFast },
) => void;

const RESET_ECHO_WINDOW_MS = 15_000;

interface ResetEcho {
  value: string | ModelMemoryFast;
  waiting: number;
  sentAt: number;
}

const restoredValues = new Map<string, ResetEcho>();

function expectResetEcho(key: string, value: string | ModelMemoryFast): void {
  const earlier = restoredValues.get(key);
  const stillWaiting = earlier !== undefined && earlier.value === value && Date.now() - earlier.sentAt < RESET_ECHO_WINDOW_MS;
  restoredValues.set(key, { value, waiting: stillWaiting ? earlier.waiting + 1 : 1, sentAt: Date.now() });
}

function consumeResetEcho(key: string, value: string | ModelMemoryFast): boolean {
  const echo = restoredValues.get(key);
  if (!echo) return false;
  if (Date.now() - echo.sentAt >= RESET_ECHO_WINDOW_MS) {
    restoredValues.delete(key);
    return false;
  }
  if (echo.value !== value) return false;
  if (echo.waiting > 1) restoredValues.set(key, { ...echo, waiting: echo.waiting - 1 });
  else restoredValues.delete(key);
  return true;
}

function restoredKey(
  deviceId: string,
  field: ModelMemoryField,
  agent: ModelMemoryAgent,
  providerId: string,
  model: string,
): string {
  return JSON.stringify([deviceId, field, agent, providerId, model]);
}

export function applySessionModelPrefPush(deviceId: string, payload: unknown): void {
  if (isScopedPeer(deviceId) || !payload || typeof payload !== 'object') return;
  const { agent, providerId, model, effort, fast } = payload as Record<string, unknown>;
  if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi') return;
  if (typeof providerId !== 'string' || !providerId || typeof model !== 'string' || !model) return;
  const memory = draftModelMemoryFor(deviceId);
  if (typeof effort === 'string' && effort) {
    if (consumeResetEcho(restoredKey(deviceId, 'effort', agent, providerId, model), effort)) {
      memory.clearEffort(agent, providerId, model);
    } else {
      memory.setEffort(agent, providerId, model, effort);
    }
  }
  if (typeof fast === 'boolean' || fast === 'ultrafast') {
    if (consumeResetEcho(restoredKey(deviceId, 'fast', agent, providerId, model), fast)) {
      memory.clearFast(agent, providerId, model);
    } else {
      memory.setFast(agent, providerId, model, fast);
    }
  }
}

export function makeSessionModelMemory(deviceId: string, send: SendToComputer): MobileModelMemoryAccessors {
  const memory = draftModelMemoryFor(deviceId);
  return {
    ...memory,
    setEffort: (agent, providerId, model, effort, options) => {
      restoredValues.delete(restoredKey(deviceId, 'effort', agent, providerId, model));
      memory.setEffort(agent, providerId, model, effort);
      if (agent !== 'acp' && !options?.localOnly) send(agent, providerId, model, { effort });
    },
    clearEffort: (agent, providerId, model, recommended) => {
      memory.clearEffort(agent, providerId, model);
      if (agent === 'acp' || !recommended) return;
      expectResetEcho(restoredKey(deviceId, 'effort', agent, providerId, model), recommended);
      send(agent, providerId, model, { effort: recommended });
    },
    setFast: (agent, providerId, model, enabled, options) => {
      restoredValues.delete(restoredKey(deviceId, 'fast', agent, providerId, model));
      memory.setFast(agent, providerId, model, enabled);
      if (agent !== 'acp' && !options?.localOnly) send(agent, providerId, model, { fast: enabled });
    },
    clearFast: (agent, providerId, model, recommended) => {
      memory.clearFast(agent, providerId, model);
      if (agent === 'acp' || recommended === undefined) return;
      expectResetEcho(restoredKey(deviceId, 'fast', agent, providerId, model), recommended);
      send(agent, providerId, model, { fast: recommended });
    },
  };
}

export function __resetForTest(): void {
  restoredValues.clear();
}
