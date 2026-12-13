import type { ContributionApi } from './api.js';
import type { PreparedEntry, readContributionInstallation } from './prepared.js';
import { ghostInstallApprovalToken } from '../../shared/ghost.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { ContributionInstallationBinding, PreparedPluginContribution } from '../../shared/pluginContributions.js';

export interface ContributionRequestScope {
  assertCurrent(): void;
  refresh?(): Promise<boolean>;
}

interface PreparePorts {
  api: Pick<ContributionApi, 'detail' | 'preflight'>;
  installation: typeof readContributionInstallation;
  prepare(id: string, source: 'manual' | 'ai', binding: ContributionInstallationBinding): Promise<PreparedPluginContribution>;
  entry(id: string): PreparedEntry;
  verify(entry: PreparedEntry): void;
  release(id: string): Promise<void>;
  assertCurrent(): void;
}

export async function prepareContributionWithPorts(
  ports: PreparePorts, instanceId: string, source: 'manual' | 'ai', expected?: ContributionInstallationBinding,
) {
  ports.assertCurrent();
  const initial = ports.installation(instanceId, expected);
  const binding = { directory: initial.ghost.dir, approvalToken: ghostInstallApprovalToken(initial.ghost.approval) };
  const targetId = initial.source.kind === 'public-market' ? initial.source.pluginId : null;
  async function checkTarget(id: string, original: boolean) {
    const { plugin } = await ports.api.detail(id);
    ports.assertCurrent();
    if (plugin.publisherKind === 'official')
      throwIpcError('OFFICIAL_PLUGIN_GITHUB_REQUIRED', 'Submit official public plugins through GitHub to keep repository source complete and maintainable');
    if (!plugin.actions.canSubmit || plugin.pluginId !== id || (original &&
        (plugin.ghostId !== initial.ghost.manifest.id || plugin.namespace !== initial.ghost.namespace)))
      throwIpcError('PERMISSION_DENIED', 'Publishing permission required');
  }
  if (targetId) {
    await checkTarget(targetId, true);
    ports.assertCurrent();
    if (JSON.stringify(ports.installation(instanceId, binding).source) !== JSON.stringify(initial.source))
      throwIpcError('PRECONDITION_FAILED', 'Publishing source changed');
  }
  const prepared = await ports.prepare(instanceId, source, binding);
  try {
    ports.assertCurrent();
    const entry = ports.entry(prepared.preparedId);
    const preflight = await ports.api.preflight({
      pluginId: targetId ?? prepared.pluginId, ghostId: prepared.ghostId, version: prepared.version,
      hasReleaseNotes: Boolean(prepared.releaseNotes?.trim()),
    });
    ports.assertCurrent();
    ports.verify(entry);
    if (preflight.target.pluginId) {
      await checkTarget(preflight.target.pluginId, false);
      ports.assertCurrent();
      ports.verify(entry);
    }
    prepared.pluginId = preflight.target.pluginId;
    prepared.preflight = preflight;
    entry.request = { sizeBytes: prepared.sizeBytes, sha256: prepared.sha256, source, target: preflight.target };
    return prepared;
  } catch (error) {
    await ports.release(prepared.preparedId);
    throw error;
  }
}

export function createContributionDocuments<T extends object>(subscribe: (sender: T, invalidate: () => void) => void) {
  const documents = new WeakMap<T, { generation: number }>();
  return (sender: T, ownerKey: () => string, checkDocument: () => boolean, boundaryPending: () => boolean): ContributionRequestScope => {
    let document = documents.get(sender);
    if (!document) {
      const state = { generation: 0 };
      subscribe(sender, () => { state.generation++; });
      documents.set(sender, state);
      document = state;
    }
    const generation = document.generation;
    const owner = ownerKey();
    const assertCurrent = () => {
      if (boundaryPending() || ownerKey() !== owner)
        throwIpcError('OWNER_CHANGED', 'Contribution account changed');
      if (generation !== document.generation || !checkDocument())
        throwIpcError('CONNECTION_CANCELLED', 'Contribution document changed');
    };
    assertCurrent();
    return { assertCurrent };
  };
}
