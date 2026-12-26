import type { TFunction } from 'i18next';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { fetchChatFileWithToasts } from '@/lib/remoteFileOpen';
import { isRemoteFileOrigin, type SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { toast } from '@/lib/toast';
import { appearanceSettings } from '@/components/settings/AppearanceSection.settings-search';
import { settingPath } from '@/components/settings/settingsSearchTypes';
import { refreshLocalThemes } from '@/themes/local-themes';
import { isCindyPackageFilePath, type PendingCindyFileInstall } from '../../shared/cindyFile';
import { shouldShowOpenPathError } from '../../shared/openPathResult';
import { stripWindowsDriveUriSlash } from '../../shared/pathText';
import { installGhostFromFile } from './installFlow';

interface CindyFileImportDeps {
  t: TFunction;
  openPluginPanel?: (ghostId: string) => void;
  openThemes?: (path: string) => void;
}

const inFlightCindyPackageOpens = new Set<string>();

function normalizeLocalCindyFilePath(filePath: string): string {
  return window.electronAPI?.platform === 'win32'
    ? stripWindowsDriveUriSlash(filePath)
    : filePath;
}

function cindyPackageOpenKey(
  normalizedPath: string,
  origin: SessionFileOrigin,
  owner: DataOwnerGeneration,
): string {
  const ownerScope = `${owner.dataOwnerId ?? ''}\0${owner.generation}`;
  if (origin.kind === 'device') {
    const sshScope = origin.ssh ? `\0ssh:${origin.ssh.remoteHostId}\0${origin.ssh.sessionId}` : '';
    return `${ownerScope}\0device:${origin.deviceId}${sshScope}\0${normalizedPath}`;
  }
  if (origin.kind === 'ssh') {
    return `${ownerScope}\0ssh:${origin.remoteHostId}\0${normalizedPath}`;
  }
  const localKey =
    window.electronAPI?.platform === 'win32'
      ? normalizedPath.replace(/\//g, '\\').toLowerCase()
      : normalizedPath;
  return `${ownerScope}\0local\0${localKey}`;
}

export async function importCindyFile(file: string | PendingCindyFileInstall, deps: CindyFileImportDeps): Promise<void> {
  const owner = getDataOwnerGeneration();
  if (typeof file !== 'string' && !isDataOwnerPushStampCurrent(file.owner)) return;
  const filePath = typeof file === 'string' ? file : file.filePath;
  let result;
  try {
    result = await window.electronAPI.cindyFiles.open(typeof file === 'string' ? file : { pendingInstallId: file.id });
  } catch {
    if (isDataOwnerGenerationCurrent(owner)) toast.error(deps.t('cindyFiles.failed'));
    return;
  }
  if (!isDataOwnerGenerationCurrent(owner) || result.type === 'cancelled') return;
  if (result.type === 'plugin') {
    await installGhostFromFile(result.selection?.filePath ?? filePath, { ...deps, alwaysConfirm: true },
      owner, result.selection?.packageSha256);
  } else if (result.type === 'theme') {
    try {
      const refreshed = await refreshLocalThemes();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!refreshed.success) throw new Error('Theme list unavailable');
      toast.success(deps.t('cindyFiles.themeInstalled'));
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(deps.t('cindyFiles.refreshFailed'));
    }
    if (isDataOwnerGenerationCurrent(owner)) deps.openThemes?.(settingPath(appearanceSettings.localThemesTitle));
  } else {
    toast.error(deps.t(`cindyFiles.${result.type}`));
  }
}

export async function openCindyPackageFile(
  filePath: string,
  ctx?: { origin: SessionFileOrigin; workingDir: string },
  deps?: Partial<CindyFileImportDeps>,
): Promise<boolean> {
  if (!isCindyPackageFilePath(filePath)) return false;
  const origin: SessionFileOrigin = ctx?.origin ?? { kind: 'local' };
  const owner = getDataOwnerGeneration();
  const normalizedInput = isRemoteFileOrigin(origin)
    ? filePath
    : normalizeLocalCindyFilePath(filePath);
  const key = cindyPackageOpenKey(normalizedInput, origin, owner);
  if (inFlightCindyPackageOpens.has(key)) return false;
  inFlightCindyPackageOpens.add(key);
  const t: TFunction = deps?.t ?? (i18n.t.bind(i18n) as TFunction);
  try {
    let localPath = normalizedInput;
    if (isRemoteFileOrigin(origin)) {
      const cached = await fetchChatFileWithToasts(origin, ctx?.workingDir ?? '', filePath);
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (!cached) return false;
      localPath = cached;
    }
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    if (typeof window.electronAPI?.cindyFiles?.open === 'function') {
      await importCindyFile(localPath, {
        t,
        openPluginPanel: deps?.openPluginPanel,
        openThemes: deps?.openThemes,
      });
      return isDataOwnerGenerationCurrent(owner);
    }
    if (typeof window.electronAPI?.openPath === 'function') {
      const res = await window.electronAPI.openPath(localPath);
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (shouldShowOpenPathError(res)) {
        toast.error(res.error ?? t('cindyFiles.failed'));
        return false;
      }
      return res.success;
    }
    toast.error(t('cindyFiles.failed'));
    return false;
  } catch {
    if (isDataOwnerGenerationCurrent(owner)) toast.error(t('cindyFiles.failed'));
    return false;
  } finally {
    inFlightCindyPackageOpens.delete(key);
  }
}
