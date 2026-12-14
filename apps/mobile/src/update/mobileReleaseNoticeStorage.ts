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
