import type { CindyRegion } from './brandIdentity.js';
import { utf8ByteLength } from './diagnosticEventSchema.js';
import type { StructuredDiagnosticBatch } from './diagnosticReporter.js';

export const DIAGNOSTIC_EVENTS_SLS_TOPIC = 'cindy-diag-event';
export const DIAGNOSTIC_EVENTS_SLS_SCOPE = 'structured-diagnostics';
export const MAX_SLS_DIAGNOSTIC_BODY_BYTES = 128 * 1024;
export const DIAGNOSTIC_UPLOAD_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const DIAGNOSTIC_UPLOAD_CODE_LENGTH = 8;

const SLS_REGIONS: readonly CindyRegion[] = ['cn', 'global', 'dev'];
const SLS_ENDPOINT_HOST_RE = /^[a-z0-9][a-z0-9-]*\.log\.aliyuncs\.com$/;
const SLS_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const PLATFORM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ARCH_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const OUTCOME_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const OUTCOME_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const OPTIONAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/;

export type OutcomeDiagnosticCategory = 'update-result' | 'host-switch-result';
export type OutcomeDiagnosticStage = 'download' | 'verify' | 'replace' | 'launch' | 'switch' | 'rollback';
export type OutcomeDiagnosticStatus = 'ok' | 'failed';

const OUTCOME_CATEGORIES = new Set<string>(['update-result', 'host-switch-result']);
const OUTCOME_STAGES = new Set<string>(['download', 'verify', 'replace', 'launch', 'switch', 'rollback']);
const OUTCOME_STATUSES = new Set<string>(['ok', 'failed']);
const OUTCOME_LEVELS = new Set<string>(['info', 'error']);

export interface OutcomeDiagnosticEvent {
  ts: number;
  level: 'info' | 'error';
  category: OutcomeDiagnosticCategory;
  code: string;
  stage: OutcomeDiagnosticStage;
  status: OutcomeDiagnosticStatus;
  arch: string;
  targetVersion?: string;
}

export interface OutcomeDiagnosticSlsMeta {
  target: SlsUploadTarget;
  uploadCode: string;
  region: string;
  platform: string;
  appVersion: string;
  arch: string;
  deviceId?: string | null;
}

export interface EncodedOutcomeDiagnosticSlsBatch {
  url: string;
  body: string;
  byteLength: number;
  uploadCode: string;
  headers: Record<string, string>;
}

export function sanitizeOutcomeVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48) return undefined;
  return OUTCOME_VERSION_RE.test(trimmed) ? trimmed : undefined;
}

