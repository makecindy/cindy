import type { HookControlManager } from '../../desktop/src/main/hook-control/manager.js';
import type { ProviderHookView } from '../../desktop/src/shared/hookControlIpc.js';
import { parseFeishuConnectUrl } from '../../desktop/src/main/hook-control/feishuDeepLink.js';
import { isFeishuAppId } from '../../desktop/src/shared/feishuAppId.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { HookIdentityRejection } from '../../desktop/src/main/hook-control/transport.js';

type AdmissionRejection =
  | { stage: 'negotiation'; code: 'FEISHU_CAPABILITY_UNAVAILABLE' }
  | { stage: 'binding'; code: 'FEISHU_BINDING_REJECTED' };

interface Ports {
  manager: HookControlManager;
  assertCurrent(): void;
  isListening(): boolean;
  getUrl(): string;
  report(rejection: AdmissionRejection): void;
}

const provider = 'feishu' as const;
const deadlineMs = 30_000;

function bindings(view: ProviderHookView) {
  return (view.multiBindAvailable ? view.bindings ?? [] : view.binding ? [view.binding] : [])
    .filter(row => row.state === 'confirmed' && row.bindingId);
}

export function createHostOfficialFeishuControl({ manager, assertCurrent, isListening, getUrl, report }: Ports) {
  const snapshot = () => manager.snapshot().feishu;
  const observers = new Set<() => void>();
  let attempt: { appId: string; id: string | null; started: boolean; replacement: boolean } | null = null;
  let rejection: HookIdentityRejection | AdmissionRejection | null = null;
  let busy = false;
  let queued = false;

  function disableUnused(view = snapshot()) {
    if (view.enabled && !busy && !attempt && !bindings(view).length && manager.providerBindingIsCurrent(provider)) {
      manager.setProviderEnabled(provider, false);
    }
  }

  function cancel(current = attempt) {
    const row = snapshot().binding;
    return Boolean(current && current.id && row?.attemptId === current.id && row.scopeId === current.appId &&
      manager.providerBindCancel(provider));
  }

  function rejectAdmission(failure: AdmissionRejection) {
    rejection = failure;
    report(failure);
  }

  function notify() {
    for (const check of observers) check();
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      try {
        assertCurrent();
        if (!isListening()) return;
        const view = snapshot();
        const current = attempt;
        const row = view.binding;
        if (current && current.started && row?.attemptId &&
            (row.state === 'pending' || row.state === 'awaiting_confirmation')) {
          current.id ??= row.attemptId;
          if (row.attemptId === current.id && !current.replacement &&
              (row.state === 'awaiting_confirmation' || row.scopeId !== current.appId)) {
            current.replacement = true;
            cancel(current);
            if (!busy) attempt = null;
          }
        } else if (current && !busy && row?.state !== 'pending' && row?.state !== 'awaiting_confirmation') {
          if (row?.attemptId === current.id && (row.state === 'denied' ||
              (row.state === 'failed' && row.reason !== 'cancelled'))) {
            rejectAdmission({ stage: 'binding', code: 'FEISHU_BINDING_REJECTED' });
          }
          attempt = null;
        }
        disableUnused();
      } catch { /* An owner or hold transition owns the shutdown. */ }
    });
  }

  function wait(signal: AbortSignal, ready: (view: ProviderHookView) => boolean) {
    return new Promise<ProviderHookView>((resolve, reject) => {
      function cleanup() {
        observers.delete(check);
        signal.removeEventListener('abort', check);
      }
      function check() {
        try {
          assertCurrent();
          if (!isListening() || signal.aborted) {
            throwIpcError('PRECONDITION_FAILED', 'Official Feishu result unknown; query status again');
          }
          const view = snapshot();
          if (view.status === 'error' || view.status === 'standby') {
            throwIpcError('PRECONDITION_FAILED', 'Official Feishu connection unavailable');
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

  function list() {
    const view = snapshot();
    const live = manager.providerBindingIsCurrent(provider);
    return {
      enabled: view.enabled,
      status: view.status,
      authoritative: live,
      coverage: live ? view.applications ? 'applications' : view.multiBindAvailable ? 'current-app' : 'single-binding' : 'unknown',
      applications: live ? view.applications?.map(({ appId, brand, appType }) => ({ appId, brand, appType })) : undefined,
      bindings: live ? bindings(view).map(row => ({
        appId: row.scopeId, bindingId: row.bindingId,
        canSelect: row.actions.includes('select_device'),
        workingDevice: row.workingDevice ?? null,
      })) : [],
      ...(rejection && { rejection }),
    };
  }

  async function connect(appId: unknown) {
    if (!isFeishuAppId(appId)) throwIpcError('INVALID_PARAMS', 'Invalid Feishu app ID');
    if (!getUrl()) throwIpcError('HOOK_ENDPOINT_UNAVAILABLE', 'Official Feishu hook endpoint is not configured for this region');
    if (attempt || busy) throwIpcError('PRECONDITION_FAILED', 'Official Feishu unavailable or busy');
    busy = true;
    rejection = null;
    const signal = AbortSignal.timeout(deadlineMs);
    const current = { appId, id: null as string | null, started: false, replacement: false };
    try {
      if (!snapshot().enabled) manager.setProviderEnabled(provider, true);
      const view = await wait(signal, next => manager.providerBindingIsCurrent(provider) ||
        (next.status === 'connected' && !next.available && !next.capabilityPending));
      if (!manager.providerBindingIsCurrent(provider) || !view.available) {
        rejectAdmission({ stage: 'negotiation', code: 'FEISHU_CAPABILITY_UNAVAILABLE' });
        throwIpcError('PRECONDITION_FAILED', 'Official Feishu capability unavailable');
      }
      if ((view.applications && !view.applications.some(app => app.appId === appId)) ||
          (!view.applications && view.binding?.scopeId && view.binding.scopeId !== appId) ||
          view.binding?.state === 'pending' || view.binding?.state === 'awaiting_confirmation') {
        throwIpcError('PRECONDITION_FAILED', 'Official Feishu application or binding changed');
      }
      attempt = current;
      assertCurrent();
      if (!manager.providerBindStart(provider, view.applications ? appId : undefined)) {
        throwIpcError('PRECONDITION_FAILED', 'Official Feishu could not start binding');
      }
      current.started = true;
      const next = await wait(signal, state => {
        const row = state.binding;
        return Boolean(current.replacement || row?.attemptId || row?.state === 'confirmed' ||
          row?.state === 'failed' || row?.state === 'denied');
      });
      assertCurrent();
      const row = next.binding;
      current.id ??= row?.attemptId ?? null;
      const url = row?.connectUrl;
      if (current.replacement || row?.state !== 'pending' || row.scopeId !== appId || !current.id ||
          !url || !row.expiresAt || row.expiresAt <= Date.now()) {
        if (row?.state === 'failed' || row?.state === 'denied') {
          rejectAdmission({ stage: 'binding', code: 'FEISHU_BINDING_REJECTED' });
        }
        throwIpcError('PRECONDITION_FAILED', current.replacement
          ? 'Official Feishu authorization was cancelled because it would replace an existing binding'
          : 'Official Feishu binding rejected or requires replacement');
      }
      const link = parseFeishuConnectUrl(url);
      if (link.appId !== appId) throwIpcError('PRECONDITION_FAILED', 'Official Feishu application mismatch');
      return { link: link.url, appId, expiresAt: row.expiresAt };
    } catch (error) {
      attempt = null;
      try {
        assertCurrent();
        if (isListening()) {
          cancel(current);
          // First-bind negotiation can fail before an authoritative snapshot.
          if (!bindings(snapshot()).length && snapshot().enabled) manager.setProviderEnabled(provider, false);
        }
      } catch { /* The owner boundary owns the shutdown. */ }
      throw error;
    } finally {
      busy = false;
      notify();
    }
  }

  return {
    notify,
    rejectIdentity(failure: HookIdentityRejection) { attempt = null; rejection = failure; notify(); },
    prepareStart(hasCachedBinding: boolean) {
      if (!hasCachedBinding && !attempt && snapshot().enabled) manager.setProviderEnabled(provider, false);
    },
    stop() {
      const current = attempt;
      attempt = null;
      try {
        assertCurrent();
        cancel(current);
        disableUnused();
      } finally { notify(); }
    },
    async control(action: string, value: unknown) {
      assertCurrent();
      if (!isListening()) throwIpcError('PRECONDITION_FAILED', 'Official Feishu is paused');
      if (action === 'official-list') return list();
      if (action === 'official-connect') return connect(value);
      if (action === 'official-cancel') {
        const row = snapshot().binding;
        const cancelled = Boolean(row?.expiresAt && row.expiresAt > Date.now()
          && manager.providerBindingIsCurrent(provider) && cancel());
        if (cancelled) attempt = null;
        notify();
        return { cancelled };
      }
      if (action !== 'official-select' && action !== 'official-remove') {
        throwIpcError('INVALID_PARAMS', 'Unknown official Feishu operation');
      }
      const view = snapshot();
      const matching = bindings(view).filter(row => row.bindingId === value);
      if (busy || !manager.providerBindingIsCurrent(provider) || typeof value !== 'string' || matching.length !== 1) {
        throwIpcError('PRECONDITION_FAILED', 'Official Feishu binding changed; query status again');
      }
      const row = matching[0]!;
      if (action === 'official-select') {
        if (!row.actions.includes('select_device')) throwIpcError('PRECONDITION_FAILED', 'Working computer selection unavailable');
        await manager.providerBindSelect(provider, value);
      } else {
        if (!manager.providerBindRevoke(provider, value)) throwIpcError('PRECONDITION_FAILED', 'Official Feishu binding could not be revoked');
        await wait(AbortSignal.timeout(deadlineMs), next => {
          // A reduced snapshot may hide a still-bound application. Resolve
          // only when the service still covers the app we asked to revoke.
          const sameScope = next.applications
            ? next.applications.some(app => app.appId === row.scopeId)
            : !view.applications && next.binding?.scopeId === row.scopeId;
          return manager.providerBindingIsCurrent(provider) && sameScope &&
            !bindings(next).some(binding => binding.bindingId === value);
        });
      }
      assertCurrent();
      return list();
    },
  };
}
