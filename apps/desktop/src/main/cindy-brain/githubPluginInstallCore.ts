import type { InstalledGhost } from '../../shared/ghost.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';
import type { GithubPluginReleaseInstallResult } from '../../shared/githubPluginRelease.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { parseGithubPluginReleaseSource, findGithubPluginInstall, installCheckedGithubPluginRelease, downloadGithubPluginRelease } from './githubPluginRelease.js';
import type { PluginReleaseTarget } from './localPluginPackageCore.js';

export async function installGithubPluginRelease(action: unknown, url: unknown, requestId: unknown, ports: {
  fetch: typeof fetch;
  readToken(): Promise<string | null>;
  current(): boolean;
  ownerKey(): string;
  tempRoot(): string;
  pending: Set<string>;
  install(file: string, options: { enable: true; expectedPackageSha256: string }, target: PluginReleaseTarget): Promise<{ ghost: InstalledGhost }>;
  captureProgress(): (requestId: string, progress: DownloadProgress) => void;
}): Promise<GithubPluginReleaseInstallResult> {
  const source = action === 'install' ? parseGithubPluginReleaseSource(url) : undefined;
  if (!source || typeof requestId !== 'string' || !/^install:[a-f0-9-]{36}$/.test(requestId)) return { status: 'invalid' };
  const token = await ports.readToken();
  if (!ports.current()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
  const check = await findGithubPluginInstall(ports.fetch, token, source);
  if (check.status !== 'available') return { status: check.status };
  if (!ports.current()) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
  const release = check.release;
  const emit = ports.captureProgress();
  let instanceId: string | undefined;
  const result = await installCheckedGithubPluginRelease({
    check,
    expectedAssetId: release.assetId,
    pending: ports.pending,
    updateKey: ports.ownerKey(),
    tempRoot: ports.tempRoot(),
    isCurrentOwner: ports.current,
    download: (file, _asset, callbacks) => downloadGithubPluginRelease(
      ports.fetch, check.authenticated ? token : null, source.repository,
      release, file, callbacks,
    ),
    install: async file => {
      const { ghost } = await ports.install(file, {
        enable: true, expectedPackageSha256: release.sha256,
      }, { pluginId: release.pluginId, version: release.version, repository: source.repository });
      instanceId = installedGhostStoragePart(ghost);
      return ghost.manifest.version;
    },
    emit(progress) {
      if (ports.current()) emit(requestId, progress);
    },
  });
  return result.status === 'updated' && instanceId
    ? { status: 'installed', instanceId, version: result.version }
    : { status: 'unavailable' };
}
