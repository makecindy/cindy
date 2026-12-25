import { getGhostGithubReleaseRepository } from '@cindy/plugin-protocol';
import { isGhostInstallApprovalToken, type GhostManifest } from '../../shared/ghost.js';
import { findInstalledGhostForLocalUpdate, LOCAL_PLUGIN_NAMESPACE, isOrganizationPluginNamespace } from '../../shared/pluginIdentity.js';
import { compareAppUpdateVersions } from '../updateVersionPolicy.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { GhostManager, InstallRejection } from './GhostManager.js';

export interface PluginReleaseTarget { pluginId: string; version: string; repository: string }

interface Inspection {
  manager: Pick<GhostManager, 'inspect' | 'list'>;
  reject(rejection: InstallRejection): never;
  assertOwner(): void;
  validateManifest(manifest: GhostManifest): void;
}

interface PackageSelection {
  enable?: unknown;
  expectedPackageSha256?: unknown;
  expectedInstalledApproval?: unknown;
  expectedInstalledInstanceId?: unknown;
}

export function selectedLocalPackage(file: unknown, options: unknown) {
  if (typeof file !== 'string' || !file.trim()) throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
  const selection = options as PackageSelection | undefined;
  const sha = selection?.expectedPackageSha256;
  if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha))
    throwIpcError('INVALID_PARAMS', 'expectedPackageSha256 must come from ghosts:inspect');
  return { file, selection, expectedPackageSha256: sha };
}

async function inspectSelected({ manager, reject }: Inspection, file: string, sha: string, source?: 'stored-release') {
  const probe = await manager.inspect(file, source);
  if ('rejection' in probe) return reject(probe.rejection);
  if (probe.packageSha256 !== sha) throwIpcError('GHOST_FILE_INVALID', '插件文件在检查后发生了变化，请重新选择');
  return probe;
}

export async function inspectLocalPluginInstall(
  context: Inspection, file: string, expectedPackageSha256: string, releaseTarget?: PluginReleaseTarget, source?: 'stored-release',
) {
  const probe = await inspectSelected(context, file, expectedPackageSha256, source);
  if (releaseTarget) {
    const repository = getGhostGithubReleaseRepository(probe.manifest);
    if (probe.manifest.id !== releaseTarget.pluginId || probe.manifest.version !== releaseTarget.version ||
        (probe.manifest.githubRelease !== undefined && repository !== releaseTarget.repository)) {
      throwIpcError('GHOST_FILE_INVALID', 'Plugin ID, version or declared repository does not match the GitHub release');
    }
    context.assertOwner();
  }
  return probe;
}

export function selectedUpdateTarget(selection: PackageSelection | undefined) {
  const expectedInstalledApproval = selection?.expectedInstalledApproval;
  const expectedInstalledInstanceId = selection?.expectedInstalledInstanceId;
  if (!isGhostInstallApprovalToken(expectedInstalledApproval))
    throwIpcError('INVALID_PARAMS', 'expectedInstalledApproval must come from ghosts:list');
  if (typeof expectedInstalledInstanceId !== 'string')
    throwIpcError('INVALID_PARAMS', 'expectedInstalledInstanceId must come from ghosts:list');
  return { expectedInstalledApproval, expectedInstalledInstanceId };
}

export async function inspectLocalPluginUpdate(
  context: Inspection, file: string, expectedPackageSha256: string, expectedInstalledApproval: string,
  expectedInstalledInstanceId: string, releaseTarget?: PluginReleaseTarget,
) {
  const inspected = await inspectSelected(context, file, expectedPackageSha256);
  if (releaseTarget && (inspected.manifest.id !== releaseTarget.pluginId ||
      inspected.manifest.version !== releaseTarget.version ||
      getGhostGithubReleaseRepository(inspected.manifest) !== releaseTarget.repository)) {
    throwIpcError('GHOST_FILE_INVALID', 'Plugin ID, version or repository does not match the GitHub release');
  }
  context.assertOwner();
  context.validateManifest(inspected.manifest);
  const existingForUpdate = findInstalledGhostForLocalUpdate(
    context.manager.list(), inspected.manifest.id, expectedInstalledInstanceId, expectedInstalledApproval,
  );
  if (!existingForUpdate) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
  if (releaseTarget && (existingForUpdate.namespace !== LOCAL_PLUGIN_NAMESPACE ||
      getGhostGithubReleaseRepository(existingForUpdate.manifest) !== releaseTarget.repository ||
      compareAppUpdateVersions(releaseTarget.version, existingForUpdate.manifest.version) !== 'newer')) {
    throwIpcError('PRECONDITION_FAILED', 'The installed plugin or its update source changed');
  }
  if (isOrganizationPluginNamespace(existingForUpdate.namespace)) {
    throwIpcError('PRECONDITION_FAILED', '本地文件不能更新企业插件实例，请安装 local 开发副本');
  }
  return { inspected, existingForUpdate };
}
