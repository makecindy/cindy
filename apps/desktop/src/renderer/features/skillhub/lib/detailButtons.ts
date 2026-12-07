import { semverCompare } from '../versionUtils';
import type { PublishComparisonState } from '../hooks/useSkillPublishComparison';
import { hasPublishableChanges } from './publishUpdateState';

export interface DetailState {
  origin: 'installed' | 'published' | 'learned' | 'imported' | null;
  isMine: boolean | null;
  canManage: boolean | null;
  localVersion: string | null;
  latestVersion: string | null;
  marketDeleted: boolean;
  authorName: string;
}

export type DetailActionStatus =
  | { kind: 'none' }
  | { kind: 'published-tag'; version: string }
  | { kind: 'installed-tag'; version: string }
  | { kind: 'publish-new-version' }
  | { kind: 'publish-to-market' }
  | { kind: 'update'; latestVersion: string };

export interface DetailActionState {
  showUninstall: boolean;
  status: DetailActionStatus;
  isOutdated: boolean;
  isMineDirty: boolean;
  showForeignDirtyBanner: boolean;
}

export function deriveDetailState(
  entry: SkillhubSkill | null,
  infoResult: SkillhubInfoResult | null,
  marketDeleted: boolean,
): DetailState | null {
  if (!entry || entry.kind !== 'skill') return null;

  const reg = entry.registryEntry;

  if (!reg) {
    return {
      origin: null,
      isMine: infoResult?.isMine ?? null,
      canManage: infoResult?.canManage ?? null,
      localVersion: null,
      latestVersion: infoResult?.latestVersion ?? null,
      marketDeleted,
      authorName: infoResult?.authorName ?? '',
    };
  }

  const explicitOrigin = reg.origin ?? null;

  if (!infoResult) {
    return {
      origin: explicitOrigin,
      isMine: null,
      canManage: null,
      localVersion: reg.version,
      latestVersion: null,
      marketDeleted,
      authorName: '',
    };
  }

  const origin = explicitOrigin ?? (infoResult.isMine === false ? 'installed' : null);

  return {
    origin,
    isMine: infoResult.isMine,
    canManage: infoResult.canManage,
    localVersion: reg.version,
    latestVersion: infoResult.latestVersion ?? null,
    marketDeleted: false,
    authorName: infoResult.authorName ?? '',
  };
}

function hasLocalChanges(registryEntry: StoredInstall | null | undefined, localFolderHash: string | null): boolean {
  return !!(
    registryEntry != null &&
    typeof registryEntry.folderHash === 'string' &&
    localFolderHash !== null &&
    localFolderHash !== registryEntry.folderHash
  );
}

export function deriveDetailActionState(
  detailState: DetailState | null,
  registryEntry: StoredInstall | null | undefined,
  localFolderHash: string | null,
  publishedStatus?: string | null,
  canPublish = true,
  publishTargetState: DetailState | null = detailState,
  comparison?: PublishComparisonState,
): DetailActionState | null {
  if (!detailState) return null;

  const isOutdated = !!(
    detailState.localVersion !== null &&
    detailState.latestVersion !== null &&
    semverCompare(detailState.latestVersion, detailState.localVersion) > 0
  );
  const publishState = publishTargetState ?? detailState;
  const isPublishLocalAhead = !!(
    detailState.localVersion !== null &&
    publishState.latestVersion !== null &&
    semverCompare(detailState.localVersion, publishState.latestVersion) > 0
  );
  const localChanged = hasLocalChanges(registryEntry, localFolderHash);
  const isMineDirty = comparison
    ? hasPublishableChanges(comparison)
    : !!(publishState.canManage === true && localChanged);
  const publishChanged = comparison?.status === 'same' ? false
    : comparison?.status === 'different' && comparison.localChanges !== 'unknown'
      ? hasPublishableChanges(comparison) : localChanged;
  const showForeignDirtyBanner = !!(
    detailState.origin === 'installed' &&
    detailState.localVersion !== null &&
    !detailState.marketDeleted &&
    publishState.canManage !== true &&
    localChanged
  );
  let status: DetailActionStatus = { kind: 'none' };

  if (publishState.canManage === true && publishedStatus === 'rejected') {
    status = { kind: 'publish-new-version' };
  } else if (isPublishLocalAhead && comparison?.status !== 'same' && publishState.canManage === true) {
    status = { kind: 'publish-new-version' };
  } else if (
    publishState.canManage === true &&
    publishChanged
  ) {
    status = { kind: 'publish-new-version' };
  } else if (isOutdated && comparison?.status === 'different' && !hasPublishableChanges(comparison)
    && detailState.latestVersion !== null && detailState.origin !== 'learned' && detailState.origin !== 'imported') {
    status = { kind: 'update', latestVersion: detailState.latestVersion };
  } else if (publishState.latestVersion !== null && publishState.canManage === true) {
    status = comparison?.status !== 'same' && (detailState.origin === 'learned' || detailState.origin === 'imported')
      ? { kind: 'publish-new-version' }
      : { kind: 'published-tag', version: publishState.latestVersion };
  } else if (isOutdated && detailState.latestVersion !== null && detailState.origin !== 'learned' && detailState.origin !== 'imported') {
    status = { kind: 'update', latestVersion: detailState.latestVersion };
  } else if (
    publishState.latestVersion === null &&
    (publishState.marketDeleted || publishState.isMine === false) &&
    (detailState.origin !== 'installed' || localChanged || detailState.isMine === true)
  ) {
    status = { kind: 'publish-to-market' };
  } else if (detailState.origin === 'installed' && detailState.localVersion !== null) {
    status = { kind: 'installed-tag', version: detailState.localVersion };
  }

  if (!canPublish) {
    if (status.kind === 'publish-to-market') status = { kind: 'none' };
    if (status.kind === 'publish-new-version') {
      status = publishState.latestVersion
        ? { kind: 'published-tag', version: publishState.latestVersion }
        : { kind: 'none' };
    }
    if (status.kind === 'update') status = { kind: 'none' };
  }

  return {
    showUninstall: detailState.origin === 'installed' || detailState.origin === 'imported',
    status,
    isOutdated,
    isMineDirty,
    showForeignDirtyBanner,
  };
}
