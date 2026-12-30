import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import type { ForgeOidcInstallConfirmFacts, ForgeOidcInstallConfirmPush } from '../../../../desktop/src/main/cindy-brain/forgeOidcInstallConfirmBridge.js';
import { GhostConfirmSlot, type GhostConfirmShowParams } from '../../../../desktop/src/main/cindy-brain/confirmSlot.js';
import { GhostFormSlot } from '../../../../desktop/src/main/cindy-brain/formSlot.js';
import { GhostFormDialogBridge } from '../../../../desktop/src/main/cindy-brain/ghostFormDialogBridge.js';
import { GhostModelPicker, isGhostCardModelRouteAvailable } from '../../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import { createPluginLiveScreens } from './pluginLiveScreensCore.js';
import type { PluginOperation } from '../../../../desktop/src/main/cindy-brain/pluginRetirement.js';
import { createPluginWindowReplies, resolvePluginWindowReply, type WindowReplyTarget } from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import type { RuntimePluginHostPorts } from '../../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { PLUGIN_PUBLISHER_CONFIRM_CHANNEL, PLUGIN_PUBLISHER_PROGRESS_CHANNEL } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { GHOST_CONFIRM_TIMEOUT_MS, type GhostPipeConfirmResult, type InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { GHOST_FORM_TIMEOUT_MS, type GhostPipeFormResult } from '../../../../desktop/src/shared/ghostForm.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart, parsePluginInstanceId } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { GhostInstallConsentFacts } from '../../../../desktop/src/shared/ghostInstallConsent.js';
import type { PluginModelPickerResult } from '../../../../desktop/src/shared/pluginModelPicker.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { createHostConfirmations, HostPromptDocumentTarget } from '../../host-confirmations.js';
import type { HostPluginCapabilityAnswer } from '../../plugins/pluginCapabilityConsentCore.js';
import { projectGhostRoster } from '../../plugins/roster-changed.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createPluginApprovalRuntime } from './plugin43/approval.js';

const GHOST_UI_PROMPTS_CHANGED_CHANNEL = 'ghosts:ui-prompts-changed';

type HostPluginRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type HostConfirmationsHandle = Pick<
  ReturnType<typeof createHostConfirmations>,
  'captureDocument' | 'installDocument' | 'confirmDocument' | 'sendPromptToDocument' | 'documentConnectionId' | 'selectPromptDocument'
>;
type AdmissionLease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

export interface PluginWindowPromptsRuntimeBinding {
  beginOperation(id: string): PluginOperation;
  getGhost(id: string): InstalledGhost | null;
  installation(id: string): string | null;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  ownerScopeKey(): string | null;
  isAvailable(): boolean;
}

