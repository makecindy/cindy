import { isPureHostRoutedHarnessDecl, type VisiblePluginDetail, type VisiblePluginSummary } from '@cindy/plugin-protocol';
import { validateNormalizedGhostManifest } from '../../shared/ghost.js';
import { deliveryNamespaceFields, sameDeliveryNamespaceState } from '../../shared/pluginIdentity.js';
import type { OfficialModelPluginPage } from '../../shared/pluginMarket.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { PluginMarketApi } from './api.js';

export function assertDetailMatchesSummary(
  summary: VisiblePluginSummary,
  detail: VisiblePluginDetail,
): void {
  if (
    detail.id !== summary.id ||
    detail.ghostId !== summary.ghostId ||
    detail.scope !== summary.scope ||
    detail.organizationId !== summary.organizationId ||
    !sameDeliveryNamespaceState(detail, summary) ||
    detail.defaultInstall !== summary.defaultInstall ||
    detail.currentRelease.id !== summary.currentRelease.id ||
    detail.currentRelease.version !== summary.currentRelease.version ||
    detail.currentRelease.sha256 !== summary.currentRelease.sha256 ||
    detail.currentRelease.sizeBytes !== summary.currentRelease.sizeBytes
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin release changed while loading details');
  }
}

interface PageReads {
  catalog: PluginMarketApi['catalog'];
  detail(id: string, signal: AbortSignal): Promise<VisiblePluginDetail>;
  signal?: AbortSignal;
}

export function createOfficialModelPager() {
  const capabilities = new Map<string, boolean>();
  const pending = new Map<string, { controller: AbortController; read: Promise<VisiblePluginDetail>; subscribers: number }>();
  function readDetail(key: string, id: string, deps: PageReads) {
    deps.signal?.throwIfAborted();
    let flight = pending.get(key);
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const read = deps.detail(id, controller.signal).finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
      flight = { controller, read, subscribers: 0 };
      pending.set(key, flight);
    }
    const shared = flight;
    shared.subscribers++;
    let removeListener: (() => void) | undefined;
    return new Promise<VisiblePluginDetail>((resolve, reject) => {
      const abort = () => reject(deps.signal?.reason);
      deps.signal?.addEventListener('abort', abort, { once: true });
      removeListener = () => deps.signal?.removeEventListener('abort', abort);
      shared.read.then(resolve, reject);
    }).finally(() => {
      removeListener?.();
      if (--shared.subscribers === 0) shared.controller.abort();
    });
  }

  return async function page(cursor: string | null, scope: string, deps: PageReads,
    active: () => boolean, assertCurrent: () => void): Promise<OfficialModelPluginPage> {
    assertCurrent();
    const page = await deps.catalog({ scope: 'public', limit: 100, cursor, counts: cursor === null, filter: 'official-model-engines' }).catch(error => {
      assertCurrent();
      if (error?.statusCode === 401 || error?.statusCode === 403)
        throwIpcError('PERMISSION_DENIED', 'Plugin catalog access denied');
      if (cursor && error?.statusCode === 400 && error?.code === 'INVALID_PARAMS')
        throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin catalog cursor changed');
      throw error;
    });
    assertCurrent();
    const candidates = (page.legacyQueryPlugins ?? page.plugins).filter(plugin => plugin.scope === 'public' && plugin.publisherKind === 'official');
    const items: OfficialModelPluginPage['items'] = [];
    let incomplete = false;
    for (const plugin of candidates) {
      if (!active()) break;
      const release = plugin.currentRelease;
      const key = JSON.stringify([scope, plugin.id, plugin.ghostId, plugin.scope, plugin.organizationId,
        deliveryNamespaceFields(plugin), plugin.defaultInstall, release.id, release.version, release.sha256, release.sizeBytes]);
      let capability = capabilities.get(key);
      if (capability === undefined) {
        const detail = await readDetail(key, plugin.id, deps).catch(() => null);
        assertCurrent();
        if (!detail) {
          incomplete = true;
          continue;
        }
        if (detail.publisherKind !== 'official') continue;
        try { assertDetailMatchesSummary(plugin, detail); } catch { continue; }
        const manifest = validateNormalizedGhostManifest(detail.currentRelease.manifest);
        if (!manifest.ok) continue;
        capability = manifest.manifest.harnesses?.some(
            engine => engine.protocol === 'acp' && !isPureHostRoutedHarnessDecl(engine),
        ) === true;
        if (active()) {
          if (capabilities.size >= 4096) capabilities.delete(capabilities.keys().next().value!);
          capabilities.set(key, capability);
        }
      }
      if (capability)
        items.push({ pluginId: plugin.id, ghostId: plugin.ghostId, ...deliveryNamespaceFields(plugin), name: plugin.name, description: plugin.description });
    }
    return { items, incomplete, nextCursor: page.legacyQueryPlugins ? null : page.nextCursor, officialIds: candidates.map(plugin => plugin.id),
      totalOfficial: page.filterApplied === 'official-model-engines' ? null : page.counts?.official ?? null };
  };
}
