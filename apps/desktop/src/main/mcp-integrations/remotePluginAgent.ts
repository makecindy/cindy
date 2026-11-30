import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import { isGhostInstallApprovalToken } from '../../shared/ghost.js';
import type { PluginMarketDetail, PluginMarketPage } from '../../shared/pluginMarket.js';
import type { PluginManagementReceipt } from '../../shared/pluginManagement.js';
import { extractIpcError } from '../../shared/ipcError.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { AgentPluginOperation } from '../cindy-brain/agentPluginManagement.js';
import { catalogItem } from '../plugin-market/agentTools.js';

export type PluginAgentTarget = { ghostId: string; namespace: string | null };

class RemotePluginError extends Error {
  constructor(readonly code: string) { super(code); }
}

interface RemotePluginOptions {
  device: string;
  assertCurrent(): void;
  invoke(device: string, channel: string, args: unknown[], options: { preSend(): void }): Promise<InvokeResultPayload>;
  signal?: AbortSignal;
}

export function createRemotePluginAgent(options: RemotePluginOptions) {
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000);
  const assertCurrent = () => {
    signal.throwIfAborted();
    options.assertCurrent();
  };
  async function call<T>(action: string, input: Record<string, unknown>, instanceId?: string, cleanup = false): Promise<T> {
    const preSend = cleanup ? options.assertCurrent : assertCurrent;
    preSend();
    const result = await options.invoke(options.device, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
      client: { protocolVersion: 1, primitives: ['status', 'markdown', 'action', 'form', 'list'] },
      collectionId: 'plugins', actionId: `management:${action}`, input,
      ...(instanceId ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: instanceId } } : {}),
    }], { preSend });
    preSend();
    if (!result.ok) throw new RemotePluginError(extractIpcError(new Error(result.error.message))?.code ?? result.error.code);
    if (typeof result.result !== 'object' || result.result === null || !('result' in result.result)) {
      throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
    }
    return result.result.result as T;
  }
  const invokePlugin = (target: PluginAgentTarget, request: AgentPluginOperation) =>
    call<Record<string, unknown>>('agent-plugin', { ...target, request });
  const assertSupported = async () => {
    const capabilities = await call<{ agentPluginManagement?: boolean }>('snapshot', { read: 'capabilities' });
    if (capabilities?.agentPluginManagement !== true) throw new RemotePluginError('REMOTE_UNSUPPORTED');
  };

  function errorCode(error: unknown) {
    return error instanceof RemotePluginError ? error.code
      : (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code : 'REMOTE_UNAVAILABLE');
  }

  return {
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
    async plugin(target: PluginAgentTarget, request: AgentPluginOperation) {
      let writing = false;
      try {
        await assertSupported();
        writing = request.kind === 'automation-host' ? request.operation.action === 'select'
          : request.kind === 'settings' && request.operation.action === 'update';
        return await invokePlugin(target, request);
      }
      catch (error) {
        const code = errorCode(error);
        return {
          ok: false,
          errorCode: writing && ['REMOTE_UNAVAILABLE', 'TIMEOUT', 'NOT_CONNECTED', 'LINK_NOT_OPEN'].includes(code)
            ? 'REMOTE_RESULT_UNKNOWN' : code,
          reason: code,
        };
      }
    },
    async update(target: PluginAgentTarget & { pluginId: string; releaseId: string }, consent: GhostInstallConsentPrompt) {
      const operationId = randomUUID();
      let started = false;
      let committed = false;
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
        while (receipt.operationId === operationId) {
          if (receipt.phase === 'succeeded') {
            started = false;
            committed = true;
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
            const confirmed = await consent({ ...request, initiator: 'agent' });
            receipt = await receive('answer', { requestId, confirmed });
          } else if (receipt.phase === 'running') {
            await setTimeout(1_000, undefined, { signal });
            receipt = await receive('operation');
          } else break;
        }
        throw new RemotePluginError('INVALID_REMOTE_RESPONSE');
      } catch (error) {
        const code = errorCode(error);
        if (started) {
          // Cancel the exact operation if it is still open. A committed update remains committed.
          void call('cancel', { operationId }, undefined, true).catch(() => {});
          return { ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', reason: code, operation_id: operationId };
        }
        if (committed) return { ok: false, status: 'update-committed', errorCode: 'REMOTE_RESULT_UNKNOWN', reason: code, operation_id: operationId };
        return { ok: false, errorCode: code };
      }
    },
  };
}