export interface HostPluginWindowPromptsPorts {
  confirmations: Pick<
    HostConfirmationsHandle,
    'captureDocument' | 'confirmDocument' | 'sendPromptToDocument' | 'documentConnectionId' | 'selectPromptDocument'
  > & Partial<Pick<ReturnType<typeof createHostConfirmations>, 'selectMainPromptDocument' | 'installDocument'>>;
  admission: HostTaskWriteAdmissionDeps;
  lease(): AdmissionLease | null;
  readOwnerStamp?: () => HostIpcOwnerStamp | null;
  formTimeoutMs?: number;
  pickerTimeoutMs?: number;
  forgeConfirmTimeoutMs?: number;
  confirmTimeoutMs?: number;
  isRemoteCallActive?: (id: string, callId?: string) => boolean;
  now?: () => number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginWindowPrompts {
  liveScreens?: ReturnType<typeof createPluginLiveScreens>;
  canRequestTaskCapability?(id: string): boolean;
  requestTaskCapability?(id: string, facts: GhostInstallConsentFacts, isCurrent: () => boolean): Promise<HostPluginCapabilityAnswer>;
  resolveLiveScreen?(caller: HostIpcHandlerContext, raw: unknown): boolean;
  bindRuntime(binding: PluginWindowPromptsRuntimeBinding): () => void;
  handleFormRequest(id: string, payload: unknown): Promise<GhostPipeFormResult>;
  handleModelPickerRequest(
    id: string,
    payload: unknown,
    isCurrent?: () => boolean,
    signal?: AbortSignal,
  ): Promise<PluginModelPickerResult>;
  resolveForm(caller: HostIpcHandlerContext, raw: unknown): Promise<{ handled: boolean }>;
  resolveModelPicker(caller: HostIpcHandlerContext, raw: unknown): Promise<{ handled: boolean; accepted: boolean }>;
  handleConfirmRequest(id: string, payload: unknown, isCurrent?: () => boolean): Promise<GhostPipeConfirmResult>;
  confirmCompanionAllow?(
    id: string,
    prompt: { title: string; body: string; confirmText: string; cancelText: string },
    isCurrent: () => boolean,
  ): Promise<boolean>;
  requestForgeOidcInstallConfirm(
    facts: ForgeOidcInstallConfirmFacts,
    guard?: { isCurrent?: () => boolean; signal?: AbortSignal },
  ): Promise<boolean>;
  resolveForgeOidcInstallConfirm(caller: HostIpcHandlerContext, raw: unknown): Promise<{ handled: boolean }>;
  confirmInMainWindow(
    ghost: InstalledGhost,
    dialog: { message: string; confirmText: string; cancelText: string },
    isCurrent: () => boolean,
  ): Promise<boolean | null>;
  invalidatePlugin(id: string): void;
  invalidateAll(): void;
  close(): void;
}

function expired(message = 'Original plugin confirmation window is unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createPluginConfirmationWindowCapabilities(
  readConfirmations: () => Pick<HostConfirmationsHandle, 'sendPromptToDocument'> | null,
) {
  return (registration: DocumentRegistration) => ({
    send(channel: string, payload: unknown) {
      if (channel !== PLUGIN_PUBLISHER_CONFIRM_CHANNEL && channel !== PLUGIN_PUBLISHER_PROGRESS_CHANNEL) {
        throwIpcError('PERMISSION_DENIED', 'Unsupported Host plugin confirmation push channel');
      }
      const confirmations = readConfirmations();
      if (!confirmations || !confirmations.sendPromptToDocument(registration, channel, payload)) {
        expired('Original plugin confirmation window is unavailable');
      }
    },
  });
}

export function createHostPluginWindowPrompts(ports: HostPluginWindowPromptsPorts): HostPluginWindowPrompts {
  const now = ports.now ?? Date.now;
  const formTimeoutMs = ports.formTimeoutMs ?? GHOST_FORM_TIMEOUT_MS;
  const pickerTimeoutMs = ports.pickerTimeoutMs ?? Math.min(GHOST_CONFIRM_TIMEOUT_MS, 90_000);
  const forgeConfirmTimeoutMs = ports.forgeConfirmTimeoutMs ?? GHOST_CONFIRM_TIMEOUT_MS;
  const confirmTimeoutMs = ports.confirmTimeoutMs ?? GHOST_CONFIRM_TIMEOUT_MS;
  const replies = createPluginWindowReplies(now);
  interface PendingForgeConfirm {
    readonly requestId: string;
    readonly ghostId: string;
    readonly registration: DocumentRegistration;
    readonly connectionId: number;
    readonly isReplyCurrent: () => boolean;
    readonly settle: (confirmed: boolean, dismiss: boolean) => void;
  }
  const forgePending = new Map<string, PendingForgeConfirm>();
  let runtimeBinding: PluginWindowPromptsRuntimeBinding | null = null;
  let closed = false;

  const isRuntimeAvailable = () => !closed && Boolean(runtimeBinding?.isAvailable());

  function cancelAllForgePending(dismiss = true): void {
    for (const entry of [...forgePending.values()]) {
      entry.settle(false, dismiss);
    }
  }

  function cancelForgePendingForPlugin(id: string): void {
    const parsedGhostId = parsePluginInstanceId(id)?.ghostId ?? null;
    for (const entry of [...forgePending.values()]) {
      if (entry.ghostId === id || (parsedGhostId !== null && entry.ghostId === parsedGhostId)) {
        entry.settle(false, true);
      }
    }
  }

  interface OriginalPrompt {
    readonly target: HostPromptDocumentTarget;
    readonly registration: DocumentRegistration;
    readonly connectionId: number;
    readonly isReplyCurrent: () => boolean;
    readonly release: () => void;
  }

  function captureOriginalPrompt(guard?: { isCurrent?: () => boolean; signal?: AbortSignal }, mainOnly = false): OriginalPrompt | null {
    const readOwner = ports.readOwnerStamp ?? ports.admission.readOwnerStamp;
    const bound = runtimeBinding;
    const owner = readOwner();
    const scope = activeOwnerScopeKey();
    const dbOwner = getCurrentDbClientSnapshot();
    const lease = ports.lease();
    if (
      closed
      || !bound
      || !bound.isAvailable()
      || !owner?.dataOwnerId
      || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp())
      || !dbOwner
      || dbOwner.userId !== owner.dataOwnerId
      || !lease
      || guard?.signal?.aborted
      || guard?.isCurrent?.() === false
    ) {
      return null;
    }
    const lifetime = new AbortController();
    let writable: () => void;
    try {
      if (realpathSync.native(getUserDataDir()) !== lease.profile) return null;
      writable = captureHostTaskWriteAdmission(ports.admission, { owner, signal: lifetime.signal });
      writable();
      lease.assertCurrent();
    } catch {
      return null;
    }
    const target = mainOnly ? ports.confirmations.selectMainPromptDocument?.() : ports.confirmations.selectPromptDocument();
    if (!target || !matchesHostIpcOwnerStamp(target.registration.owner, owner)) return null;
    const { registration, id: connectionId } = target;
    const isReplyCurrent = () => {
      const currentOwner = readOwner();
      if (
        closed
        || runtimeBinding !== bound
        || !bound.isAvailable()
        || registration.signal.aborted
        || ports.confirmations.documentConnectionId(registration) !== connectionId
        || guard?.signal?.aborted
        || guard?.isCurrent?.() === false
        || !currentOwner
        || !matchesHostIpcOwnerStamp(owner, currentOwner)
        || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp())
        || scope !== activeOwnerScopeKey()
        || getCurrentDbClientSnapshot() !== dbOwner
        || ports.lease() !== lease
      ) {
        return false;
      }
      try {
        writable();
        lease.assertCurrent();
        return realpathSync.native(getUserDataDir()) === lease.profile;
      } catch {
        return false;
      }
    };
    return { target, registration, connectionId, isReplyCurrent, release: () => lifetime.abort() };
  }

  const confirmPending = new Map<string, Set<AbortController>>();
  let confirmGuard: (() => boolean) | null = null;

  function cancelConfirms(id?: string): void {
    for (const [ghostId, pending] of [...confirmPending]) {
      if (id !== undefined && ghostId !== id) continue;
      for (const abort of [...pending]) abort.abort();
    }
  }

  async function confirmOnOriginal(original: OriginalPrompt, params: GhostConfirmShowParams): Promise<boolean> {
    const abort = new AbortController();
    const pending = confirmPending.get(params.ghostId) ?? new Set<AbortController>();
    confirmPending.set(params.ghostId, pending);
    pending.add(abort);
    const timeoutId = setTimeout(() => abort.abort(), confirmTimeoutMs);
    timeoutId.unref?.();
    const signal = AbortSignal.any([original.registration.signal, abort.signal]);
    try {
      return await ports.confirmations.confirmDocument({
        registration: original.registration,
        signal,
        assertCurrent() {
          if (signal.aborted || !original.isReplyCurrent()) expired();
        },
      }, {
        ghostId: params.ghostId,
        ghostName: params.ghostName,
        ...(params.iconDataUrl ? { iconDataUrl: params.iconDataUrl } : {}),
        body: params.body,
        confirmText: params.confirmText,
        cancelText: params.cancelText,
        danger: params.danger,
      });
    } finally {
      clearTimeout(timeoutId);
      pending.delete(abort);
      if (!pending.size && confirmPending.get(params.ghostId) === pending) confirmPending.delete(params.ghostId);
      original.release();
    }
  }

  const confirmSlot = new GhostConfirmSlot({
    beginOperation(id) {
      const bound = runtimeBinding;
      if (!bound || closed) throw new Error('Plugin confirm runtime is unavailable');
      return bound.beginOperation(id);
    },
    getGhost(id) {
      return isRuntimeAvailable() ? runtimeBinding?.getGhost(id) ?? null : null;
    },
    ...(ports.isRemoteCallActive ? { isRemoteCallActive: ports.isRemoteCallActive } : {}),
    async showConfirm(params) {
      const isCurrent = confirmGuard;
      if (params.mobilePageId !== undefined) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      const original = captureOriginalPrompt(isCurrent ? { isCurrent } : undefined);
      if (!original) throw new Error('没有可挂靠的宿主窗口');
      return confirmOnOriginal(original, params);
    },
    now,
    log: ports.log,
  });

  const formBridge = new GhostFormDialogBridge({
    timeoutMs: formTimeoutMs,
    log: ports.log,
    deliver(payload) {
      if (!isRuntimeAvailable()) return null;
      const target = ports.confirmations.selectPromptDocument();
      if (!target) return null;
      const { registration, id } = target;
      const isReplyCurrent = () =>
        isRuntimeAvailable()
        && !registration.signal.aborted
        && ports.confirmations.documentConnectionId(registration) === id;
      replies.issue(registration, 'form', payload.requestId, isReplyCurrent, formTimeoutMs);
      if (!target.send('ghosts:form-request', payload)) {
        replies.consume(registration, 'form', payload.requestId);
        return null;
      }
      return {
        windowId: id,
        dismiss(requestId: string) {
          if (!registration.signal.aborted) {
            target.send('ghosts:form-dismissed', { requestId });
          }
        },
        onClosed(callback: () => void) {
          if (registration.signal.aborted) {
            queueMicrotask(callback);
            return () => {};
          }
          registration.signal.addEventListener('abort', callback, { once: true });
          return () => registration.signal.removeEventListener('abort', callback);
        },
      };
    },
  });

  const formSlot = new GhostFormSlot({
    beginOperation(id) {
      const bound = runtimeBinding;
      if (!bound || closed) throw new Error('Plugin form runtime is unavailable');
      return bound.beginOperation(id);
    },
    getGhost(id) {
      return isRuntimeAvailable() ? runtimeBinding?.getGhost(id) ?? null : null;
    },
    ...(ports.isRemoteCallActive ? { isRemoteCallActive: ports.isRemoteCallActive } : {}),
    hasFocusedWindow() {
      return isRuntimeAvailable() && ports.confirmations.selectPromptDocument() !== null;
    },
    showForm(params) {
      return formBridge.request(params);
    },
    now,
    log: ports.log,
  });

  const picker = new GhostModelPicker({
    getGhost(id) {
      return isRuntimeAvailable() ? runtimeBinding?.getGhost(id) ?? null : null;
    },
    installation(id) {
      return isRuntimeAvailable() ? runtimeBinding?.installation(id) ?? null : null;
    },
    target(_ghostId, mobilePageId) {
      if (mobilePageId || !isRuntimeAvailable()) return null;
      const doc = ports.confirmations.selectPromptDocument();
      if (!doc) return null;
      const { registration, id } = doc;
      let detachAbort = () => {};
      const isTargetCurrent = () =>
        isRuntimeAvailable()
        && !registration.signal.aborted
        && ports.confirmations.documentConnectionId(registration) === id;
      return {
        id,
        supportsRemoteRoutes: false,
        isCurrent: isTargetCurrent,
        send(request, cancel) {
          if (!isTargetCurrent()) return false;
          const onAbort = () => cancel();
          registration.signal.addEventListener('abort', onAbort, { once: true });
          detachAbort = () => registration.signal.removeEventListener('abort', onAbort);
          replies.issue(registration, 'picker', request.requestId, isTargetCurrent, pickerTimeoutMs);
          if (!doc.send('ghosts:model-picker:request', request)) {
            detachAbort();
            replies.consume(registration, 'picker', request.requestId);
            return false;
          }
          return true;
        },
        dismiss(requestId) {
          detachAbort();
          if (!registration.signal.aborted) {
            doc.send('ghosts:model-picker:dismissed', { requestId });
          }
        },
      };
    },
    async available(route) {
      const bound = runtimeBinding;
      if (!bound || !isRuntimeAvailable() || route.agentKind === 'acp') return false;
      const scopeBefore = bound.ownerScopeKey();
      if (!scopeBefore) return false;
      const ok = await isGhostCardModelRouteAvailable(route, bound.modelRouteSources());
      return ok && runtimeBinding === bound && isRuntimeAvailable() && bound.ownerScopeKey() === scopeBefore;
    },
    timeoutMs: pickerTimeoutMs,
    now,
  });

  function captureReply(caller: HostIpcHandlerContext) {
    const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck } = caller;
    if (
      closed
      || !callerDocument
      || caller.caller !== 'local'
      || !assertCallerAuthorized
      || !registerReplyCheck
      || getDeviceLinkInvokeContext()
    ) {
      throwIpcError('PERMISSION_DENIED', 'Original plugin window is required');
    }
    const owner = { ...caller.owner };
    const { admission } = ports;
    const writable = captureHostTaskWriteAdmission(admission, { owner, signal });
    const lease = ports.lease() ?? expired();
    const db = getCurrentDbClientSnapshot() ?? expired();
    const scope = activeOwnerScopeKey();
    const bound = runtimeBinding;
    if (!bound || !bound.isAvailable()) expired();
    const activeBinding = bound;
    const readOwner = ports.readOwnerStamp ?? admission.readOwnerStamp;

    function deliver() {
      signal.throwIfAborted();
      assertHostTaskOwner(admission, owner);
      if (
        closed
        || caller.caller !== 'local'
        || caller.callerDocument !== callerDocument
        || caller.signal !== signal
        || caller.assertCallerAuthorized !== assertCallerAuthorized
        || caller.registerReplyCheck !== registerReplyCheck
        || !matchesHostIpcOwnerStamp(owner, caller.owner)
        || getDeviceLinkInvokeContext()
        || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp())
        || scope !== activeOwnerScopeKey()
        || !owner.dataOwnerId
        || db.userId !== owner.dataOwnerId
        || db !== getCurrentDbClientSnapshot()
        || ports.lease() !== lease
        || runtimeBinding !== activeBinding
        || !activeBinding.isAvailable()
        || realpathSync.native(getUserDataDir()) !== lease.profile
      ) {
        expired();
      }
      assertCallerAuthorized!();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }

    deliver();
    const document = ports.confirmations.captureDocument(caller, readOwner, { assertCurrent: deliver }) ?? expired();
    const { registration } = document;
    const connectionId = ports.confirmations.documentConnectionId(registration);
    if (connectionId === null) expired();

    function original() {
      deliver();
      document.assertCurrent();
      if (
        registration !== document.registration
        || registration.document !== callerDocument
        || registration.signal.aborted
        || document.signal.aborted
        || !matchesHostIpcOwnerStamp(owner, registration.owner)
        || ports.confirmations.documentConnectionId(registration) !== connectionId
      ) {
        expired();
      }
    }

    function write() {
      original();
      writable();
      lease.assertCurrent();
    }

    original();
    writable();
    lease.assertCurrent();
    registerReplyCheck(() => {
      try { original(); return true; } catch { return false; }
    });

    const target: WindowReplyTarget = {
      document: registration,
      replies,
      form: (requestId, answer) => formBridge.resolve(connectionId, requestId, answer),
      picker: (requestId, route, options) => picker.resolve(connectionId, requestId, route, options),
      forge: (requestId, confirmed) => {
        const entry = forgePending.get(requestId);
        if (!entry || entry.registration !== registration || entry.connectionId !== connectionId) return false;
        if (!entry.isReplyCurrent()) {
          entry.settle(false, true);
          return false;
        }
        entry.settle(confirmed === true, false);
        return true;
      },
    };

    return { registration, target, write, original };
  }

  const liveScreens = createPluginLiveScreens(isCurrent => captureOriginalPrompt({ isCurrent }, true));
  return {
    liveScreens,
    resolveLiveScreen(caller, raw) {
      const { registration, write } = captureReply(caller);
      write();
      return liveScreens.resolve(registration, raw);
    },
    canRequestTaskCapability(id) {
      return Boolean(ports.confirmations.installDocument && isRuntimeAvailable() && runtimeBinding?.getGhost(id)
        && ports.confirmations.selectMainPromptDocument?.());
    },
    async requestTaskCapability(id, facts, isCurrent) {
      const install = ports.confirmations.installDocument;
      const ghost = isRuntimeAvailable() ? runtimeBinding?.getGhost(id) ?? null : null;
      const original = ghost && install ? captureOriginalPrompt({ isCurrent }, true) : null;
      if (!install || !original) return 'withdrawn';
      const abort = new AbortController();
      const pending = confirmPending.get(id) ?? new Set<AbortController>();
      confirmPending.set(id, pending);
      pending.add(abort);
      const signal = AbortSignal.any([original.registration.signal, abort.signal]);
      const decision = { declined: false };
      try {
        const confirmed = await install({
          registration: original.registration,
          signal,
          assertCurrent() {
            if (signal.aborted || !original.isReplyCurrent()) expired();
          },
        }, { purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts }, (_registration, allowed) => {
          decision.declined = !allowed;
        });
        if (decision.declined) return 'declined';
        return confirmed && original.isReplyCurrent() ? 'granted' : 'withdrawn';
      } finally {
        pending.delete(abort);
        if (!pending.size && confirmPending.get(id) === pending) confirmPending.delete(id);
        original.release();
      }
    },
    bindRuntime(binding) {
      if (closed) {
        return () => {};
      }
      runtimeBinding = binding;
      return () => {
        if (runtimeBinding === binding) {
          runtimeBinding = null;
          liveScreens.invalidate();
          formBridge.cancelAll();
          picker.cancel();
          cancelAllForgePending(true);
          cancelConfirms();
        }
      };
    },
    handleFormRequest(id, payload) {
      if (!isRuntimeAvailable()) {
        return Promise.resolve({ ok: false, errorCode: 'UNAVAILABLE', message: 'Plugin form runtime is unavailable' });
      }
      return formSlot.handleRequest(id, payload);
    },
    handleModelPickerRequest(id, payload, isCurrent, signal) {
      if (!isRuntimeAvailable()) {
        return Promise.resolve({ ok: false, errorCode: 'UNAVAILABLE', message: 'Plugin model picker runtime is unavailable' });
      }
      return picker.request(id, payload, () => isRuntimeAvailable() && (isCurrent?.() ?? true), signal);
    },
    handleConfirmRequest(id, payload, isCurrent) {
      if (!isRuntimeAvailable()) {
        return Promise.resolve({ ok: false, errorCode: 'UNAVAILABLE', message: 'Plugin confirm runtime is unavailable' });
      }
      confirmGuard = isCurrent ?? null;
      try {
        return confirmSlot.handleRequest(id, payload);
      } finally {
        confirmGuard = null;
      }
    },
    async confirmCompanionAllow(id, prompt, isCurrent) {
      const ghost = isRuntimeAvailable() ? runtimeBinding?.getGhost(id) ?? null : null;
      const original = ghost ? captureOriginalPrompt({ isCurrent }, true) : null;
      if (!ghost || !original) throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' });
      const abort = new AbortController();
      const pending = confirmPending.get(id) ?? new Set<AbortController>();
      confirmPending.set(id, pending);
      pending.add(abort);
      const timeoutId = setTimeout(() => abort.abort(), confirmTimeoutMs);
      timeoutId.unref?.();
      const signal = AbortSignal.any([original.registration.signal, abort.signal]);
      try {
        return await ports.confirmations.confirmDocument({
          registration: original.registration,
          signal,
          assertCurrent() {
            if (signal.aborted || !original.isReplyCurrent()) expired();
          },
        }, {
          ghostId: id,
          ghostName: ghost.manifest.name,
          ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
          title: prompt.title,
          body: prompt.body,
          confirmText: prompt.confirmText,
          cancelText: prompt.cancelText,
          danger: false,
        }) && original.isReplyCurrent();
      } finally {
        clearTimeout(timeoutId);
        pending.delete(abort);
        if (!pending.size && confirmPending.get(id) === pending) confirmPending.delete(id);
        original.release();
      }
    },
    async resolveForm(caller, raw) {
      const { registration, target, write, original } = captureReply(caller);
      const result = await resolvePluginWindowReply('ghosts:form:resolve', raw, target, write) as { handled: boolean };
      original();
      const handled = result.handled === true;
      const requestId = typeof (raw as { requestId?: unknown } | null)?.requestId === 'string'
        ? (raw as { requestId: string }).requestId
        : null;
      if (handled && requestId && !registration.signal.aborted) {
        ports.confirmations.sendPromptToDocument(registration, 'ghosts:form-dismissed', { requestId });
      }
      return { handled };
    },
    async resolveModelPicker(caller, raw) {
      const { target, write, original } = captureReply(caller);
      const result = await resolvePluginWindowReply('ghosts:model-picker:resolve', raw, target, write) as {
        handled: boolean;
        accepted: boolean;
      };
      original();
      return { handled: result.handled === true, accepted: result.accepted === true };
    },
    requestForgeOidcInstallConfirm(facts, guard) {
      const original = captureOriginalPrompt(guard);
      if (!original) return Promise.reject(new Error('没有可挂靠的宿主窗口'));
      const { target, registration, connectionId, isReplyCurrent } = original;
      const requestId = randomUUID();
      const payload: ForgeOidcInstallConfirmPush = {
        requestId,
        ghostId: facts.ghostId,
        ghostName: facts.ghostName,
        hosts: [...facts.hosts],
        ...(facts.purpose ? { purpose: facts.purpose } : {}),
      };
      return new Promise<boolean>((resolve, reject) => {
        let settled = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const onDocAbort = () => settle(false, false);
        const onCallerAbort = () => settle(false, true);
        const detach = () => {
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          registration.signal.removeEventListener('abort', onDocAbort);
          guard?.signal?.removeEventListener('abort', onCallerAbort);
        };
        const settle = (confirmed: boolean, dismiss: boolean) => {
          if (settled) return;
          settled = true;
          const finalConfirmed = confirmed === true && isReplyCurrent();
          detach();
          original.release();
          forgePending.delete(requestId);
          replies.consume(registration, 'forge', requestId);
          if (dismiss && !registration.signal.aborted) {
            ports.confirmations.sendPromptToDocument(registration, 'forge-oidc-install:confirm-dismissed', { requestId });
          }
          resolve(finalConfirmed);
        };
        replies.issue(registration, 'forge', requestId, isReplyCurrent, forgeConfirmTimeoutMs);
        forgePending.set(requestId, {
          requestId,
          ghostId: facts.ghostId,
          registration,
          connectionId,
          isReplyCurrent,
          settle,
        });
        if (!target.send('forge-oidc-install:confirm-request', payload)) {
          forgePending.delete(requestId);
          replies.consume(registration, 'forge', requestId);
          original.release();
          reject(new Error('没有可挂靠的宿主窗口'));
          return;
        }
        registration.signal.addEventListener('abort', onDocAbort, { once: true });
        guard?.signal?.addEventListener('abort', onCallerAbort, { once: true });
        timeoutId = setTimeout(() => {
          ports.log?.warn('forge OIDC install confirm timed out', { ghostId: facts.ghostId, requestId });
          settle(false, true);
        }, forgeConfirmTimeoutMs);
        timeoutId.unref?.();
      });
    },
    async resolveForgeOidcInstallConfirm(caller, raw) {
      const { registration, target, write, original } = captureReply(caller);
      const result = await resolvePluginWindowReply('forge-oidc-install:resolve-confirm', raw, target, write) as {
        handled: boolean;
      };
      original();
      const handled = result.handled === true;
      const requestId = typeof (raw as { requestId?: unknown } | null)?.requestId === 'string'
        ? (raw as { requestId: string }).requestId
        : null;
      if (!handled && requestId) {
        const stale = forgePending.get(requestId);
        if (stale && stale.registration === registration && !stale.isReplyCurrent()) {
          stale.settle(false, true);
        }
      }
      if (handled && requestId && !registration.signal.aborted) {
        ports.confirmations.sendPromptToDocument(registration, 'forge-oidc-install:confirm-dismissed', { requestId });
      }
      return { handled };
    },
    async confirmInMainWindow(ghost, dialog, isCurrent) {
      if (!isRuntimeAvailable()) return null;
      const original = captureOriginalPrompt({ isCurrent }, true);
      if (!original) return null;
      return confirmOnOriginal(original, {
        ghostId: installedGhostStoragePart(ghost),
        ghostName: ghost.manifest.name,
        ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        body: dialog.message,
        confirmText: dialog.confirmText,
        cancelText: dialog.cancelText,
        danger: false,
      });
    },
    invalidatePlugin(id) {
      liveScreens.invalidate(id);
      formBridge.invalidate(id);
      picker.cancel(id);
      cancelForgePendingForPlugin(id);
      cancelConfirms(id);
    },
    invalidateAll() {
      liveScreens.invalidate();
      formBridge.cancelAll();
      picker.cancel();
      cancelAllForgePending(true);
      cancelConfirms();
    },
    close() {
      closed = true;
      liveScreens.invalidate();
      runtimeBinding = null;
      formBridge.cancelAll();
      picker.cancel();
      cancelAllForgePending(true);
      cancelConfirms();
    },
  };
}

