import path from 'node:path';
import { normalizeWorkingDirForStorage } from '../shared/workingDir.js';
import { normalizeProviderShareMemberNote, PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH } from '../shared/providerShareMemberNote.js';

export interface AndroidAutomationSettings {
  defaultDeviceSerial: string | null;
  adbPathOverride: string | null;
}

export const ANDROID_DEFAULTS: AndroidAutomationSettings = {
  defaultDeviceSerial: null,
  adbPathOverride: null,
};

export function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeAndroidSettings(raw: unknown): AndroidAutomationSettings {
  if (!raw || typeof raw !== 'object') return { ...ANDROID_DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    defaultDeviceSerial: normalizeNullableString(r.defaultDeviceSerial),
    adbPathOverride: normalizeNullableString(r.adbPathOverride),
  };
}

export const WECHAT_SETTINGS_VERSION = 1;

export interface WechatChannelSettings {
  version: typeof WECHAT_SETTINGS_VERSION;
  workingDir: string | null;
  companionBotId?: string;
  syncDesktopReplies?: boolean;
  longTaskProcessingNotice?: boolean;
}

export interface WechatChannelSettingsState extends WechatChannelSettings {
  workingDirAvailable: boolean;
}

export const WECHAT_DEFAULTS: WechatChannelSettings = {
  version: WECHAT_SETTINGS_VERSION,
  workingDir: null,
  syncDesktopReplies: false,
  longTaskProcessingNotice: true,
};

export function legacyWechatChannelSettings(
  state: WechatChannelSettingsState,
): Omit<WechatChannelSettingsState, 'syncDesktopReplies' | 'longTaskProcessingNotice'> {
  const {
    syncDesktopReplies: _syncDesktopReplies,
    longTaskProcessingNotice: _longTaskProcessingNotice,
    ...legacy
  } = state;
  return legacy;
}

export function normalizeWechatSettings(raw: unknown): WechatChannelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...WECHAT_DEFAULTS };
  const input = raw as Record<string, unknown>;
  const workingDir =
    typeof input.workingDir === 'string' && path.isAbsolute(input.workingDir)
      ? normalizeWorkingDirForStorage(input.workingDir)
      : null;
  return {
    version: WECHAT_SETTINGS_VERSION,
    workingDir,
    syncDesktopReplies: input.syncDesktopReplies === true,
    longTaskProcessingNotice: input.longTaskProcessingNotice !== false,
    ...(typeof input.companionBotId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(input.companionBotId)
      ? { companionBotId: input.companionBotId } : {}),
  };
}

export interface MemberNotes {
  notes: Record<string, string>;
}

export const MAX_MEMBER_NOTES_BYTES = 1024 * 1024;

export function normalizeMemberNotes(raw: unknown): MemberNotes {
  const notes = (raw as Partial<MemberNotes> | null)?.notes;
  return {
    notes: Object.fromEntries(
      Object.entries(notes && typeof notes === 'object' && !Array.isArray(notes) ? notes : {})
        .filter(
          ([id, note]) =>
            id.length > 0 &&
            id.length <= 128 &&
            typeof note === 'string' &&
            note.length <= PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH,
        )
        .map(([id, note]) => [id, normalizeProviderShareMemberNote(note)]),
    ),
  };
}
