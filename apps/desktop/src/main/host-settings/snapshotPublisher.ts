import { randomUUID } from 'node:crypto';
import { retryAfterDelayMs } from './retryAfter.js';
import { scheduleUnrefDeadline } from '../utils/scheduleDeadline';

import {
  SETTINGS_SNAPSHOT_FRESHNESS_MS,
  SETTINGS_SNAPSHOT_MIN_WRITE_INTERVAL_MS,
  SETTINGS_SNAPSHOT_PUBLISH_INTERVAL_MS,
  settingsSnapshotDomainsSchema,
  settingsSnapshotAnyReportSchema,
  validateSettingsSnapshotBudget,
  type SettingsSnapshotDomains,
  type SettingsSnapshotReceipt,
  type SettingsSnapshotAnyReport,
} from '../../shared/settingsSnapshot.js';
import {
  settingsSnapshotCapabilitiesSchema,
  type SettingsSnapshotReportV2,
} from '../../shared/settingsSnapshotV2.js';

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 4 * 1024;
const CHANGE_DEBOUNCE_MS = 750;
const CAPABILITIES_REFRESH_MS = 5 * 60_000;

export interface SnapshotPublishContext {
  scopeKey: string;
  baseUrl: string;
  accessToken: string;
}
export type SnapshotPublishResult =
  | { status: 'published'; receipt: SettingsSnapshotReceipt }
  | { status: 'conflict'; currentRevision: number }
  | { status: 'rateLimited'; retryAfterMs: number }
  | { status: 'unavailable' | 'invalid' };
export type SnapshotFetch = (url: string, init: RequestInit) => Promise<Response>;

export function settingsSnapshotPublishUrl(base: string): string | null {
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password
      || base.includes('?') || base.includes('#')) return null;
    let end = url.pathname.length;
    while (end > 0 && url.pathname.charCodeAt(end - 1) === 0x2f) end -= 1;
    url.pathname = `${url.pathname.slice(0, end)}/instances/self/settings-snapshot`;
    return url.href;
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function readResponseJson(response: Response): Promise<unknown> {
  const size = Number(response.headers.get('content-length'));
  if (Number.isFinite(size) && size > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function getSettingsSnapshotProtocol(
  fetcher: SnapshotFetch,
  context: SnapshotPublishContext,
  signal: AbortSignal,
  onRetryAfter?: (delayMs: number) => void,
): Promise<1 | 2 | null> {
  const publishUrl = settingsSnapshotPublishUrl(context.baseUrl);
  if (!publishUrl || !context.accessToken) return null;
  try {
    const response = await fetcher(`${publishUrl}/capabilities`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${context.accessToken}` },
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return 1;
    }
    if (response.status !== 200) {
      const delay = response.status === 429 || response.status === 503 ? retryAfterDelayMs(response) : null;
      await response.body?.cancel();
      if (delay !== null) onRetryAfter?.(delay);
      return null;
    }
    const parsed = settingsSnapshotCapabilitiesSchema.safeParse(await readResponseJson(response));
    if (!parsed.success) return null;
    return parsed.data.supportedVersions.some(version => version === 2) ? 2
      : parsed.data.supportedVersions.some(version => version === 1) ? 1 : null;
  } catch {
    return null;
  }
}

export async function postSettingsSnapshot(
  fetcher: SnapshotFetch,
  context: SnapshotPublishContext,
  report: SettingsSnapshotAnyReport,
  signal: AbortSignal,
): Promise<SnapshotPublishResult> {
  const url = settingsSnapshotPublishUrl(context.baseUrl);
  const parsedReport = settingsSnapshotAnyReportSchema.safeParse(report);
  if (!parsedReport.success || !url || !context.accessToken) return { status: 'invalid' };
  const body = JSON.stringify(parsedReport.data);
  if (!validateSettingsSnapshotBudget(parsedReport.data, Buffer.byteLength(body, 'utf8')).ok) {
    return { status: 'invalid' };
  }
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${context.accessToken}` },
      body,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal,
    });
    if (response.status === 429) {
      const delay = retryAfterDelayMs(response);
      await response.body?.cancel();
      return { status: 'rateLimited', retryAfterMs: delay === null
        ? SETTINGS_SNAPSHOT_PUBLISH_INTERVAL_MS
        : Math.max(SETTINGS_SNAPSHOT_MIN_WRITE_INTERVAL_MS, delay) };
    }
    if (response.status !== 200 && response.status !== 409) {
      await response.body?.cancel();
      return { status: 'unavailable' };
    }
    const parsed = object(await readResponseJson(response));
    if (response.status === 409) {
      const error = object(parsed?.error);
      if (error?.code === 'SETTINGS_SNAPSHOT_REVISION_CONFLICT'
        && integer(error.currentRevision) && error.currentRevision < Number.MAX_SAFE_INTEGER) {
        return { status: 'conflict', currentRevision: error.currentRevision };
      }
      return { status: 'unavailable' };
    }
    if (!parsed || Object.keys(parsed).some(key => !['revision', 'receivedAtMs', 'expiresAtMs'].includes(key))
      || !integer(parsed.revision) || parsed.revision <= report.baseRevision
      || !integer(parsed.receivedAtMs) || !integer(parsed.expiresAtMs)
      || parsed.expiresAtMs <= parsed.receivedAtMs
      || parsed.expiresAtMs - parsed.receivedAtMs > SETTINGS_SNAPSHOT_FRESHNESS_MS) {
      return { status: 'invalid' };
    }
    return { status: 'published', receipt: {
      revision: parsed.revision, receivedAtMs: parsed.receivedAtMs, expiresAtMs: parsed.expiresAtMs,
    } };
  } catch {
    return { status: 'unavailable' };
  }
}

