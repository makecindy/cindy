import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

export type LogUploadReason = 'manual' | 'crash-immediate' | 'crash-backfill';

export type AutoDiagnosticsDefaultSource = 'stable' | 'beta' | 'canary' | 'prerelease';

export const AUTO_DIAGNOSTICS_DEFAULT_SOURCES: readonly AutoDiagnosticsDefaultSource[] = [
  'stable',
  'beta',
  'canary',
  'prerelease',
];

export interface LogUploadSettingsPayload {
  targetConfigured: boolean;
  privacyConsentAccepted: boolean;
  crashSettingsReadable?: boolean;
  crashAutoUploadEnabled: boolean;
  crashAutoUploadCustomized: boolean;
  autoDiagnosticsDefaultEnabled: boolean;
  autoDiagnosticsDefaultSource: AutoDiagnosticsDefaultSource;
  manualUploadAvailable: boolean;
  manualUploadConsentRequired: boolean;
}

export type StructuredDiagnosticsLevel = 'info' | 'warn' | 'error';

export type RendererStructuredDiagnosticCategory =
  | 'runtime-error'
  | 'unhandled-rejection'
  | 'react-error'
  | 'sync-error'
  | 'transport-issue'
  | 'media-error';

export const RENDERER_STRUCTURED_DIAGNOSTIC_CATEGORIES: readonly RendererStructuredDiagnosticCategory[] = [
  'runtime-error',
  'unhandled-rejection',
  'react-error',
  'sync-error',
  'transport-issue',
  'media-error',
];

export type StructuredDiagnosticMetaInput = Record<string, string | number | boolean | null>;

export interface RendererStructuredDiagnosticInput {
  level: StructuredDiagnosticsLevel;
  category: RendererStructuredDiagnosticCategory;
  code?: string;
  message?: string;
  stack?: string;
  route?: string;
  meta?: StructuredDiagnosticMetaInput;
}

export interface StructuredDiagnosticsStatusPayload {
  targetConfigured: boolean;
  enabled: boolean;
  pendingCount: number;
  uploading: boolean;
  lastUploadedAt: number | null;
  lastBatchId: string | null;
  lastError: string | null;
}

export interface StructuredDiagnosticPreviewEvent {
  ts: number;
  level: StructuredDiagnosticsLevel;
  category: string;
  code: string | null;
  message: string;
  route: string | null;
  repeatCount: number;
  delivery: 'pending' | 'sent';
  meta: StructuredDiagnosticMetaInput;
  stack?: string | null;
  peerId?: string | null;
}

export interface StructuredDiagnosticsPreviewPayload {
  enabled: boolean;
  topic: string;
  events: StructuredDiagnosticPreviewEvent[];
}

export type StructuredDiagnosticsReceipt =
  | { state: 'sent'; batchId: string }
  | { state: 'queued' }
  | { state: 'unavailable' };

export interface CrashSummaryUploadResult {
  uploadCode: string;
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

export const STRUCTURED_DIAGNOSTICS_STATUS_CHANGE_CHANNEL = 'log-upload:diagnostics-status-change';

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
