import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { GhostFormSlot } from '../../../../desktop/src/main/cindy-brain/formSlot.js';
import { GhostFormDialogBridge } from '../../../../desktop/src/main/cindy-brain/ghostFormDialogBridge.js';
import { GhostModelPicker, isGhostCardModelRouteAvailable } from '../../../../desktop/src/main/cindy-brain/ghostModelPicker.js';
import type { PluginOperation } from '../../../../desktop/src/main/cindy-brain/pluginRetirement.js';
import { createPluginWindowReplies, resolvePluginWindowReply, type WindowReplyTarget } from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import type { RuntimePluginHostPorts } from '../../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { PLUGIN_PUBLISHER_CONFIRM_CHANNEL, PLUGIN_PUBLISHER_PROGRESS_CHANNEL } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { GHOST_CONFIRM_TIMEOUT_MS, type InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { GHOST_FORM_TIMEOUT_MS, type GhostPipeFormResult } from '../../../../desktop/src/shared/ghostForm.js';
import { installedGhostMutationTargetToken } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { PluginModelPickerResult } from '../../../../desktop/src/shared/pluginModelPicker.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { projectGhostRoster } from '../../plugins/roster-changed.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createPluginApprovalRuntime } from './plugin43/approval.js';

const GHOST_UI_PROMPTS_CHANGED_CHANNEL = 'ghosts:ui-prompts-changed';

type HostPluginRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type HostConfirmationsHandle = Pick<
  ReturnType<typeof createHostConfirmations>,
  'captureDocument' | 'installDocument' | 'sendPromptToDocument' | 'documentConnectionId' | 'selectPromptDocument'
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
    'captureDocument' | 'sendPromptToDocument' | 'documentConnectionId' | 'selectPromptDocument'
  >;
  admission: HostTaskWriteAdmissionDeps;
  lease(): AdmissionLease | null;
  readOwnerStamp?: () => HostIpcOwnerStamp | null;
  formTimeoutMs?: number;
  pickerTimeoutMs?: number;
  now?: () => number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginWindowPrompts {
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
  const replies = createPluginWindowReplies(now);
  let runtimeBinding: PluginWindowPromptsRuntimeBinding | null = null;
  let closed = false;

  const isRuntimeAvailable = () => !closed && Boolean(runtimeBinding?.isAvailable());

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
      forge: () => false,
    };

    return { registration, target, write, original };
  }

  return {
    bindRuntime(binding) {
      if (closed) {
        return () => {};
      }
      runtimeBinding = binding;
      return () => {
        if (runtimeBinding === binding) {
          runtimeBinding = null;
          formBridge.cancelAll();
          picker.cancel();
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
    invalidatePlugin(id) {
      formBridge.invalidate(id);
      picker.cancel(id);
    },
    invalidateAll() {
      formBridge.cancelAll();
      picker.cancel();
    },
    close() {
      closed = true;
      runtimeBinding = null;
      formBridge.cancelAll();
      picker.cancel();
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