export function createSettingsSnapshotPublisher(deps: {
  getContext: () => SnapshotPublishContext | null;
  readDomains: () => SettingsSnapshotDomains;
  readV2?: () => Pick<SettingsSnapshotReportV2, 'fields' | 'collections'>;
  fetch: SnapshotFetch;
  now?: () => number;
  random?: () => number;
  reportId?: () => string;
  onResult?: (status: SnapshotPublishResult['status']) => void;
}): { start: () => void; stop: () => void; requestPublish: () => void } {
  const now = deps.now ?? Date.now;
  let active = false;
  let running = false;
  let dirty = false;
  let generation = 0;
  let scope: Pick<SnapshotPublishContext, 'scopeKey' | 'baseUrl'> | null = null;
  let revision = 0;
  let nextAllowedAt = 0;
  let protocol: { version: 1 | 2; expiresAt: number } | null = null;
  let timer: (() => void) | undefined;
  let request: AbortController | null = null;

  function currentContext(): SnapshotPublishContext | null {
    try {
      const context = deps.getContext();
      return context && context.scopeKey && context.accessToken
        && settingsSnapshotPublishUrl(context.baseUrl) ? context : null;
    } catch {
      return null;
    }
  }
  function matches(context: SnapshotPublishContext | null): boolean {
    return context === null ? scope === null
      : scope?.scopeKey === context.scopeKey && scope.baseUrl === context.baseUrl;
  }
  function reconcile(context: SnapshotPublishContext | null): void {
    if (matches(context)) return;
    generation += 1;
    request?.abort();
    scope = context ? { scopeKey: context.scopeKey, baseUrl: context.baseUrl } : null;
    revision = 0;
    protocol = null;
    nextAllowedAt = 0;
    dirty = true;
  }
  function schedule(delay: number): void {
    if (!active || running) return;
    timer?.();
    const nowMs = now();
    timer = scheduleUnrefDeadline(() => { timer = undefined; void run(); }, nowMs + Math.max(0, delay, nextAllowedAt - nowMs), now);
  }
  async function run(): Promise<void> {
    if (!active || running) return;
    const context = currentContext();
    reconcile(context);
    if (!context) {
      dirty = false;
      schedule(SETTINGS_SNAPSHOT_PUBLISH_INTERVAL_MS);
      return;
    }
    running = true;
    dirty = false;
    const capturedGeneration = generation;
    const controller = new AbortController();
    request = controller;
    const deadline = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    deadline.unref?.();
    nextAllowedAt = now() + SETTINGS_SNAPSHOT_MIN_WRITE_INTERVAL_MS;
    let result: SnapshotPublishResult = { status: 'invalid' };
    try {
      const current = () => active && capturedGeneration === generation
        && matches(currentContext()) && !controller.signal.aborted;
      let version: 1 | 2 | null = 1;
      if (deps.readV2) {
        if (!protocol || protocol.expiresAt <= now()) {
          version = await getSettingsSnapshotProtocol(deps.fetch, context, controller.signal, (delayMs) => {
            nextAllowedAt = Math.max(nextAllowedAt, now() + delayMs);
          });
          if (!current()) return;
          protocol = version === null ? null : { version, expiresAt: now() + CAPABILITIES_REFRESH_MS };
        } else {
          version = protocol.version;
        }
      }
      let report: SettingsSnapshotAnyReport | null = null;
      if (version === 2 && deps.readV2) {
        const values = deps.readV2();
        report = {
          schemaVersion: 2, reportId: (deps.reportId ?? randomUUID)(), baseRevision: revision,
          capturedAtMs: now(), fields: values.fields, collections: values.collections,
        };
      } else if (version === 1) {
        const domains = settingsSnapshotDomainsSchema.safeParse(deps.readDomains());
        if (domains.success) report = {
          schemaVersion: 1, reportId: (deps.reportId ?? randomUUID)(), baseRevision: revision,
          capturedAtMs: now(), domains: domains.data,
        };
      } else {
        result = { status: 'unavailable' };
      }
      if (report && current()) {
        result = await postSettingsSnapshot(deps.fetch, context, report, controller.signal);
      }
      if (!current()) return;
      if (result.status === 'published') revision = result.receipt.revision;
      if (result.status === 'conflict') {
        revision = result.currentRevision;
        dirty = true;
      }
      if (result.status === 'rateLimited') nextAllowedAt = now() + result.retryAfterMs;
      try { deps.onResult?.(result.status); } catch { }
    } catch {
    } finally {
      clearTimeout(deadline);
      if (request === controller) request = null;
      running = false;
      const jitter = Math.max(0, Math.min(1, (deps.random ?? Math.random)())) * 6_000;
      schedule(dirty ? CHANGE_DEBOUNCE_MS : SETTINGS_SNAPSHOT_PUBLISH_INTERVAL_MS + jitter);
    }
  }
  function requestPublish(): void {
    if (!active) return;
    reconcile(currentContext());
    dirty = true;
    schedule(CHANGE_DEBOUNCE_MS);
  }
  return {
    start() {
      if (active) return;
      active = true;
      reconcile(currentContext());
      schedule(0);
    },
    stop() {
      active = false;
      generation += 1;
      timer?.();
      timer = undefined;
      request?.abort();
      scope = null;
      protocol = null;
      revision = 0;
    },
    requestPublish,
  };
}
