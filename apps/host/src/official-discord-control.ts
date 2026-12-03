import type { HookIdentityRejection } from '../../desktop/src/main/hook-control/transport.js';
import type { ProviderHookView } from '../../desktop/src/shared/hookControlIpc.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { createOfficialBindingControl, officialBindingDeadlineMs, type OfficialBindingControlPorts } from './official-binding-control.js';

type Rejection = HookIdentityRejection
  | { stage: 'negotiation'; code: 'DISCORD_CAPABILITY_UNAVAILABLE' }
  | { stage: 'binding'; code: 'DISCORD_BINDING_REJECTED' | 'DISCORD_DEVICE_IDENTITY_REJECTED' };

interface Ports extends OfficialBindingControlPorts {
  getUrl(): string;
  report(rejection: Rejection): void;
}

const provider = 'discord' as const;

export function createHostOfficialDiscordControl(ports: Ports) {
  const { manager, assertCurrent, isListening, getUrl, report } = ports;
  const binding = createOfficialBindingControl(ports, {
    provider, label: 'Official Discord', statusAdvice: 'query local status', reconcile,
  });
  const { snapshot, isAuthoritative } = binding;
  let attempt: { id: string | null } | null = null;
  let rejection: Rejection | null = null;
  let busy = false;

  function recordRejection(failure: Rejection) {
    rejection = failure;
    report(failure);
  }

  function cancel() {
    if (!binding.cancelAttempt(attempt?.id)) return false;
    attempt = null;
    return true;
  }

  function disableUnused(view = snapshot()) {
    // A code can be claimed on the server while this Host is disconnected.
    if (!busy && !attempt && view.enabled && view.binding?.state !== 'confirmed' && isAuthoritative()) {
      manager.setProviderEnabled(provider, false);
    }
  }

  function reconcile(view: ProviderHookView) {
    const row = view.binding;
    const matchesAttempt = attempt?.id != null && row?.attemptId === attempt.id;
    if (matchesAttempt && row.state === 'awaiting_confirmation') {
      // The server still requires confirmation in Discord. This CLI never authorizes replacement.
      cancel();
    }
    const stillActive = matchesAttempt && (row.state === 'pending' || row.state === 'awaiting_confirmation');
    // The manager clears the code on disconnect. Keep the ID for a replacement notice on the next connection.
    const reconnecting = row?.state === 'failed' && row.reason === 'connection-changed' && !isAuthoritative();
    if (attempt && !busy && !stillActive && !reconnecting) {
      if (matchesAttempt && (row.state === 'denied' ||
          (row.state === 'failed' && row.reason !== 'cancelled' && row.reason !== 'connection-changed'))) {
        recordRejection({ stage: 'binding', code: 'DISCORD_BINDING_REJECTED' });
      }
      attempt = null;
    }
    disableUnused(view);
  }

  function notify(view?: ProviderHookView) {
    binding.notify(isListening() && (!view || !!attempt || (view.enabled && view.binding?.state !== 'confirmed')));
  }

  function list() {
    const view = snapshot();
    const authoritative = isAuthoritative();
    const binding = authoritative && view.binding?.state === 'confirmed' ? view.binding : null;
    return {
      status: view.status, enabled: view.enabled, authoritative, authorizing: attempt !== null,
      binding: binding ? { bindingId: binding.bindingId, appId: binding.scopeId, userId: binding.principalId } : null,
      ...(rejection && { rejection }),
    };
  }

  async function connect() {
    const initialView = snapshot();
    if (!getUrl()) {
      throwIpcError('HOOK_ENDPOINT_UNAVAILABLE', 'Official Discord hook endpoint is not configured for this region');
    }
    if (busy || attempt || initialView.binding?.state === 'confirmed') {
      throwIpcError('PRECONDITION_FAILED', 'Official Discord is unavailable, busy or already bound');
    }
    busy = true;
    rejection = null;
    const signal = AbortSignal.timeout(officialBindingDeadlineMs);
    const current = { id: null as string | null };
    let startSent = false;
    try {
      if (!initialView.enabled) manager.setProviderEnabled(provider, true);
      const view = await binding.waitForAdmission(signal);
      assertCurrent();
      if (!isAuthoritative()) {
        recordRejection({ stage: 'negotiation', code: 'DISCORD_CAPABILITY_UNAVAILABLE' });
        throwIpcError('PRECONDITION_FAILED', 'Official Discord capability unavailable');
      }
      if (view.binding?.state !== 'none' || !manager.providerBindStart(provider)) {
        throwIpcError('PRECONDITION_FAILED', 'Official Discord binding changed or could not start');
      }
      startSent = true;
      attempt = current;
      const next = await binding.waitFor(signal, ({ binding }) =>
        Boolean(binding?.attemptId || binding?.state === 'confirmed' || binding?.state === 'failed'));
      assertCurrent();
      const row = next.binding;
      current.id = row?.attemptId ?? null;
      const link = manager.providerActionUrl(provider, 'connect');
      if (row?.state === 'awaiting_confirmation') {
        recordRejection({ stage: 'binding', code: 'DISCORD_BINDING_REJECTED' });
        throwIpcError('PRECONDITION_FAILED', 'Official Discord authorization was cancelled because it would replace an existing binding');
      }
      if (!isAuthoritative() || row?.state !== 'pending' || !current.id || !link ||
          !row.bindCode || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(row.bindCode) ||
          !row.expiresAt || row.expiresAt <= Date.now()) {
        if (isAuthoritative() && row?.state === 'failed') {
          recordRejection({ stage: 'binding', code: row.reason === 'invalid-device-identity'
            ? 'DISCORD_DEVICE_IDENTITY_REJECTED' : 'DISCORD_BINDING_REJECTED' });
        }
        throwIpcError('PRECONDITION_FAILED', 'Official Discord authorization unavailable');
      }
      return { link, bindCode: row.bindCode, expiresAt: row.expiresAt };
    } catch (error) {
      try {
        assertCurrent();
        cancel();
        // Failed initial admission can leave an enabled lane with no snapshot.
        // Only undo a connection opened here that never sent a binding request.
        if (!initialView.enabled && !startSent && isListening()) manager.setProviderEnabled(provider, false);
      } catch { /* The owner boundary owns shutdown. */ }
      attempt = null;
      throw error;
    } finally {
      busy = false;
      notify();
    }
  }

  async function remove(bindingId: unknown) {
    if (busy || typeof bindingId !== 'string' || !bindingId || bindingId.length > 128 ||
        !isAuthoritative() || !manager.providerBindRevoke(provider, bindingId)) {
      throwIpcError('PRECONDITION_FAILED', 'Official Discord binding changed; query local status');
    }
    busy = true;
    try {
      await binding.waitForAuthoritative(AbortSignal.timeout(officialBindingDeadlineMs), next =>
        next.binding?.state !== 'confirmed' || next.binding.bindingId !== bindingId);
      assertCurrent();
    } finally {
      busy = false;
      notify();
    }
    disableUnused();
    return list();
  }

  return {
    notify,
    rejectIdentity(failure: HookIdentityRejection) {
      attempt = null;
      recordRejection(failure);
    },
    prepareStart(hasCachedBinding: boolean) {
      if (!hasCachedBinding && snapshot().enabled) manager.setProviderEnabled(provider, false);
    },
    stop() {
      try { assertCurrent(); cancel(); } finally {
        attempt = null;
        notify();
      }
    },
    async control(action: string, value: unknown) {
      assertCurrent();
      if (!isListening()) throwIpcError('PRECONDITION_FAILED', 'Official Discord is paused');
      switch (action) {
        case 'official-list': return list();
        case 'official-connect': return connect();
        case 'official-cancel': {
          const cancelled = cancel();
          disableUnused();
          return { cancelled };
        }
        case 'official-remove': return remove(value);
        default: throwIpcError('INVALID_PARAMS', 'Unknown official Discord operation');
      }
    },
  };
}
