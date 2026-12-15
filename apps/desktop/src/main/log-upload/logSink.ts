import { BATCH_TIMEOUT_MS, MAX_BATCH_BYTES, MAX_LOGS_PER_BATCH } from './limits';
import type { LogUploadMeta, LogUploadTarget, UploadRecord } from './types';
import { requestErrorMessage } from '../requestErrorMessage';

export interface LogSinkDeps {
  fetchImpl(input: string, init?: RequestInit): Promise<Response>;
}

export type LogSinkResult =
  | { ok: true; batches: number; records: number }
  | { ok: false; batches: number; sentRecords: number; status: number; error?: string };

export interface SendLogsOptions {
  anchors?: readonly number[];
}

function toWireLog(record: UploadRecord, uploadCode: string): Record<string, string> {
  return {
    ts: record.ts,
    level: record.level,
    src: record.src,
    scope: record.scope,
    msg: record.msg,
    uploadCode,
  };
}

export function toWireTags(meta: LogUploadMeta): Record<string, string> {
  const tags: Record<string, string> = {
    uploadCode: meta.uploadCode,
    deviceId: meta.deviceId,
    appVersion: meta.appVersion,
    region: meta.region,
    platform: meta.platform,
    arch: meta.arch,
    osVersion: meta.osVersion,
    uiLanguage: meta.uiLanguage,
    reason: meta.reason,
  };
  if (meta.userId) tags.userId = meta.userId;
  if (meta.crashToken) tags.crashToken = meta.crashToken;
  if (meta.crashAtMs !== undefined) tags.crashAtMs = String(meta.crashAtMs);
  return tags;
}

export function buildTrackUrl(target: LogUploadTarget): string {
  return `https://${target.project}.${target.endpointHost}/logstores/${target.logstore}/track`;
}

const PER_RECORD_OVERHEAD_BYTES = 1;

const ENVELOPE_RESERVE_BYTES = 4 * 1024;

function minAnchorDistance(tsMs: number, anchors: readonly number[]): number {
  if (!Number.isFinite(tsMs)) return Number.POSITIVE_INFINITY;
  let best = Number.POSITIVE_INFINITY;
  for (const anchor of anchors) {
    const d = Math.abs(tsMs - anchor);
    if (d < best) best = d;
  }
  return best;
}

function resolvePriorityAnchors(meta: LogUploadMeta, options?: SendLogsOptions): number[] {
  if (options?.anchors) {
    const explicit = options.anchors.filter((a) => Number.isFinite(a));
    if (explicit.length > 0) return explicit;
  }
  if (meta.crashAtMs !== undefined && Number.isFinite(meta.crashAtMs)) {
    return [meta.crashAtMs];
  }
  return [];
}

export function splitBatches(
  records: readonly UploadRecord[],
  uploadCode: string,
  anchors?: readonly number[],
): Array<Array<Record<string, string>>> {
  const validAnchors = anchors ? anchors.filter((a) => Number.isFinite(a)) : [];
  const prioritize = validAnchors.length > 0;
  const budget = MAX_BATCH_BYTES - ENVELOPE_RESERVE_BYTES;

  const entries = records.map((record, index) => {
    const log = toWireLog(record, uploadCode);
    return {
      index,
      log,
      bytes: Buffer.byteLength(JSON.stringify(log), 'utf8') + PER_RECORD_OVERHEAD_BYTES,
      distance: prioritize ? minAnchorDistance(Date.parse(record.ts), validAnchors) : 0,
    };
  });

  if (prioritize) {
    entries.sort((a, b) => (a.distance !== b.distance ? a.distance - b.distance : a.index - b.index));
  }

  const batches: Array<Array<Record<string, string>>> = [];
  let current: typeof entries = [];
  let currentBytes = 0;

  const flush = (): void => {
    if (current.length === 0) return;
    if (prioritize) {
      current.sort((a, b) => a.index - b.index);
    }
    batches.push(current.map((entry) => entry.log));
    current = [];
    currentBytes = 0;
  };

  for (const entry of entries) {
    const wouldExceed =
      current.length >= MAX_LOGS_PER_BATCH ||
      (current.length > 0 && currentBytes + entry.bytes > budget);
    if (wouldExceed) {
      flush();
    }
    current.push(entry);
    currentBytes += entry.bytes;
  }
  flush();
  return batches;
}

async function postBatch(
  deps: LogSinkDeps,
  url: string,
  body: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BATCH_TIMEOUT_MS);
  try {
    const res = await deps.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-log-apiversion': '0.6.0',
        'x-log-bodyrawsize': String(Buffer.byteLength(body, 'utf8')),
      },
      body,
      signal: controller.signal,
    });
    return { ok: res.status >= 200 && res.status < 300, status: res.status };
  } catch (error) {
    return { ok: false, status: 0, error: requestErrorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendLogs(
  deps: LogSinkDeps,
  target: LogUploadTarget,
  meta: LogUploadMeta,
  records: readonly UploadRecord[],
  options?: SendLogsOptions,
): Promise<LogSinkResult> {
  const url = buildTrackUrl(target);
  const tags = toWireTags(meta);
  const priorityAnchors = resolvePriorityAnchors(meta, options);
  const batches = splitBatches(records, meta.uploadCode, priorityAnchors);
  let sentRecords = 0;
  for (let i = 0; i < batches.length; i += 1) {
    const body = JSON.stringify({
      __topic__: 'cindy-client-log',
      __source__: `${meta.platform}-${meta.arch}`,
      __tags__: tags,
      __logs__: batches[i],
    });
    const res = await postBatch(deps, url, body);
    if (!res.ok) {
      return { ok: false, batches: i, sentRecords, status: res.status,
        ...(res.error !== undefined ? { error: res.error } : {}) };
    }
    sentRecords += batches[i].length;
  }
  return { ok: true, batches: batches.length, records: sentRecords };
}

export const __testing = { toWireLog, ENVELOPE_RESERVE_BYTES, PER_RECORD_OVERHEAD_BYTES };