export interface SlsUploadTarget {
  region: CindyRegion;
  project: string;
  logstore: string;
  endpointHost: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCindyRegion(value: unknown): value is CindyRegion {
  return typeof value === 'string' && (SLS_REGIONS as readonly string[]).includes(value);
}

export function parseSlsUploadTarget(raw: string, expectedRegion: string): SlsUploadTarget | null {
  if (typeof raw !== 'string' || !raw.trim() || !isCindyRegion(expectedRegion)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    !isNonEmptyString(record.region)
    || !isNonEmptyString(record.project)
    || !isNonEmptyString(record.logstore)
    || !isNonEmptyString(record.endpointHost)
  ) {
    return null;
  }
  const region = record.region.trim();
  if (region !== expectedRegion) return null;
  const project = record.project.trim();
  const logstore = record.logstore.trim();
  const endpointHost = record.endpointHost.trim();
  if (!SLS_NAME_RE.test(project) || !SLS_NAME_RE.test(logstore) || !SLS_ENDPOINT_HOST_RE.test(endpointHost)) return null;
  return { region: expectedRegion, project, logstore, endpointHost };
}

export function buildSlsTrackUrl(target: SlsUploadTarget): string {
  return `https://${target.project}.${target.endpointHost}/logstores/${target.logstore}/track`;
}

export function generateDiagnosticUploadCode(
  randomBytes: (size: number) => Uint8Array,
  region: CindyRegion,
): string | null {
  const alphabet = DIAGNOSTIC_UPLOAD_CODE_ALPHABET;
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  let code = '';
  for (let attempt = 0; code.length < DIAGNOSTIC_UPLOAD_CODE_LENGTH && attempt < 32; attempt += 1) {
    for (const byte of randomBytes(DIAGNOSTIC_UPLOAD_CODE_LENGTH * 2)) {
      if (byte >= limit) continue;
      code += alphabet[byte % alphabet.length];
      if (code.length === DIAGNOSTIC_UPLOAD_CODE_LENGTH) break;
    }
  }
  if (code.length !== DIAGNOSTIC_UPLOAD_CODE_LENGTH) return null;
  return `${region.toUpperCase()}-${code.slice(0, 4)}-${code.slice(4)}`;
}

export function isDiagnosticUploadCodeForRegion(value: string, region: CindyRegion): boolean {
  const alphabet = DIAGNOSTIC_UPLOAD_CODE_ALPHABET;
  return new RegExp(`^${region.toUpperCase()}-[${alphabet}]{4}-[${alphabet}]{4}$`).test(value);
}

export interface DiagnosticSlsMeta {
  target: SlsUploadTarget;
  uploadCode: string;
  region: string;
  platform: string;
  appVersion: string;
  osVersion: string;
  deviceId?: string | null;
  userId?: string | null;
}

export interface EncodedDiagnosticSlsBatch {
  url: string;
  body: string;
  byteLength: number;
  batchId: string;
  headers: Record<string, string>;
}

function safeTag(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[^\u0020-\u007e\u00a0-\uffff]/g, ' ').trim().slice(0, maxChars);
}

function optionalId(value: unknown): string | undefined {
  return typeof value === 'string' && OPTIONAL_ID_RE.test(value) ? value : undefined;
}

function validateSlsEnvelope(
  target: SlsUploadTarget | undefined,
  region: string,
  uploadCode: string,
  platform: string,
): target is SlsUploadTarget {
  if (!target || !isCindyRegion(region) || target.region !== region) return false;
  if (!SLS_NAME_RE.test(target.project) || !SLS_NAME_RE.test(target.logstore) || !SLS_ENDPOINT_HOST_RE.test(target.endpointHost)) {
    return false;
  }
  if (!isDiagnosticUploadCodeForRegion(uploadCode, region)) return false;
  if (!PLATFORM_RE.test(platform)) return false;
  return true;
}

export function encodeDiagnosticBatchForSls(
  batch: StructuredDiagnosticBatch,
  meta: DiagnosticSlsMeta,
): EncodedDiagnosticSlsBatch | null {
  const target = meta.target;
  if (!validateSlsEnvelope(target, meta.region, meta.uploadCode, meta.platform)) return null;
  if (!Array.isArray(batch.events) || batch.events.length === 0) return null;
  const batchId = safeTag(batch.batchId, 64);
  if (!batchId) return null;
  const tags: Record<string, string> = {
    uploadCode: meta.uploadCode,
    region: meta.region,
    platform: meta.platform,
    appVersion: safeTag(meta.appVersion, 80),
    osVersion: safeTag(meta.osVersion, 80),
    buildVersion: safeTag(batch.buildVersion, 80),
    clientSessionId: safeTag(batch.clientSessionId, 64),
    reason: safeTag(batch.reason, 16),
    batchId,
  };
  const locale = batch.context?.locale;
  if (typeof locale === 'string' && LOCALE_RE.test(locale)) tags.locale = locale;
  const deviceId = optionalId(meta.deviceId);
  if (deviceId) tags.deviceId = deviceId;
  const userId = optionalId(meta.userId);
  if (userId) tags.userId = userId;
  if (batch.context?.platform) tags.platformMeta = JSON.stringify(batch.context.platform).slice(0, 1024);
  const logs = batch.events.map((event) => {
    const repeat = event.meta?.repeatCount;
    return {
      ts: new Date(event.ts).toISOString(),
      level: event.level,
      category: event.category,
      code: event.code ?? '',
      route: event.route ?? '',
      peerId: event.peerId ?? '',
      repeatCount: String(typeof repeat === 'number' && Number.isFinite(repeat) ? repeat : 1),
      src: meta.platform,
      scope: DIAGNOSTIC_EVENTS_SLS_SCOPE,
      msg: JSON.stringify(event),
      uploadCode: meta.uploadCode,
      batchId,
    };
  });
  const body = JSON.stringify({
    __topic__: DIAGNOSTIC_EVENTS_SLS_TOPIC,
    __source__: meta.platform,
    __tags__: tags,
    __logs__: logs,
  });
  const byteLength = utf8ByteLength(body);
  if (byteLength > MAX_SLS_DIAGNOSTIC_BODY_BYTES) return null;
  return {
    url: buildSlsTrackUrl(target),
    body,
    byteLength,
    batchId,
    headers: {
      'Content-Type': 'application/json',
      'x-log-apiversion': '0.6.0',
      'x-log-bodyrawsize': String(byteLength),
    },
  };
}

