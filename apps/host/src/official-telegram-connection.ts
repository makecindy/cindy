import path from 'node:path';
import {
  createHookControlManager, type HookControlManagerDeps,
} from '../../desktop/src/main/hook-control/manager.js';
import { createSlackHookStore } from '../../desktop/src/main/hook-control/store.js';
import { createHookTransport, type HookIdentityRejection } from '../../desktop/src/main/hook-control/transport.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import type { TelegramHookView } from '../../desktop/src/shared/hookControlIpc.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { createHostWebSocketAgent } from './outbound.mjs';

interface OfficialTelegramConnectionPorts extends Pick<HookControlManagerDeps,
  'agents' | 'deviceInfo' | 'dispatcher' | 'getAuthToken' | 'getTelegramUrl' |
  'listAgentModels' | 'listRecentSessions' | 'refreshAuthToken'> {
  ownerRoot: string;
  accountFingerprint: string;
  isCurrent(): boolean;
  assertWritable(): void;
}

const telegram = 'telegram' as const;
const unavailable = () => '';
const CONTROL_DEADLINE_MS = 30_000;

/** Keep provider error text, binding links, and Telegram identities out of status. */
function projectStatus(view: TelegramHookView) {
  return {
    enabled: view.enabled,
    status: view.status,
    bindingState: view.binding?.state ?? 'none',
    available: view.available,
  };
}

