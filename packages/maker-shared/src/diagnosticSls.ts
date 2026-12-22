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
const OPTIONAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/;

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

export function encodeDiagnosticBatchForSls(
  batch: StructuredDiagnosticBatch,
  meta: DiagnosticSlsMeta,
): EncodedDiagnosticSlsBatch | null {
  const target = meta.target;
  if (!target || !isCindyRegion(meta.region) || target.region !== meta.region) return null;
  if (!SLS_NAME_RE.test(target.project) || !SLS_NAME_RE.test(target.logstore) || !SLS_ENDPOINT_HOST_RE.test(target.endpointHost)) {
    return null;
  }
  if (!isDiagnosticUploadCodeForRegion(meta.uploadCode, meta.region)) return null;
  if (!PLATFORM_RE.test(meta.platform)) return null;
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
