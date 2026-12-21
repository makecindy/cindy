import type { SetupSnapshotMarketSource } from '@cindy/device-link';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import type { InstalledGhostRef, SetupApplyDeps } from '../../../../desktop/src/main/setup-migration/apply.js';
import type { SetupWriter } from '../../../../desktop/src/main/setup-migration/setupExecutionCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { ghostInstallApprovalToken, type GhostManifest, type InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';

export interface SetupPluginMarketSelection {
  expectedReleaseId: string;
  expectedManifest?: GhostManifest;
  allowSourceReplacement: false;
}

export interface SetupPluginPorts {
  sourceNames(): Promise<readonly string[]>;
  addSource(input: { source: string; ref?: string; sparsePaths: string[] }, check: () => void): Promise<unknown>;
  detail(pluginId: string): Promise<{ releaseId: string; manifest: GhostManifest }>;
  install(pluginId: string, selection: SetupPluginMarketSelection, prompt: GhostInstallConsentPrompt,
    check: () => void): Promise<{ deferred?: boolean; ghost: InstalledGhost }>;
  roster(): readonly InstalledGhost[];
  setEnabled(instanceKey: string, enabled: boolean, approval: string, check: () => void): Promise<unknown>;
}

export type SetupPluginWriter = Pick<SetupApplyDeps,
  'marketNames' | 'addMarketSource' | 'pluginDetail' | 'installPlugin' | 'findGhost' | 'setPluginEnabled'>;

function ghostRef(ghost: InstalledGhost): InstalledGhostRef {
  return {
    instanceKey: installedGhostStoragePart(ghost),
    enabled: ghost.enabled,
    version: ghost.manifest.version,
    pluginId: ghost.publishingSource?.kind === 'public-market' ? ghost.publishingSource.pluginId : undefined,
    approval: ghostInstallApprovalToken(ghost.approval),
  };
}

export function findSetupGhost(roster: readonly InstalledGhost[], ghostId: string, namespace: string | null) {
  const sameId = roster.filter(ghost => ghost.manifest.id === ghostId);
  return sameId.find(ghost => ghost.namespace !== undefined && (ghost.namespace ?? null) === namespace) ??
    (sameId.length === 1 && sameId[0]!.namespace === undefined ? sameId[0]! : null);
}

function consentPrompt(prompt: GhostInstallConsentPrompt, current: () => void): GhostInstallConsentPrompt {
  return Object.assign(async (request: Parameters<GhostInstallConsentPrompt>[0]) => {
    current();
    const allowed = await prompt(request);
    current();
    return allowed;
  }, {
    ...(prompt.uiCapabilityApproval !== undefined ? { uiCapabilityApproval: prompt.uiCapabilityApproval } : {}),
    ...(prompt.composerPetApproval !== undefined ? { composerPetApproval: prompt.composerPetApproval } : {}),
  });
}

export function createSetupPluginWriter(ports: SetupPluginPorts, check: () => void): SetupPluginWriter {
  return {
    async marketNames() {
      check();
      const names = await ports.sourceNames();
      check();
      return new Set(names);
    },
    async addMarketSource(source: SetupSnapshotMarketSource) {
      check();
      await ports.addSource({ source: source.url, ...(source.ref ? { ref: source.ref } : {}), sparsePaths: source.sparsePaths }, check);
      check();
    },
    async pluginDetail(pluginId) {
      check();
      const detail = await ports.detail(pluginId);
      check();
      return { releaseId: detail.releaseId, manifest: detail.manifest };
    },
    async installPlugin(pluginId, options, prompt, writer?: SetupWriter) {
      const current = () => {
        check();
        writer?.assertCurrent();
      };
      current();
      const result = await ports.install(pluginId, {
        expectedReleaseId: options.expectedReleaseId,
        ...(options.expectedManifest ? { expectedManifest: options.expectedManifest } : {}),
        allowSourceReplacement: false,
      }, consentPrompt(prompt, current), current);
      if (result.deferred) throwIpcError('PRECONDITION_FAILED', 'Migration requires installation readback');
      return ghostRef(result.ghost);
    },
    findGhost(ghostId, namespace) {
      check();
      const ghost = findSetupGhost(ports.roster(), ghostId, namespace);
      return ghost ? ghostRef(ghost) : null;
    },
    async setPluginEnabled(ghost, enabled) {
      check();
      await ports.setEnabled(ghost.instanceKey, enabled, ghost.approval, check);
    },
  };
}