export function encodeOutcomeDiagnosticBatchForSls(
  events: readonly OutcomeDiagnosticEvent[],
  meta: OutcomeDiagnosticSlsMeta,
): EncodedOutcomeDiagnosticSlsBatch | null {
  const target = meta.target;
  if (!validateSlsEnvelope(target, meta.region, meta.uploadCode, meta.platform)) return null;
  if (!Array.isArray(events) || events.length === 0) return null;
  const appVersion = sanitizeOutcomeVersion(meta.appVersion);
  if (!appVersion) return null;
  if (typeof meta.arch !== 'string' || !ARCH_RE.test(meta.arch)) return null;

  const tags: Record<string, string> = {
    uploadCode: meta.uploadCode,
    region: meta.region,
    platform: meta.platform,
    arch: meta.arch,
    appVersion,
  };
  const deviceId = optionalId(meta.deviceId);
  if (deviceId) tags.deviceId = deviceId;

  const logs: Array<Record<string, string>> = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') return null;
    if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) return null;
    if (!OUTCOME_LEVELS.has(event.level)) return null;
    if (!OUTCOME_CATEGORIES.has(event.category)) return null;
    if (typeof event.code !== 'string' || !OUTCOME_CODE_RE.test(event.code)) return null;
    if (!OUTCOME_STAGES.has(event.stage)) return null;
    if (!OUTCOME_STATUSES.has(event.status)) return null;
    if (typeof event.arch !== 'string' || !ARCH_RE.test(event.arch)) return null;

    let targetVersion: string | undefined;
    if (event.targetVersion !== undefined) {
      targetVersion = sanitizeOutcomeVersion(event.targetVersion);
      if (!targetVersion) return null;
    }

    const isoTs = new Date(event.ts).toISOString();
    const cleanPayload: Record<string, string> = {
      ts: isoTs,
      level: event.level,
      category: event.category,
      code: event.code,
      stage: event.stage,
      status: event.status,
      arch: event.arch,
      ...(targetVersion ? { targetVersion } : {}),
    };
    logs.push({
      ts: isoTs,
      level: event.level,
      category: event.category,
      code: event.code,
      src: meta.platform,
      scope: DIAGNOSTIC_EVENTS_SLS_SCOPE,
      uploadCode: meta.uploadCode,
      msg: JSON.stringify(cleanPayload),
    });
  }

  const body = JSON.stringify({
    __topic__: DIAGNOSTIC_EVENTS_SLS_TOPIC,
    __source__: meta.platform,
    __tags__: tags,
    __logs__: logs,
  });
  const byteLength = utf8ByteLength(body);
  if (byteLength > MAX_SLS_DIAGNOSTIC_BODY_BYTES) return null;
  return {
    url: buildSlsTrackUrl(target),
    body,
    byteLength,
    uploadCode: meta.uploadCode,
    headers: {
      'Content-Type': 'application/json',
      'x-log-apiversion': '0.6.0',
      'x-log-bodyrawsize': String(byteLength),
    },
  };
}
