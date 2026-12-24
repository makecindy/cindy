import type { PluginViewUsageActivation } from '../../shared/pluginUsage.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { CardActionResult } from './cardActionDispatch.js';

export interface PluginInteractionAuthority {
  owner(): string | null;
  profileHoldGeneration(): number;
  assertWritable(): void;
}

type Guard = () => void;
const interaction = new AsyncLocalStorage<Guard>();

export function currentPluginInteractionGuard() { return interaction.getStore(); }

export function runImmediatePluginInteraction<T>(check: Guard, operation: () => T): T {
  check();
  return interaction.run(check, operation);
}

export function requireCurrentPluginInteraction(): void {
  interaction.getStore()?.();
}

export function isCurrentPluginInteraction(): boolean {
  try { requireCurrentPluginInteraction(); return true; } catch { return false; }
}

export function capturePluginInteraction(authority: PluginInteractionAuthority, target: Guard): Guard {
  authority.assertWritable();
  const owner = authority.owner();
  const generation = authority.profileHoldGeneration();
  const outer = interaction.getStore();
  const check = () => {
    outer?.();
    authority.assertWritable();
    if (owner === null || authority.owner() !== owner || authority.profileHoldGeneration() !== generation)
      throwIpcError('PRECONDITION_FAILED', 'Plugin interaction expired');
    target();
  };
  check();
  return check;
}

export function runPluginInteraction<T>(check: Guard, operation: () => Promise<T>): Promise<T> {
  check();
  return interaction.run(check, async () => {
    const result = await operation();
    check();
    return result;
  });
}

export async function confirmPluginInteraction(confirm: () => Promise<boolean>, current: () => boolean) {
  if (!current()) return undefined;
  const decision = await confirm();
  return current() ? decision : undefined;
}

export function dispatchPluginPipe<F extends Promise<unknown> | undefined>(
  id: string, payload: unknown, current: () => boolean,
  execution: (id: string, payload: unknown, current: () => boolean) => Promise<unknown> | undefined,
  activity: (id: string) => void, autonomous: (id: string) => void,
  fallback: (type: unknown) => F,
): Promise<unknown> | F {
  if (!current()) throwIpcError('PERMISSION_DENIED', 'Plugin process changed');
  const type = (payload as { type?: unknown } | null)?.type;
  if (type !== 'host-tool-request') {
    if (type === 'ui-state-update' || type === 'recommendations-update' || type === 'host-request' ||
        type === 'session-state-request' || type === 'change-checks-request' || type === 'change-check-result') activity(id);
    else autonomous(id);
  }
  return execution(id, payload, current) ?? fallback(type);
}

export function pingPluginLogic<T>(id: string | null | undefined, requireAvailable: (id: string) => void, consumers: (id: string) => T) {
  if (!id) throwIpcError('PERMISSION_DENIED', '非意识电子脑上下文');
  requireAvailable(id);
  const nativeUiConsumers = consumers(id);
  return { ok: true, id, ...(nativeUiConsumers ? { nativeUiConsumers } : {}) };
}

export function localCardActionReply(result: CardActionResult) {
  if (!result.ok && result.reason === 'ghost-unavailable') {
    throwIpcError('DELIVERY_FAILED', 'Plugin card action was not sent');
  }
  return { ok: result.ok };
}

export function currentPendingSnapshot<T>(current: boolean, tracker?: { snapshot(): T }) {
  return current && tracker ? tracker.snapshot() : {};
}

export function createCardReplyOwnership() {
  const MAX_CLICK_ENTRIES = 512;
  const byClick = new Map<string, { callId: string; current(): boolean }>();
  function forgetClick(click: string) {
    byClick.delete(click);
  }
  function forget(callId: string) {
    for (const [click, entry] of [...byClick]) {
      if (entry.callId === callId) byClick.delete(click);
    }
  }
  return {
    forget,
    forgetClick,
    clear() { byClick.clear(); },
    issued(callId: string, click: string, current: () => boolean) {
      byClick.delete(click);
      while (byClick.size >= MAX_CLICK_ENTRIES) {
        const oldest = byClick.keys().next().value;
        if (oldest === undefined) break;
        byClick.delete(oldest);
      }
      byClick.set(click, { callId, current });
    },
    acknowledge(payload: unknown, accept: () => boolean) {
      const click = (payload as { clickId?: unknown } | null)?.clickId;
      if (typeof click !== 'string') return false;
      const entry = byClick.get(click);
      if (!entry || !entry.current()) return false;
      return accept();
    },
  };
}

export function currentPluginMedia<T>(resolved: T, current: () => boolean) {
  if (!current()) throwIpcError('NOT_FOUND', '媒体来源已变化，请从当前插件面板重试');
  return resolved;
}

export function recordCurrentViewActivation(activation: PluginViewUsageActivation, ghost: {
  enabled: boolean; approval: { state: string; revision?: string }; manifest: { mainView?: unknown; panel?: unknown; taskView?: unknown };
} | null | undefined, record: () => void) {
  if (!ghost?.enabled || ghost.approval.state !== 'approved' || ghost.approval.revision !== activation.revision) return;
  const { kind } = activation, { manifest } = ghost;
  if (kind === 'main-view' ? manifest.mainView : kind === 'panel' ? manifest.panel || manifest.mainView : manifest.taskView) record();
}