export function createHostOfficialTelegramConnection(ports: OfficialTelegramConnectionPorts) {
  const logger = createLogger('host:official-telegram');
  // Server diagnostics may contain provider responses or authorization material.
  const log = {
    info() {},
    warn() { logger.warn('Official Telegram operation failed'); },
  };
  const assertCurrent = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
    ports.assertWritable();
  };
  const store = createSlackHookStore({
    filePath: path.join(ports.ownerRoot, 'official-hook-settings.json'),
    defaultUrl: unavailable,
    getAccountFingerprint: () => ports.accountFingerprint,
    log,
  });
  let listening = false;
  let identityRejection: HookIdentityRejection | null = null;
  let bindingCommandRunning = false;
  let attempt: { started: boolean; id: string | null; replacement: boolean } | null = null;
  const observers = new Set<() => void>();
  const notifyObservers = () => {
    for (const notify of observers) notify();
  };
  const manager = createHookControlManager({
    ...ports,
    store,
    log,
    getXUrl: unavailable,
    getFeishuUrl: unavailable,
    getDiscordUrl: unavailable,
    accountInitiallyActive: false,
    isAvailable: () => listening && ports.isCurrent(),
    createTransport: options => createHookTransport({
      ...options,
      onIdentityRejected(failure) {
        identityRejection = failure;
        logger.warn('Official Telegram device identity rejected', failure);
      },
    }, { resolveOutboundAgent: createHostWebSocketAgent }),
    notifyStatus({ telegram: view }) {
      const current = attempt;
      // The shared manager creates an optimistic pending row with no attempt
      // ID only when it actually writes a local start frame.
      if (current && view.binding?.state === 'pending' && view.binding.attemptId === null) {
        current.started = true;
      }
      if (current?.started && view.binding?.attemptId) {
        current.id ??= view.binding.attemptId;
        if (current.id === view.binding.attemptId && view.binding.state === 'awaiting_confirmation' &&
            !current.replacement) {
          current.replacement = true;
          // The shared manager is still applying this provider frame.
          queueMicrotask(() => {
            try {
              if (listening && ports.isCurrent() && manager.snapshot().telegram.binding?.attemptId === current.id) {
                manager.providerBindCancel(telegram);
              }
            } catch { log.warn(); }
          });
        }
      }
      if (!bindingCommandRunning && view.binding?.state !== 'pending' && view.binding?.state !== 'awaiting_confirmation') {
        attempt = null;
      }
      notifyObservers();
    },
  });
  const snapshot = () => manager.snapshot().telegram;

  async function waitForBinding(signal: AbortSignal, ready: (view: TelegramHookView) => boolean) {
    return new Promise<TelegramHookView>((resolve, reject) => {
      const cleanup = () => {
        observers.delete(check);
        signal.removeEventListener('abort', check);
      };
      function check() {
        try {
          assertCurrent();
          if (!listening) throwIpcError('PRECONDITION_FAILED', 'Official Telegram is paused');
          if (signal.aborted) throwIpcError('PRECONDITION_FAILED', 'Official Telegram response timed out');
          const view = snapshot();
          if (view.status === 'standby' || view.status === 'error' ||
              (view.status === 'connected' && !view.available && !view.capabilityPending)) {
            throwIpcError('PRECONDITION_FAILED', 'Official Telegram connection was rejected');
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

  function cancelBinding() {
    const id = attempt?.id;
    if (id === null || id === undefined || snapshot().binding?.attemptId !== id) return false;
    return manager.providerBindCancel(telegram);
  }

  async function connect() {
    if (bindingCommandRunning || attempt) throwIpcError('PRECONDITION_FAILED', 'A binding attempt is already in progress');
    if (!ports.getTelegramUrl()) throwIpcError('PRECONDITION_FAILED', 'Official Telegram is unavailable in this region');
    if (snapshot().binding?.state === 'confirmed') {
      throwIpcError('PRECONDITION_FAILED', 'Official Telegram already has a binding');
    }
    identityRejection = null;
    const signal = AbortSignal.timeout(CONTROL_DEADLINE_MS);
    const enabled = snapshot().enabled;
    const current = { started: false, id: null as string | null, replacement: false };
    bindingCommandRunning = true;
    try {
      // On an enabled lane, let any reconnect retire the cache before acting.
      // The shared toggle starts a new attempt only after authoritative none.
      if (enabled) await waitForBinding(signal, view => !view.enabled || manager.providerBindingIsCurrent(telegram));
      assertCurrent();
      const before = snapshot();
      if (before.binding?.state === 'confirmed' || before.binding?.state === 'pending' ||
          before.binding?.state === 'awaiting_confirmation') {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram already has a binding or authorization in progress');
      }
      attempt = current;
      if (!before.enabled) manager.setProviderEnabled(telegram, true);
      else if (!manager.providerBindingIsCurrent(telegram) || !manager.providerBindStart(telegram)) {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram binding could not start');
      }
      const view = await waitForBinding(signal, next => current.replacement ||
        (!current.started && next.binding?.state === 'confirmed') || next.binding?.state === 'failed' ||
        Boolean(current.started && current.id));
      assertCurrent();
      if (current.replacement) {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram requested replacement confirmation');
      }
      if (!current.started && view.binding?.state === 'confirmed') {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram already has a binding');
      }
      const expiresAt = view.binding?.expiresAt;
      const link = manager.providerActionUrl(telegram, 'connect');
      if (view.binding?.state !== 'pending' || current.id !== view.binding.attemptId ||
          !link || expiresAt == null || expiresAt <= Date.now()) {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram binding was rejected');
      }
      return { link, expiresAt };
    } catch (error) {
      try {
        assertCurrent();
        cancelBinding();
        if (!enabled && snapshot().binding?.state !== 'confirmed') manager.setProviderEnabled(telegram, false);
      } finally {
        attempt = null;
      }
      throw error;
    } finally {
      bindingCommandRunning = false;
    }
  }

  return {
    /** Only an owner-local control endpoint may call this function. */
    async control(action: string, bindingId?: unknown) {
      assertCurrent();
      switch (action) {
        case 'official-list': {
          const view = snapshot();
          return {
            ...projectStatus(view),
            bindingId: view.binding?.state === 'confirmed' ? view.binding.bindingId : null,
            ...(identityRejection && { rejection: identityRejection }),
          };
        }
        case 'official-connect':
          return connect();
        case 'official-cancel':
          return { cancelled: cancelBinding() };
        case 'official-remove': {
          if (typeof bindingId !== 'string' || !bindingId || !manager.providerBindingIsCurrent(telegram) ||
              !manager.providerBindRevoke(telegram, bindingId)) {
            throwIpcError('PRECONDITION_FAILED', 'Official Telegram binding changed or is unavailable');
          }
          const view = await waitForBinding(AbortSignal.timeout(CONTROL_DEADLINE_MS),
            next => next.binding?.state !== 'confirmed' || next.binding.bindingId !== bindingId);
          return projectStatus(view);
        }
        default:
          throwIpcError('INVALID_PARAMS', 'Unknown official Telegram operation');
      }
    },
    status: () => projectStatus(snapshot()),
    start() {
      if (listening || !ports.isCurrent()) return;
      try { ports.assertWritable(); } catch { return; }
      listening = true;
      manager.activateAccount();
    },
    async pause() {
      listening = false;
      attempt = null;
      notifyObservers();
      await manager.deactivateAccount();
    },
    close() {
      listening = false;
      attempt = null;
      notifyObservers();
      manager.dispose();
    },
  };
}
