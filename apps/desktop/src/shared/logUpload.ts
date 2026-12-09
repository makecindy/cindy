import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

export type LogUploadReason = 'manual' | 'crash-immediate' | 'crash-backfill';

export interface LogUploadSettingsPayload {
  targetConfigured: boolean;
  privacyConsentAccepted: boolean;
  crashAutoUploadEnabled: boolean;
  crashAutoUploadCustomized: boolean;
  manualUploadAvailable: boolean;
  manualUploadConsentRequired: boolean;
}

export interface LogUploadResult {
  uploadCode: string;
  recordCount: number;
}

export interface LogUploadPreviewRecord {
  ts: string;
  level: string;
  src: 'main' | 'proxy';
  scope: string;
  msg: string;
}

export interface LogUploadPreviewMeta {
  userId: string;
  deviceId: string;
  appVersion: string;
  region: CindyRegion;
  platform: string;
  arch: string;
  osVersion: string;
  uiLanguage: string;
}

export interface LogUploadPreviewStats {
  kept: number;
  droppedBySource: number;
  droppedByCap: number;
  lookbackDays: number;
  filesRead: number;
}

export interface LogUploadPreviewPayload {
  previewToken: string;
  generatedAtMs: number;
  meta: LogUploadPreviewMeta;
  stats: LogUploadPreviewStats;
  records: LogUploadPreviewRecord[];
}

export interface ManualLogUploadOptions {
  previewToken?: string;
}

export const LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL = 'log-upload:settings-change';

export const UPLOAD_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

export const UPLOAD_CODE_LENGTH = 8;

export function formatUploadCode(raw: string, region: CindyRegion): string {
  const grouped = raw.length <= 4 ? raw : `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return `${region.toUpperCase()}-${grouped}`;
}

export function isFormattedUploadCode(value: string): boolean {
  const pattern = new RegExp(
    `^(?:(?:CN|GLOBAL|DEV)-)?[${UPLOAD_CODE_ALPHABET}]{4}-[${UPLOAD_CODE_ALPHABET}]{${UPLOAD_CODE_LENGTH - 4}}$`,
  );
  return pattern.test(value);
}
