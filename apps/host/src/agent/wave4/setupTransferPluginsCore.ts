import { isValidPluginNamespace, isValidPluginResourceId, type PluginResolveResponse, type PluginResolveTarget,
  type VisiblePluginDetail, type VisiblePluginSummary } from '@cindy/plugin-protocol';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { validateNormalizedGhostManifest, type GhostSetupAssessment, type InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { parseCustomMarketPluginId } from '../../../../desktop/src/shared/pluginMarket.js';
import type { SetupPluginCatalogPorts, SetupPluginMarketSelection, SetupPluginPorts } from './setupPluginsCore.js';

export interface SetupTransferCustomPlugin {
  pluginId: string;
  releaseId: string;
  version: string;
  manifest: unknown;
}

export interface SetupTransferPluginSources {
  owner(): { mode: 'cloud' | 'local'; orgSlug: string | null };
  resolve(targets: PluginResolveTarget[]): Promise<Pick<PluginResolveResponse, 'results' | 'currentOrganization'>>;
  detail(pluginId: string): Promise<VisiblePluginDetail>;
  custom(pluginIds: readonly string[]): Promise<readonly SetupTransferCustomPlugin[]>;
  roster(): readonly InstalledGhost[];
  sourceNames(): readonly string[];
  addSource(input: { source: string; ref?: string; sparsePaths: string[] }, check: () => void): Promise<unknown>;
  installMarket(pluginId: string, selection: SetupPluginMarketSelection, prompt: GhostInstallConsentPrompt,
    check: () => void): Promise<{ deferred?: boolean; ghost: InstalledGhost }>;
  setEnabled(instanceKey: string, enabled: boolean, approval: string, check: () => void): Promise<unknown>;
  assess(instanceKey: string): GhostSetupAssessment;
  warn?(message: string, data: object): void;
}

export type HostSetupPluginPorts = SetupPluginPorts & SetupPluginCatalogPorts & { setupMissing(instanceKey: string): string[] | null };

function codeOf(error: unknown): string | null {
  return typeof error === 'object' && error && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

export function setupMissingLabels(assessment: GhostSetupAssessment): string[] | null {
  if (assessment.state === 'ready') return null;
  const labels = assessment.groups.flatMap(group => group.items.some(item => item.state === 'satisfied')
    ? []
    : group.items.filter(item => item.state !== 'satisfied').map(item => item.label));
  return [...new Set(labels)];
}

export function hostSetupPluginPorts(sources: SetupTransferPluginSources, assertCurrent: () => void): HostSetupPluginPorts {
  function listed(response: Pick<PluginResolveResponse, 'results'>, mode: 'cloud' | 'local'): VisiblePluginSummary[] {
    return response.results.flatMap(row => row.status === 'available' && (mode === 'cloud' || row.plugin.scope === 'public')
      ? [row.plugin] : []);
  }
  async function resolveAll(targets: Omit<PluginResolveTarget, 'key'>[]) {
    const out: Pick<PluginResolveResponse, 'results' | 'currentOrganization'>[] = [];
    for (let offset = 0; offset < targets.length; offset += 100) {
      assertCurrent();
      out.push(await sources.resolve(targets.slice(offset, offset + 100)
        .map((target, index) => ({ key: String(offset + index), ...target }) as PluginResolveTarget)));
      assertCurrent();
    }
    return out;
  }
  async function release(pluginId: string) {
    assertCurrent();
    if (parseCustomMarketPluginId(pluginId)) {
      const found = (await sources.custom([pluginId])).find(plugin => plugin.pluginId === pluginId);
      assertCurrent();
      if (!found) throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
      const compatible = validateNormalizedGhostManifest(found.manifest);
      if (!compatible.ok) throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
      return { releaseId: found.releaseId, version: found.version, manifest: compatible.manifest };
    }
    const detail = await sources.detail(pluginId);
    assertCurrent();
    if (detail.id !== pluginId || (sources.owner().mode === 'local' && detail.scope !== 'public'))
      throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
    const compatible = validateNormalizedGhostManifest(detail.currentRelease.manifest);
    if (!compatible.ok) throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
    return { releaseId: detail.currentRelease.id, version: detail.currentRelease.version, manifest: compatible.manifest };
  }
  async function customVisible(pluginIds: readonly string[]): Promise<string[]> {
    if (!pluginIds.length) return [];
    try {
      assertCurrent();
      const found = await sources.custom(pluginIds);
      assertCurrent();
      const available = new Set(found.map(plugin => plugin.pluginId));
      return pluginIds.filter(pluginId => available.has(pluginId));
    } catch (error) {
      assertCurrent();
      sources.warn?.('setup plugin lookup unavailable', { code: codeOf(error) });
      return [];
    }
  }
  return {
    async visible(pluginIds) {
      const wanted = new Set(pluginIds.filter(isValidPluginResourceId));
      const custom = [...new Set(pluginIds.filter(pluginId => parseCustomMarketPluginId(pluginId) !== null))];
      if (!wanted.size && !custom.length) return [];
      const visible: string[] = [];
      if (wanted.size) {
        const { mode, orgSlug } = sources.owner();
        try {
          const byId = await resolveAll([...wanted].map(pluginId => ({ pluginId })));
          const ghostIds = [...new Set(byId.flatMap(page => listed(page, mode).map(plugin => plugin.ghostId)))];
          const namespaces = new Set<string | null>([null]);
          for (const slug of [orgSlug, ...byId.map(page => page.currentOrganization?.orgSlug)])
            if (mode === 'cloud' && isValidPluginNamespace(slug)) namespaces.add(slug);
          const current = await resolveAll(ghostIds.flatMap(ghostId => [...namespaces].map(namespace => ({ ghostId, namespace }))));
          visible.push(...current.flatMap(page => listed(page, mode).map(plugin => plugin.id)).filter(id => wanted.has(id)));
        } catch (error) {
          assertCurrent();
          sources.warn?.('setup plugin lookup unavailable', { code: codeOf(error) });
        }
      }
      visible.push(...await customVisible(custom));
      return [...new Set(visible)];
    },
    release,
    async detail(pluginId) {
      const { releaseId, manifest } = await release(pluginId);
      return { releaseId, manifest };
    },
    roster: () => sources.roster(),
    unavailable(ghostId, error) {
      sources.warn?.('setup plugin detail unavailable', { ghostId, code: codeOf(error) });
    },
    async sourceNames() {
      assertCurrent();
      return sources.sourceNames();
    },
    async addSource(input, check) {
      check();
      return sources.addSource(input, check);
    },
    async install(pluginId, selection, prompt, check) {
      check();
      return sources.installMarket(pluginId, selection, prompt, check);
    },
    async setEnabled(instanceKey, enabled, approval, check) {
      check();
      return sources.setEnabled(instanceKey, enabled, approval, check);
    },
    setupMissing(instanceKey) {
      assertCurrent();
      return setupMissingLabels(sources.assess(instanceKey));
    },
  };
}
