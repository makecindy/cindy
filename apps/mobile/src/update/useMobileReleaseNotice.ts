import { useEffect, useRef } from 'react';
import { i18n } from '@/i18n';
import {
  DESKTOP_PACKAGE_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
  IS_OTA_SELFHOST,
  REVIEW_MODE,
} from '@/config/env';
import {
  compareNoticeVersions,
  isSupportedNoticeVersion,
  MAX_AUTO_NOTICE_VERSIONS,
  mobileReleaseNotesClient,
  selectVersionsInRange,
  type MobileReleaseNotesClient,
} from './mobileReleaseNotes';
import {
  readLastSeenNoticeVersion,
  readPreviewedNoticeVersion,
  resolveEffectiveSeenNoticeVersion,
  writeLastSeenNoticeVersion,
  type ReadLastSeenNoticeResult,
} from './mobileReleaseNoticeStorage';
import {
  mobileUpdateNoticeStore,
  type MobileUpdateNoticeStore,
} from './mobileUpdateNoticeStore';

const AUTO_NOTICE_SETTLE_DELAY_MS = 350;

export type AutoMobileReleaseNoticeOutcome =
  | 'disabled'
  | 'storage-error'
  | 'initialized-fresh-install'
  | 'up-to-date'
  | 'already-previewed-advanced'
  | 'preempted'
  | 'network-error'
  | 'no-mobile-changes-advanced'
  | 'shown';

export interface AutoMobileReleaseNoticeDeps {
  enabled: boolean;
  cdnBaseUrl: string;
  currentDesktopVersion: string;
  locale: string;
  client?: MobileReleaseNotesClient;
  store?: MobileUpdateNoticeStore;
  readLastSeen?: () => Promise<ReadLastSeenNoticeResult>;
  readPreviewed?: () => Promise<ReadLastSeenNoticeResult>;
  writeLastSeen?: (version: string) => Promise<boolean>;
  isCancelled?: () => boolean;
}

export async function runAutoMobileReleaseNoticeCheck(
  deps: AutoMobileReleaseNoticeDeps,
): Promise<AutoMobileReleaseNoticeOutcome> {
  const {
    enabled,
    cdnBaseUrl,
    currentDesktopVersion,
    locale,
    client = mobileReleaseNotesClient,
    store = mobileUpdateNoticeStore,
    readLastSeen = readLastSeenNoticeVersion,
    readPreviewed = readPreviewedNoticeVersion,
    writeLastSeen = writeLastSeenNoticeVersion,
    isCancelled = () => false,
  } = deps;

  if (!enabled || !cdnBaseUrl.trim() || !isSupportedNoticeVersion(currentDesktopVersion)) {
    return 'disabled';
  }
  if (store.hasActivePreUpdatePrompt()) {
    return 'preempted';
  }

  const stored = await readLastSeen();
  if (isCancelled()) return 'disabled';
  if (!stored.ok) {
    return 'storage-error';
  }

  if (stored.version === null) {
    await writeLastSeen(currentDesktopVersion);
    return 'initialized-fresh-install';
  }

  if (compareNoticeVersions(currentDesktopVersion, stored.version) <= 0) {
    return 'up-to-date';
  }

  const previewed = await readPreviewed();
  if (isCancelled()) return 'disabled';
  const previewedVersion = previewed.ok ? previewed.version : null;

  if (previewedVersion && compareNoticeVersions(previewedVersion, currentDesktopVersion) >= 0) {
    await writeLastSeen(currentDesktopVersion);
    return 'already-previewed-advanced';
  }

  const effectiveSeenVersion = resolveEffectiveSeenNoticeVersion(stored.version, previewedVersion);

  const indexResult = await client.fetchIndex(cdnBaseUrl);
  if (isCancelled()) return 'disabled';
  if (indexResult.status === 'error') {
    return 'network-error';
  }

  const rangeVersions = indexResult.status === 'ok'
    ? selectVersionsInRange(
        indexResult.data,
        effectiveSeenVersion,
        currentDesktopVersion,
        MAX_AUTO_NOTICE_VERSIONS,
      )
    : [];

  if (rangeVersions.length === 0) {
    await writeLastSeen(currentDesktopVersion);
    return 'no-mobile-changes-advanced';
  }

  const newestInRange = rangeVersions[0];
  const noticeResult = await client.fetchVersionNotice(cdnBaseUrl, newestInRange, locale);
  if (isCancelled()) return 'disabled';
  if (noticeResult.status === 'error') {
    return 'network-error';
  }
  if (noticeResult.status === 'not-found') {
    await writeLastSeen(currentDesktopVersion);
    return 'no-mobile-changes-advanced';
  }

  if (store.hasActivePreUpdatePrompt()) {
    return 'preempted';
  }

  const shown = store.showPostUpdateNotice({
    versions: rangeVersions,
    initialNotice: noticeResult.data,
    advanceToVersion: currentDesktopVersion,
    cdnBaseUrl,
    locale,
    onCompleteRead: (ver) => {
      void writeLastSeen(ver);
    },
  });

  return shown ? 'shown' : 'preempted';
}

export interface UseMobileReleaseNoticeOptions {
  splashActive: boolean;
  authenticated: boolean;
  inAuthGroup: boolean;
  blockedByIntent?: boolean;
}

export function useMobileReleaseNotice({
  splashActive,
  authenticated,
  inAuthGroup,
  blockedByIntent = false,
}: UseMobileReleaseNoticeOptions): void {
  const checkedRef = useRef(false);

  const readyToCheck = Boolean(
    IS_OTA_SELFHOST
    && !REVIEW_MODE
    && ENDPOINT_MANIFEST_BASE_URL
    && DESKTOP_PACKAGE_VERSION
    && !splashActive
    && authenticated
    && !inAuthGroup
    && !blockedByIntent,
  );

  useEffect(() => {
    if (!readyToCheck || checkedRef.current) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || checkedRef.current) return;
      checkedRef.current = true;
      void runAutoMobileReleaseNoticeCheck({
        enabled: true,
        cdnBaseUrl: ENDPOINT_MANIFEST_BASE_URL,
        currentDesktopVersion: DESKTOP_PACKAGE_VERSION,
        locale: i18n.language || '',
        isCancelled: () => cancelled,
      });
    }, AUTO_NOTICE_SETTLE_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [readyToCheck]);
}
