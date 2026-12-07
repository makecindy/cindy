import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { DeviceLinkError, REMOTE_RESOURCE_INVOKE_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import type { PluginUninstallTarget } from 'cindy-tools';
import { isGhostInstallApprovalToken } from '../../shared/ghost.js';
import { validRunningEngineTurnCount } from '../../shared/ghostInstallConsent.js';
import type { PluginMarketDetail, PluginMarketPage } from '../../shared/pluginMarket.js';
import { AGENT_PLUGIN_OPERATION_TIMEOUT_MS, type PluginManagementReceipt, type PluginUninstallConfirmation } from '../../shared/pluginManagement.js';
import { extractIpcError } from '../../shared/ipcError.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { AgentPluginOperation } from '../cindy-brain/agentPluginManagement.js';
import { type AgentPluginUninstallRequest, pluginUninstallConfirmationSchema } from '../cindy-brain/agentPluginUninstall.js';
import { catalogItem } from '../plugin-market/agentCatalogItem.js';

export type PluginAgentTarget = { ghostId: string; namespace: string | null };
type ConfirmAgentWrite = (signal: AbortSignal, uninstallTarget?: PluginUninstallConfirmation) => Promise<boolean>;

class RemotePluginError extends Error {
  constructor(readonly code: string) { super(code); }
}

interface InvokeGuards {
  preSend(): void;
  beforeDispatch?(): void;
}

interface RemotePluginOptions {
  device: string;
  assertCurrent(): void;
  assertCleanupCurrent?(): void;
  invoke(device: string, channel: string, args: unknown[], options: InvokeGuards): Promise<InvokeResultPayload>;
  signal?: AbortSignal;
}

export function createRemotePluginAgent(options: RemotePluginOptions) {
  const deadline = AbortSignal.timeout(AGENT_PLUGIN_OPERATION_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const assertCurrent = () => {
    signal.throwIfAborted();
    options.assertCurrent();
  };
  async function call<T>(action: string, input: Record<string, unknown>, instanceId?: string, guards?: Partial<InvokeGuards>): Promise<T> {
    const preSend = guards?.preSend ?? assertCurrent;
    preSend();
    const result = await options.invoke(options.device, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
      client: { protocolVersion: 1, primitives: ['status', 'markdown', 'action', 'form', 'list'] },
      collectionId: 'plugins', actionId: `management:${action}`, input,
      ...(instanceId ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: instanceId } } : {}),
    }], { ...guards, preSend });
    preSend();
    if (!result.ok) throw new RemotePluginError(extractIpcError(new Error(result.error.message))?.code ?? result.error.code);
    if (typeof result.result !== 'object' || result.result === null || !('result' in result.result)) {
      throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
    }
    return result.result.result as T;
  }
  const invokePlugin = (target: PluginAgentTarget, request: AgentPluginOperation) =>
    call<Record<string, unknown>>('agent-plugin', { ...target, request });
  const readCapabilities = () => call<{
    agentPluginManagement?: boolean;
    agentPluginWriteReceipts?: boolean;
    agentPluginUninstall?: boolean;
  }>('snapshot', { read: 'capabilities' });
  const assertSupported = async () => {
    const capabilities = await readCapabilities();
    if (capabilities?.agentPluginManagement !== true) throw new RemotePluginError('REMOTE_UNSUPPORTED');
    return capabilities;
  };

  async function receipt(operationId: string) {
    const result = await call<PluginManagementReceipt>('operation', { operationId });
    if (result.operationId !== operationId) throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
    return result;
  }

  function errorCode(error: unknown) {
    return error instanceof RemotePluginError ? error.code
      : (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code : 'REMOTE_UNAVAILABLE');
  }

  const agent = {
    async inspectOperation(operationId: string) {
      try {
        const result = await receipt(operationId);
        return { ...result.value, ok: result.phase === 'succeeded', phase: result.phase,
          errorCode: result.value?.errorCode ?? result.errorCode, operation_id: operationId };
      } catch (error) {
        const reason = errorCode(error);
        return { ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', reason, operation_id: operationId };
      }
    },
    async search(query: string) {
      try {
        const page = await call<PluginMarketPage | null>('snapshot', {
          read: 'catalog', query: { query: query.trim().slice(0, 100), limit: 20, counts: false },
        });
        if (!page || !Array.isArray(page.items)) throw new RemotePluginError('REMOTE_UNSUPPORTED');
        return {
          ok: true,
          items: page.items.map(item => catalogItem(item, {
            exists: item.installState === 'installed' || item.installState === 'update-available',
            errorCode: item.enabled === false ? 'GHOST_ASLEEP' : null,
          })),
          has_more: page.nextCursor !== null,
          complete: !page.unavailableReason && !page.organizationAccessError && page.unavailableCustomSourceNames.length === 0,
        };
      } catch (error) { return { ok: false, errorCode: errorCode(error) }; }
    },
    async plugin(
      target: PluginAgentTarget | null,
      request: AgentPluginOperation | AgentPluginUninstallRequest,
      confirm?: ConfirmAgentWrite,
    ): Promise<Record<string, unknown>> {
      let operationId: string | undefined;
      let accepted = false;
      let approvalMayHaveBeenSent = false;
      const selectingHost = request.kind === 'automation-host' && request.operation.action === 'select';
      try {
        let binding: { instanceId: string; approval: string } | undefined;
        if (request.kind === 'uninstall') {
          const capabilities = await readCapabilities();
          if (capabilities?.agentPluginUninstall !== true) throw new RemotePluginError('REMOTE_UNSUPPORTED');
        } else {
          if (!target) throw new RemotePluginError('INVALID_PARAMS');
          const capabilities = await assertSupported();
          const writing = selectingHost || (request.kind === 'settings' && request.operation.action === 'update');
          if (!writing) return await invokePlugin(target, request);
          if (capabilities.agentPluginWriteReceipts !== true) throw new RemotePluginError('REMOTE_UNSUPPORTED');
          const before = await invokePlugin(target, { kind: 'inspect' });
          if (!before.ok || typeof before.instanceId !== 'string' || !isGhostInstallApprovalToken(before.approval)) {
            throw new RemotePluginError('PRECONDITION_FAILED');
          }
          binding = { instanceId: before.instanceId, approval: before.approval };
        }
        operationId = randomUUID();
        let result = await call<PluginManagementReceipt>('begin', {
          kind: 'agent-write', operationId, agentRequest: request,
          ...(binding ? { expectedInstalledApproval: binding.approval } : {}),
        }, binding?.instanceId);
        accepted = true;
        while (result.operationId === operationId) {
          if (result.phase === 'confirmation' && result.writeConfirmationId) {
            let uninstallTarget: PluginUninstallConfirmation | undefined;
            if (request.kind === 'uninstall') {
              const parsed = pluginUninstallConfirmationSchema.safeParse(result.uninstallTarget);
              if (!parsed.success || parsed.data.ghost_id !== request.target.ghostId ||
                  (request.target.namespace !== undefined && parsed.data.namespace !== request.target.namespace) ||
                  (request.target.instanceId !== undefined && parsed.data.instance_id !== request.target.instanceId)) {
                throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
              }
              uninstallTarget = parsed.data;
            }
            const confirmed = await confirm?.(signal, uninstallTarget) ?? false;
            result = await call<PluginManagementReceipt>('answer', {
              operationId, requestId: result.writeConfirmationId, confirmed,
            }, undefined, {
              beforeDispatch: () => { approvalMayHaveBeenSent ||= confirmed; },
            });
          } else if (result.phase === 'running') {
            await setTimeout(1_000, undefined, { signal });
            result = await receipt(operationId);
          } else break;
        }
        if (result.operationId !== operationId || !['succeeded', 'failed', 'cancelled'].includes(result.phase)) {
          throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
        }
        return { ...result.value, ok: result.phase === 'succeeded',
          errorCode: result.value?.errorCode ?? result.errorCode, operation_id: operationId };
      }
      catch (error) {
        const code = errorCode(error);
        const notSent = !accepted && error instanceof DeviceLinkError && error.inFlight === false;
        const rejected = !accepted && error instanceof RemotePluginError
          && ['INVALID_PARAMS', 'NOT_FOUND', 'UNSUPPORTED_CAPABILITY'].includes(code);
        // Once a positive answer may have reached the target, retain its actual outcome.
        if (operationId && (selectingHost || request.kind === 'uninstall') && !approvalMayHaveBeenSent && !notSent && !rejected) {
          void call('cancel', { operationId }, undefined, {
            preSend: options.assertCleanupCurrent ?? options.assertCurrent,
          }).catch(() => {});
        }
        return { ok: false, errorCode: operationId && !notSent && !rejected ? 'REMOTE_RESULT_UNKNOWN' : code,
          reason: code, operation_id: operationId,
          ...(notSent ? { delivery: 'not-sent' } : rejected ? { delivery: 'rejected' } : {}) };
      }
    },
    uninstall: (target: Omit<PluginUninstallTarget, 'device'>, confirm: ConfirmAgentWrite) =>
      agent.plugin(null, { kind: 'uninstall', target }, confirm),
    async update(target: PluginAgentTarget & { pluginId: string; releaseId: string }, consent: GhostInstallConsentPrompt) {
      const operationId = randomUUID();
      let started = false;
      let committed = false;
      let accepted = false;
      try {
        await assertSupported();
        const identity = { ghostId: target.ghostId, namespace: target.namespace };
        const [before, detail] = await Promise.all([
          invokePlugin(identity, { kind: 'inspect' }),
          call<PluginMarketDetail>('market-detail', { pluginId: target.pluginId }),
        ]);
        if (!before.ok || typeof before.instanceId !== 'string' ||
            typeof before.installed_version !== 'string' || !isGhostInstallApprovalToken(before.approval) ||
            detail.ghostId !== target.ghostId || detail.namespace !== target.namespace ||
            detail.pluginId !== target.pluginId || detail.releaseId !== target.releaseId ||
            detail.installState !== 'update-available') {
          throw new RemotePluginError('PRECONDITION_FAILED');
        }
        const receive = (action: string, input: Record<string, unknown> = {}) =>
          call<PluginManagementReceipt>(action, { operationId, ...input });
        started = true;
        let receipt = await call<PluginManagementReceipt>('begin', {
          operationId, kind: 'install', pluginId: target.pluginId,
          expectedReleaseId: target.releaseId, expectedManifest: detail.manifest,
          expectedInstalledApproval: before.approval, uiConsentVersion: 1,
        }, before.instanceId);
        accepted = true;
        while (receipt.operationId === operationId) {
          if (receipt.phase === 'succeeded') {
            started = false;
            committed = true;
            if (receipt.value?.status === 'update-committed') {
              return { ...receipt.value, ok: true, operation_id: operationId };
            }
            // Older targets return only the phase and need a separate runtime read.
            const after = await invokePlugin(identity, { kind: 'inspect', observeRuntime: true });
            const observed = after.ok === true && after.installed_version === detail.version;
            return {
              ok: observed, ...(!observed ? { errorCode: 'REMOTE_RESULT_UNKNOWN' } : {}),
              status: 'update-committed', ghost_id: target.ghostId, namespace: target.namespace,
              previous_version: before.installed_version, installed_version: after.installed_version,
              loaded_version: after.loaded_version, operation_id: operationId,
            };
          }
          if (receipt.phase === 'cancelled' || receipt.phase === 'failed') {
            started = false;
            return { ok: false, errorCode: receipt.errorCode ?? (receipt.phase === 'cancelled' ? 'MUTATION_CANCELLED' : 'UPDATE_UNAVAILABLE'), operation_id: operationId };
          }
          if (receipt.phase === 'confirmation' && receipt.consent) {
            const { requestId, ...request } = receipt.consent;
            const warnedAboutInterruption = validRunningEngineTurnCount(request.runningEngineTurnCount) > 0;
            const confirmed = await consent({ ...request, initiator: 'agent' });
            receipt = await receive('answer', {
              requestId, confirmed,
              ...(confirmed && warnedAboutInterruption ? { interruptEngineTurns: true } : {}),
            });
          } else if (receipt.phase === 'running') {
            await setTimeout(1_000, undefined, { signal });
            receipt = await receive('operation');
          } else break;
        }
        throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
      } catch (error) {
        const code = errorCode(error);
        if (!accepted && error instanceof DeviceLinkError && error.inFlight === false) {
          return { ok: false, errorCode: code, delivery: 'not-sent' };
        }
        if (started) {
          // Cancel the exact operation if it is still open. A committed update remains committed.
          void call('cancel', { operationId }, undefined, { preSend: options.assertCurrent }).catch(() => {});
          return { ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', reason: code, operation_id: operationId };
        }
        if (committed) return { ok: false, status: 'update-committed', errorCode: 'REMOTE_RESULT_UNKNOWN', reason: code, operation_id: operationId };
        return { ok: false, errorCode: code };
      }
    },
  };
  return agent;
}
