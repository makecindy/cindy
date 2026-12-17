import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import type { LogUploadReason } from '../../shared/logUpload';

export interface LogUploadTarget {
  project: string;
  logstore: string;
  endpointHost: string;
}

export interface UploadRecord {
  ts: string;
  level: string;
  src: 'main' | 'proxy';
  scope: string;
  msg: string;
}

export interface ParsedRecord extends UploadRecord {
  tsMs: number;
}

export interface CollectStats {
  filesRead: number;
  bytesRead: number;
  linesScanned: number;
  kept: number;
  droppedBySource: number;
  droppedByCap: number;
  filesSkippedLegacyFormat: number;
  mainFilesStoppedAtViolation: number;
  lookbackDays: number;
}

export interface CollectResult {
  records: UploadRecord[];
  stats: CollectStats;
  coveredAnchors: number[];
}

export interface LogUploadMeta {
  uploadCode: string;
  userId: string;
  deviceId: string;
  appVersion: string;
  region: CindyRegion;
  platform: string;
  arch: string;
  osVersion: string;
  uiLanguage: string;
  reason: LogUploadReason;
  crashToken?: string;
  crashAtMs?: number;
}
