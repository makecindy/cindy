import type { HookControlManager } from '../../desktop/src/main/hook-control/manager.js';
import type { ProviderHookView } from '../../desktop/src/shared/hookControlIpc.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

export interface OfficialBindingControlPorts {
  manager: HookControlManager;
  assertCurrent(): void;
  isListening(): boolean;
}

export const officialBindingDeadlineMs = 30_000;

export function createOfficialBindingControl(
  { manager, assertCurrent, isListening }: OfficialBindingControlPorts,
  { provider, label, statusAdvice, reconcile }: {
    provider: 'discord' | 'feishu';
    label: string;
    statusAdvice: string;
    reconcile(view: ProviderHookView): void;
  },
) {
  const snapshot = () => manager.snapshot()[provider];
  const isAuthoritative = () => manager.providerBindingIsCurrent(provider);
  const observers = new Set<() => void>();
  let reconcileQueued = false;

  function waitFor(signal: AbortSignal, ready: (view: ProviderHookView) => boolean) {
    return new Promise<ProviderHookView>((resolve, reject) => {
      function cleanup() {
        observers.delete(check);
        signal.removeEventListener('abort', check);
      }

      function check() {
        try {
          assertCurrent();
          if (!isListening() || signal.aborted) {
            throwIpcError('PRECONDITION_FAILED', label + ' result unknown; ' + statusAdvice);
          }
          const view = snapshot();
          if (view.status === 'error' || view.status === 'standby') {
            throwIpcError('PRECONDITION_FAILED', label + ' connection unavailable');
          }
          if (!ready(view)) return;
          cleanup();
          resolve(view);
        } catch (error) {
          cleanup();
          reject(error);
        }
      }

      observers.add(check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  }

  return {
    snapshot,
    isAuthoritative,
    waitFor,
    waitForAdmission(signal: AbortSignal) {
      return waitFor(signal, view => isAuthoritative() ||
        (view.status === 'connected' && !view.available && !view.capabilityPending));
    },
    waitForAuthoritative(signal: AbortSignal, ready: (view: ProviderHookView) => boolean) {
      return waitFor(signal, view => isAuthoritative() && ready(view));
    },
    cancelAttempt(id: string | null | undefined, appId?: string) {
      if (!id) return false;
      const row = snapshot().binding;
      return row?.attemptId === id && (appId === undefined || row.scopeId === appId) &&
        manager.providerBindCancel(provider);
    },
    notify(shouldReconcile = true) {
      for (const check of observers) check();
      if (reconcileQueued || !shouldReconcile) return;
      reconcileQueued = true;
      queueMicrotask(() => {
        reconcileQueued = false;
        try {
          assertCurrent();
          if (isListening()) reconcile(snapshot());
        } catch { /* The owner boundary owns shutdown. */ }
      });
    },
  };
}
