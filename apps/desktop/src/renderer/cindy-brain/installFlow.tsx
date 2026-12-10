import type { TFunction } from 'i18next';

import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  ghostInstallApprovalToken,
  type GhostManifest,
  type InstalledGhost,
} from '../../shared/ghost';
import {
  findInstalledGhostByInstanceId,
  findInstalledLocalGhostForFileImport,
  installedGhostStoragePart,
} from '../../shared/pluginIdentity';
import { ghostInstallErrorKey } from './installErrorKey';

interface InstallFlowDeps {
  t: TFunction;
  openPluginPanel?: (ghostId: string) => void;
}

async function showInstallError(error: unknown, deps: InstallFlowDeps): Promise<void> {
  const code = extractIpcError(error)?.code;
  if (code === 'MUTATION_CANCELLED') return;
  toast.error(deps.t(ghostInstallErrorKey(code)));
}

function findInstalled(id: string): InstalledGhost | null {
  try {
    const { ghosts } = window.electronAPI.ghosts.listSync();
    return findInstalledGhostByInstanceId(ghosts, id) ?? null;
  } catch {
    return null;
  }
}

function findInstalledLocalForFile(ghostId: string): InstalledGhost | null {
  try {
    const { ghosts } = window.electronAPI.ghosts.listSync();
    return findInstalledLocalGhostForFileImport(ghosts, ghostId);
  } catch {
    return null;
  }
}

async function runUpdate(
  lizFilePath: string,
  packageSha256: string,
  installed: InstalledGhost,
  deps: InstallFlowDeps,
): Promise<boolean> {
  const { t } = deps;
  try {
    const { ghost } = await window.electronAPI.ghosts.update(lizFilePath, {
      expectedPackageSha256: packageSha256,
      expectedInstalledApproval: ghostInstallApprovalToken(installed.approval),
      expectedInstalledInstanceId: installedGhostStoragePart(installed),
    });
    toast.success(
      t('settings.ghosts.toast.updated', {
        name: ghost.manifest.name,
        version: ghost.manifest.version,
      }),
    );
    return true;
  } catch (err) {
    await showInstallError(err, deps);
    return false;
  }
}

export async function installGhostFromFile(
  lizFilePath: string,
  deps: InstallFlowDeps,
): Promise<void> {
  let manifest: GhostManifest;
  let packageSha256: string;
  try {
    const inspected = await window.electronAPI.ghosts.inspect(lizFilePath);
    manifest = inspected.manifest;
    packageSha256 = inspected.packageSha256;
  } catch (err) {
    await showInstallError(err, deps);
    return;
  }

  await installInspectedGhostFromFile(lizFilePath, { manifest, packageSha256 }, deps);
}

export async function installInspectedGhostFromFile(
  lizFilePath: string,
  { manifest, packageSha256 }: { manifest: GhostManifest; packageSha256: string },
  deps: InstallFlowDeps,
): Promise<boolean> {
  const { t } = deps;
  const installed = findInstalledLocalForFile(manifest.id);
  if (installed) {
    return runUpdate(lizFilePath, packageSha256, installed, deps);
  }

  const willOpenPanel = manifest.panel?.position === 'tab' && deps.openPluginPanel !== undefined;
  try {
    const { ghost } = await window.electronAPI.ghosts.install(lizFilePath, {
      enable: true,
      expectedPackageSha256: packageSha256,
    });
    toast.success(t('settings.ghosts.toast.installed', { name: ghost.manifest.name }));
    if (willOpenPanel) {
      deps.openPluginPanel?.(installedGhostStoragePart(ghost));
    }
    return true;
  } catch (err) {
    await showInstallError(err, deps);
    return false;
  }
}

export async function pickAndUpdateGhost(expectedId: string, deps: InstallFlowDeps): Promise<void> {
  const { t } = deps;
  const picked = await window.electronAPI.ghosts.pickFile().catch(() => null);
  if (!picked || 'canceled' in picked) return;

  const installed = findInstalled(expectedId);
  let manifest: GhostManifest;
  let packageSha256: string;
  try {
    const inspected = await window.electronAPI.ghosts.inspect(
      picked.filePath,
      installed
        ? {
            expectedInstalledInstanceId: installedGhostStoragePart(installed),
            expectedInstalledApproval: ghostInstallApprovalToken(installed.approval),
          }
        : undefined,
    );
    manifest = inspected.manifest;
    packageSha256 = inspected.packageSha256;
  } catch (err) {
    await showInstallError(err, deps);
    return;
  }
  if (installed && manifest.id !== installed.manifest.id) {
    toast.error(
      t('settings.ghosts.errors.updateIdMismatch', {
        id: manifest.id,
        expected: installed.manifest.id,
      }),
    );
    return;
  }
  if (!installed && manifest.id !== expectedId) {
    toast.error(
      t('settings.ghosts.errors.updateIdMismatch', { id: manifest.id, expected: expectedId }),
    );
    return;
  }
  if (!installed) {
    toast.error(t('settings.ghosts.errors.generic'));
    return;
  }
  await runUpdate(picked.filePath, packageSha256, installed, deps);
}
