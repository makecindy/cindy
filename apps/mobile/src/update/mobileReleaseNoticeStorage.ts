// 移动端更新公告已读游标持久化（AsyncStorage）。
//
// 保存两个轻量版本号字符串 key（不含凭证与隐私，跨 iOS/Android 覆盖冷更保留）：
// 1. `lastSeenNoticeVersion`：上次已确认/已初始化的配对桌面版本号（DESKTOP_PACKAGE_VERSION）；
// 2. `previewedNoticeVersion`：用户在「发现新版本」冷更弹窗中已实际看到结构化公告并点击更新的版本号，
//    用于冷更完成后启动时精准跳过同一份已读公告，同时不影响商店自动更新 / Google Play / 弱网降级 / 热更。
// 明确区分「读取失败（ok: false）」与「无记录（ok: true, version: null）」，
// 避免偶发存储异常被误判成首次安装而把旧游标覆写掉。
import AsyncStorage from '@react-native-async-storage/async-storage';
import { compareNoticeVersions, isSupportedNoticeVersion } from './mobileReleaseNotes';

export const LAST_SEEN_MOBILE_NOTICE_KEY = 'cindy.mobile.update.lastSeenNoticeVersion';
export const PREVIEWED_MOBILE_NOTICE_KEY = 'cindy.mobile.update.previewedNoticeVersion';

export type ReadLastSeenNoticeResult =
  | { ok: true; version: string | null }
  | { ok: false };

async function readVersionKey(key: string): Promise<ReadLastSeenNoticeResult> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return { ok: true, version: null };
    const trimmed = raw.trim();
    if (!isSupportedNoticeVersion(trimmed)) return { ok: true, version: null };
    return { ok: true, version: trimmed };
  } catch {
    return { ok: false };
  }
}

export async function readLastSeenNoticeVersion(): Promise<ReadLastSeenNoticeResult> {
  return readVersionKey(LAST_SEEN_MOBILE_NOTICE_KEY);
}

export async function writeLastSeenNoticeVersion(version: string): Promise<boolean> {
  const trimmed = String(version ?? '').trim();
  if (!isSupportedNoticeVersion(trimmed)) return false;
  try {
    await AsyncStorage.setItem(LAST_SEEN_MOBILE_NOTICE_KEY, trimmed);
    return true;
  } catch {
    return false;
  }
}

export async function readPreviewedNoticeVersion(): Promise<ReadLastSeenNoticeResult> {
  return readVersionKey(PREVIEWED_MOBILE_NOTICE_KEY);
}

let previewWriteChain: Promise<void> = Promise.resolve();

/** 单调递增写入已预览并确认更新的公告版本（串行化 read-compare-write，避免并发写入倒退覆盖新记录）。 */
export function writePreviewedNoticeVersion(version: string): Promise<boolean> {
  const trimmed = String(version ?? '').trim();
  if (!isSupportedNoticeVersion(trimmed)) return Promise.resolve(false);

  const task = previewWriteChain.then(async (): Promise<boolean> => {
    try {
      const existing = await readPreviewedNoticeVersion();
      if (!existing.ok) return false;
      if (existing.version && compareNoticeVersions(existing.version, trimmed) >= 0) {
        return true;
      }
      await AsyncStorage.setItem(PREVIEWED_MOBILE_NOTICE_KEY, trimmed);
      return true;
    } catch {
      return false;
    }
  });

  previewWriteChain = task.then(() => undefined, () => undefined);
  return task;
}

/** 合并已读游标与冷更前已预览确认版本，返回更靠后的有效已读基线。 */
export function resolveEffectiveSeenNoticeVersion(
  lastSeenVersion: string,
  previewedVersion: string | null,
): string {
  if (
    previewedVersion
    && isSupportedNoticeVersion(previewedVersion)
    && compareNoticeVersions(previewedVersion, lastSeenVersion) > 0
  ) {
    return previewedVersion;
  }
  return lastSeenVersion;
}
