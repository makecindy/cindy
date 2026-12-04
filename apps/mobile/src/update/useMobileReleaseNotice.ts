// 冷更 / 热更完成后的移动端专属自动更新公告 hook。
//
// 挂载在 NavigationGate 内（启动图释放、已登录、不在登录/扫码页后才触发），避免盖住启动图或打断登录：
// 1. 首次安装（AsyncStorage 无游标）：静默写入当前 DESKTOP_PACKAGE_VERSION，不打扰新用户；
// 2. current <= lastSeen：零网络请求直接退出；
// 3. current > lastSeen：拉 notice/mobile/index.json，筛选 `(lastSeen, current]` 区间（最多 5 条）：
//    - 区间为空（本轮纯桌面迭代无手机改动）：静默推进游标，不弹空窗；
//    - 区间非空：拉取最新一份结构化公告并展示「已更新至新版」Sheet，用户关闭后再推进游标；
//    - 网络/超时/5xx 异常：静默跳过且不推进游标，下次启动自动补试；
//    - 已有强更或待更新 Sheet（Android APK / iOS 正式包 / TF）展示中：本轮跳过且不推进游标。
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
  writeLastSeen?: (version: string) => Promise<boolean>;
  isCancelled?: () => boolean;
}

/** 纯流程编排函数，便于在单测中完整覆盖全部升级区间、首装、弱网与互斥分支。 */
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
    // 偶发存储读取失败不当作首装覆盖旧游标，下次启动再试。
    return 'storage-error';
  }

  if (stored.version === null) {
    await writeLastSeen(currentDesktopVersion);
    return 'initialized-fresh-install';
  }

  if (compareNoticeVersions(currentDesktopVersion, stored.version) <= 0) {
    return 'up-to-date';
  }

  const indexResult = await client.fetchIndex(cdnBaseUrl);
  if (isCancelled()) return 'disabled';
  if (indexResult.status === 'error') {
    // 网络故障不推进游标，下次启动仍有机会展示。
    return 'network-error';
  }

  const rangeVersions = indexResult.status === 'ok'
    ? selectVersionsInRange(
        indexResult.data,
        stored.version,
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

  // 启动图状态同步到 Sheet Store，确保待更新 Sheet 也在 splash 退场后再平滑升起。
  useEffect(() => {
    mobileUpdateNoticeStore.setSplashActive(splashActive);
    return () => {
      mobileUpdateNoticeStore.setSplashActive(false);
    };
  }, [splashActive]);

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
