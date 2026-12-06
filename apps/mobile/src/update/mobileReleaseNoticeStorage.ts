// 移动端更新公告已读游标持久化（AsyncStorage）。
//
// 仅保存单个字符串 key：上次已确认/已初始化的配对桌面版本号（DESKTOP_PACKAGE_VERSION）。
// 明确区分「读取失败（ok: false）」与「首次安装无记录（ok: true, version: null）」，
// 避免偶发存储异常被误判成首次安装而把旧游标覆写掉。
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSupportedNoticeVersion } from './mobileReleaseNotes';

export const LAST_SEEN_MOBILE_NOTICE_KEY = 'cindy.mobile.update.lastSeenNoticeVersion';

export type ReadLastSeenNoticeResult =
  | { ok: true; version: string | null }
  | { ok: false };

export async function readLastSeenNoticeVersion(): Promise<ReadLastSeenNoticeResult> {
  try {
    const raw = await AsyncStorage.getItem(LAST_SEEN_MOBILE_NOTICE_KEY);
    if (!raw) return { ok: true, version: null };
    const trimmed = raw.trim();
    if (!isSupportedNoticeVersion(trimmed)) return { ok: true, version: null };
    return { ok: true, version: trimmed };
  } catch {
    return { ok: false };
  }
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
