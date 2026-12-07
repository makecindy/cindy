import { isValidPluginResourceId } from '@cindy/plugin-protocol';
import { invokePluginManagement, parsePluginManagementReceipt } from '@/features/plugin/remotePluginManagementClient';
import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent';
import type { TaskPluginRecommendation, TaskPluginRecommendationBatch } from '../../../shared/pluginMarket';
import type { PluginUiConsentSnapshot } from '../../../shared/pluginUiConsent';

export async function readRemoteTaskPluginRecommendation(deviceId: string, taskId: string): Promise<TaskPluginRecommendationBatch | null> {
  const value = await invokePluginManagement(deviceId, 'task-recommendations', { taskId }) as Partial<TaskPluginRecommendationBatch> | null;
  if (value?.taskId !== taskId || typeof value.messageClientId !== 'string' || !Array.isArray(value.items) || value.items.length > 3 ||
      value.items.some(item => !item || !isValidPluginResourceId(item.pluginId) ||
        typeof item.releaseId !== 'string' || !item.releaseId || item.releaseId.length > 128 ||
        typeof item.name !== 'string' || !item.name.trim() || item.name.length > 64)) return null;
  return {
    taskId, messageClientId: value.messageClientId,
    items: value.items.map(({ pluginId, releaseId, name }) => ({ pluginId, releaseId, name })),
  };
}

/** Use the existing task computer's install operation. Once started, only read that receipt. */
export async function installRemoteTaskPluginRecommendation(
  deviceId: string,
  item: TaskPluginRecommendation,
  confirm: (consent: GhostInstallConsentRequest, signal: AbortSignal) => Promise<boolean>,
  signal: AbortSignal,
): Promise<void> {
  const operationId = crypto.randomUUID();
  const invoke = (action: string, input: Record<string, unknown> = {}) =>
    invokePluginManagement(deviceId, action, { operationId, ...input });
  const deadline = AbortSignal.timeout(15 * 60_000);
  const current = AbortSignal.any([signal, deadline]);
  let needsCancel = false;
  try {
    current.throwIfAborted();
    // A target that cannot advertise page consent can still use ordinary install.
    const [pageConsent, capabilities] = await Promise.all([
      invokePluginManagement(deviceId, 'ui-consent').catch(() => null) as Promise<PluginUiConsentSnapshot | null>,
      invokePluginManagement(deviceId, 'snapshot', { read: 'capabilities' }).catch(() => null) as Promise<{ installSource?: unknown } | null>,
    ]);
    current.throwIfAborted();
    needsCancel = true;
    const begin = await invoke('begin', {
      kind: 'install', pluginId: item.pluginId, expectedReleaseId: item.releaseId,
      ...(capabilities?.installSource === true ? { installSource: 'task_scene_recommendation' } : {}),
      ...(pageConsent?.version === 1 && pageConsent.uiCapabilityApproval === true ? { uiConsentVersion: 1 } : {}),
    });
    let next = parsePluginManagementReceipt(begin, operationId);
    while (!current.aborted) {
      if (next.phase === 'succeeded') return;
      if (next.phase === 'failed' || next.phase === 'cancelled') {
        needsCancel = false;
        const code = next.phase === 'cancelled' ? 'MUTATION_CANCELLED' : next.errorCode ?? 'INTERNAL';
        throw new Error(`[${code}] Plugin installation ended`);
      }
      if (next.phase === 'confirmation' && next.consent) {
        const request = next.consent;
        // A task recommendation only starts a first install.
        if (request.facts.kind !== 'install') throw new Error('[PRECONDITION_FAILED] Plugin was installed elsewhere');
        const confirmed = await confirm(request, current);
        current.throwIfAborted();
        next = parsePluginManagementReceipt(await invoke('answer', { requestId: request.requestId, confirmed }), operationId);
      } else {
        await new Promise<void>(resolve => setTimeout(resolve, 1000));
        current.throwIfAborted();
        next = parsePluginManagementReceipt(await invoke('operation'), operationId);
      }
    }
    throw new Error('[PRECONDITION_FAILED] Plugin installation receipt expired');
  } catch (error) {
    if (needsCancel) {
      // The begin may already have reached the task computer. Never start it a
      // second time or let a late response target the next displayed device.
      void invoke('cancel').catch(() => undefined);
    }
    if (signal.aborted) throw new Error('[MUTATION_CANCELLED] Task changed');
    throw error;
  }
}