export interface Wave4PluginConfirmationsCorePorts {
  admission: HostTaskWriteAdmissionDeps;
  lease(): AdmissionLease | null;
  plugins(): HostPluginRuntime | null;
  confirmations(): HostConfirmationsHandle | null;
  windowPrompts(): HostPluginWindowPrompts | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  publishPush(channel: string, payload: unknown, owner: HostIpcOwnerStamp): void;
}

export function createWave4PluginConfirmationsCore(ports: Wave4PluginConfirmationsCorePorts) {
  function requireApproval() {
    const confirmations = ports.confirmations();
    if (!confirmations) expired('Original plugin confirmation transport is unavailable');
    return createPluginApprovalRuntime({
      admission: ports.admission,
      lease: () => ports.lease(),
      plugins: () => ports.plugins(),
      captureDocument: (caller, reply) => confirmations.captureDocument(caller, ports.readOwnerStamp, reply),
      installDocument: (scope, prompt, onDecision) => confirmations.installDocument(scope, prompt, onDecision),
      broadcast(owner, _id, projectionOnly) {
        if (projectionOnly) {
          ports.publishPush(GHOST_UI_PROMPTS_CHANGED_CHANNEL, {}, owner);
          return;
        }
        const runtime = ports.plugins();
        if (runtime?.current()) {
          ports.publishPush('ghosts:changed', { ghosts: projectGhostRoster(runtime.manager.listReadOnly()) }, owner);
        }
        ports.publishPush(GHOST_UI_PROMPTS_CHANGED_CHANNEL, {}, owner);
      },
    });
  }

  return {
    resolveLiveScreen(caller: HostIpcHandlerContext, raw: unknown) {
      return ports.windowPrompts()?.resolveLiveScreen?.(caller, raw) ?? false;
    },
    async requestTaskApproval(caller: HostIpcHandlerContext, id: unknown, capability?: unknown): Promise<{ granted: boolean }> {
      if (
        capability !== undefined
        && capability !== 'observe'
        && capability !== 'companions'
        && capability !== 'checks'
      ) {
        throwIpcError('INVALID_PARAMS', 'capability must be observe, companions or checks when provided');
      }
      const result = await requireApproval().requestTaskApproval(caller, id, capability ?? 'tasks');
      return { granted: result.granted };
    },
    async requestUiApproval(
      caller: HostIpcHandlerContext,
      id: unknown,
    ): Promise<{ granted: boolean; state: 'unavailable' | 'declined' | 'enabled' | 'pending' }> {
      const result = await requireApproval().requestUiApproval(caller, id);
      return { granted: result.granted, state: result.state ?? (result.granted ? 'enabled' : 'pending') };
    },
    resolveForm(caller: HostIpcHandlerContext, raw: unknown) {
      const prompts = ports.windowPrompts();
      if (!prompts) expired('Plugin form runtime is unavailable');
      return prompts.resolveForm(caller, raw);
    },
    resolveModelPicker(caller: HostIpcHandlerContext, raw: unknown) {
      const prompts = ports.windowPrompts();
      if (!prompts) expired('Plugin model picker runtime is unavailable');
      return prompts.resolveModelPicker(caller, raw);
    },
    resolveForgeOidcInstallConfirm(caller: HostIpcHandlerContext, raw: unknown) {
      const prompts = ports.windowPrompts();
      if (!prompts) expired('Forge OIDC install confirmation runtime is unavailable');
      return prompts.resolveForgeOidcInstallConfirm(caller, raw);
    },
  };
}

export function bindPluginRuntimeWindowPrompts(
  prompts: HostPluginWindowPrompts,
  runtime: {
    beginOperation(id: string): PluginOperation;
    getGhost(id: string): InstalledGhost | null;
    modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
    ownerScopeKey(): string | null;
    isAvailable(): boolean;
  },
): () => void {
  return prompts.bindRuntime({
    beginOperation: runtime.beginOperation,
    getGhost: runtime.getGhost,
    installation(id) {
      const ghost = runtime.getGhost(id);
      const scope = runtime.ownerScopeKey();
      return ghost && scope ? installedGhostMutationTargetToken(ghost, scope) : null;
    },
    modelRouteSources: runtime.modelRouteSources,
    ownerScopeKey: runtime.ownerScopeKey,
    isAvailable: runtime.isAvailable,
  });
}
