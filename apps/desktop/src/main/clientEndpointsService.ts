import fs from 'node:fs';
import path from 'node:path';
import { getInstanceConfig } from './instance-runtime/config.js';

import { app, clipboard, dialog, ipcMain, net, netLog } from 'electron';

import {
  getBundledEndpointManifest,
  resolveClientEndpointsStrict,
  classifyEndpointManifestFailure,
  type ResilientEndpointResult,
  type EndpointManifestSource,
  type ClientEndpointKey,
  type ClientEndpointMap,
  type ClientEndpointRegion,
  type ParseClientEndpointManifestResult,
  type RealmManifestBaseUrls,
} from '@cindy/maker-shared/client-endpoints';

import {
  createDefaultProbes,
  formatEndpointFetchDiagnosis,
  probeEndpointFetch,
  withDeadline,
} from './endpointFetchDiagnostics';
import {
  findBootstrapHostOutsideTrustedDomains,
  REGION_ENDPOINT_DOMAIN,
} from './endpointManifestCache';
import {
  buildEndpointManifestDialogContent,
  type EndpointManifestDialogCopyStatus,
  type EndpointManifestDialogAction,
  type EndpointManifestDialogChoice,
  type EndpointManifestDialogLocale,
  type EndpointManifestFailureKind,
} from './endpointManifestDialogCopy';
import { resolveDesktopEndpointManifest } from './endpointManifestLoader';
import { createLogger, getLogDir } from './logger';
import { isUnattendedCloudGuest } from './unattendedCloudGuest';
import { ENDPOINT_MANIFEST_BASE_URL, ENDPOINT_MANIFEST_PEER_BASE_URL } from '../shared/endpoints';
import { resolvePreferredSystemLocale } from '../shared/locale';
import {
  captureCindyVersionOriginEndpoints,
  getCindyVersionEndpointOverride,
} from './cindy-make/versionRuntimeIdentity.js';

const log = createLogger('clientEndpoints');

const MANIFEST_FILE_NAME = 'endpoint.json';
const BUILD_VARIANT = import.meta.env.VITE_CINDY_AUTH_REGION;
const BUILD_AUTH_REGION: ClientEndpointRegion = BUILD_VARIANT === 'global' ? 'global' : 'cn';
const DEFAULT_REALM_MANIFEST_BASE_URLS: RealmManifestBaseUrls =
  BUILD_AUTH_REGION === 'global'
    ? {
        cn: ENDPOINT_MANIFEST_PEER_BASE_URL,
        global: ENDPOINT_MANIFEST_BASE_URL,
      }
    : {
        cn: ENDPOINT_MANIFEST_BASE_URL,
        global: ENDPOINT_MANIFEST_PEER_BASE_URL,
      };
const ATTEMPT_TIMEOUT_MS = 15_000;

const AUTO_RETRY_DELAYS_MS: readonly number[] = [800, 2400];

const UNATTENDED_RETRY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];

const DIAGNOSIS_TOTAL_BUDGET_MS = 15_000;

export const CLIENT_ENDPOINTS_SYNC_CHANNEL = 'client-endpoints:get-sync';

export type EndpointSource = { kind: 'cdn' } | { kind: 'file'; filePath: string };

export interface ResolveEndpointSourceInput {
  isPackaged: boolean;
  env: {
    XDT_ENDPOINTS_CDN?: string;
    XDT_ENDPOINT_MANIFEST_FILE?: string;
  };
  repoRoot: string;
}

export function resolveEndpointSource(input: ResolveEndpointSourceInput): EndpointSource {
  const instance = getInstanceConfig();
  if (instance) return { kind: 'file', filePath: instance.endpointFile };
  if (input.isPackaged) return { kind: 'cdn' };
  if (input.env.XDT_ENDPOINTS_CDN === '1') return { kind: 'cdn' };
  const override = input.env.XDT_ENDPOINT_MANIFEST_FILE?.trim();
  const filePath = override
    ? path.resolve(input.repoRoot, override)
    : path.join(input.repoRoot, 'config', MANIFEST_FILE_NAME);
  return { kind: 'file', filePath };
}

export type ManifestFetchResult =
  | { ok: true; text: string }
  | { ok: false; detail: string; raw?: string };

function normalizeDetail(detail: string): string {
  return detail.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function describeFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = /\b(ERR_[A-Z0-9_]+)\b/.exec(message)?.[1];
  return normalizeDetail(code ?? message);
}

function rawFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const errno = err as NodeJS.ErrnoException | null;
  const extras = [errno?.code, errno?.syscall].filter(Boolean).join(' ');
  return normalizeDetail(extras ? `${message} (${extras})` : message);
}

function fetchFailedReason(detail: string): string {
  const normalized = normalizeDetail(detail);
  return normalized ? `fetch-failed:${normalized}` : 'fetch-failed';
}

function fetchTextViaNet(url: string, timeoutMs: number): Promise<ManifestFetchResult> {
  return new Promise((resolve) => {
    try {
      const request = net.request(url);
      let body = '';
      let settled = false;
      const finish = (
        value: ManifestFetchResult,
        timeoutToClear?: ReturnType<typeof setTimeout>,
      ) => {
        if (settled) return;
        settled = true;
        if (timeoutToClear !== undefined) clearTimeout(timeoutToClear);
        if (!value.ok) {
          log.warn(
            'fetch failed (%s%s) for %s',
            value.detail,
            value.raw && value.raw !== value.detail ? ` | ${value.raw}` : '',
            url,
          );
        }
        resolve(value);
      };
      const timeout = setTimeout(() => {
        request.abort();
        finish({ ok: false, detail: `timeout-${timeoutMs}ms` });
      }, timeoutMs);

      request.on('response', (response) => {
        response.on('error', (err) =>
          finish({ ok: false, detail: describeFetchError(err), raw: rawFetchError(err) }, timeout),
        );
        if (response.statusCode !== 200) {
          finish({ ok: false, detail: `http-${response.statusCode}` }, timeout);
          request.abort();
          return;
        }
        response.on('data', (chunk) => {
          body += chunk.toString();
        });
        response.on('end', () => finish({ ok: true, text: body }, timeout));
      });
      request.on('error', (err) =>
        finish({ ok: false, detail: describeFetchError(err), raw: rawFetchError(err) }, timeout),
      );
      request.end();
    } catch (err) {
      resolve({ ok: false, detail: describeFetchError(err), raw: rawFetchError(err) });
    }
  });
}

function fetchManifestViaCdn(timeoutMs: number): Promise<ManifestFetchResult> {
  if (!ENDPOINT_MANIFEST_BASE_URL) {
    log.error('ENDPOINT_MANIFEST_BASE_URL is empty (build misconfiguration)');
    return Promise.resolve({ ok: false, detail: 'missing-manifest-base-url' });
  }
  return fetchTextViaNet(
    `${ENDPOINT_MANIFEST_BASE_URL}/${MANIFEST_FILE_NAME}?t=${Date.now()}`,
    timeoutMs,
  );
}

function readManifestFromFile(filePath: string): ManifestFetchResult {
  try {
    return { ok: true, text: fs.readFileSync(filePath, 'utf8') };
  } catch (err) {
    log.warn('failed to read local endpoint manifest %s: %s', filePath, String(err));
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { ok: false, detail: code ?? describeFetchError(err) };
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPermanentHttpStatus(status: number): boolean {
  return classifyEndpointManifestFailure(`fetch-failed:http-${status}`) === 'config';
}

export function classifyManifestFailure(reason: string): EndpointManifestFailureKind {
  return classifyEndpointManifestFailure(reason);
}

export interface ManifestPromptContext {
  reason: string;
  kind: EndpointManifestFailureKind;
  diagnosis: string | null;
  logPath: string | null;
  offlineSavedAt: string | null;
}

export interface OfflineManifestCandidate {
  parsed: Extract<ParseClientEndpointManifestResult, { ok: true }>;
  savedAt: string;
}

type ManifestPromptResult = EndpointManifestDialogChoice | 'recovery-started';

export interface BlockingResolveDeps {
  fetchManifest(timeoutMs: number): Promise<ManifestFetchResult>;
  resolveManifest?(): Promise<ResilientEndpointResult>;
  promptRetry(context: ManifestPromptContext): ManifestPromptResult | Promise<ManifestPromptResult>;
  exitApp(): void;
  timeoutMs?: number;
  allowHttp?: boolean;
  expectedRegionWhenPresent?: ClientEndpointRegion;
  autoRetryDelaysMs?: readonly number[];
  sleep?(ms: number): Promise<void>;
  classifyFailure?(reason: string): EndpointManifestFailureKind;
  diagnose?(reason: string): Promise<{ summary: string | null; logPath: string | null }>;
  diagnosisBudgetMs?: number;
  loadOfflineManifest?(): OfflineManifestCandidate | null;
  offlineFallbackMode?: 'prompt' | 'automatic';
  onResolved?(
    manifest: Extract<ParseClientEndpointManifestResult, { ok: true }>,
    source: EndpointManifestSource,
    rawText?: string,
  ): void;
}

export async function resolveClientEndpointsBlocking(
  deps: BlockingResolveDeps,
): Promise<ClientEndpointMap | null> {
  const timeoutMs = deps.timeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const options = deps.allowHttp ? { allowHttp: true } : undefined;
  const retryDelays = deps.autoRetryDelaysMs ?? AUTO_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? defaultSleep;

  for (;;) {
    let reason = 'fetch-failed';
    for (let attempt = 0; ; attempt += 1) {
      if (deps.resolveManifest) {
        const result = await deps.resolveManifest();
        if (result.ok) {
          deps.onResolved?.(result.parsed, result.source, result.text);
          return result.parsed.endpoints;
        }
        reason = result.reason;
        break;
      }
      let fetched: ManifestFetchResult;
      try {
        fetched = await deps.fetchManifest(timeoutMs);
      } catch (err) {
        fetched = { ok: false, detail: describeFetchError(err), raw: rawFetchError(err) };
      }

      if (fetched.ok) {
        const parsed = resolveClientEndpointsStrict(fetched.text, options);
        if (parsed.ok) {
          if (
            deps.expectedRegionWhenPresent &&
            parsed.region !== null &&
            parsed.region !== deps.expectedRegionWhenPresent
          ) {
            reason = `region-mismatch:${deps.expectedRegionWhenPresent}:${parsed.region}`;
            break;
          }
          deps.onResolved?.(parsed, 'network', fetched.text);
          return parsed.endpoints;
        }
        reason = parsed.reason;
        break;
      }

      reason = fetchFailedReason(fetched.detail);
      if (fetched.detail === 'missing-manifest-base-url') break;
      const httpStatus = /^http-(\d+)$/.exec(fetched.detail)?.[1];
      if (httpStatus && isPermanentHttpStatus(Number(httpStatus))) break;
      const delay = retryDelays[attempt];
      if (delay === undefined) break;
      log.warn(
        'manifest fetch failed (%s); auto-retry %d/%d in %dms',
        reason,
        attempt + 1,
        retryDelays.length,
        delay,
      );
      await sleep(delay);
    }

    const kind = (deps.classifyFailure ?? classifyManifestFailure)(reason);
    let offline: OfflineManifestCandidate | null = null;
    if (kind === 'network' && deps.loadOfflineManifest) {
      try {
        offline = deps.loadOfflineManifest();
      } catch (err) {
        log.debug('offline endpoint manifest unavailable: %s', String(err));
      }
    }

    if (kind === 'network' && offline && deps.offlineFallbackMode === 'automatic') {
      log.warn(
        'starting with cached endpoint manifest automatically after network failure (savedAt=%s, reason=%s)',
        offline.savedAt,
        reason,
      );
      deps.onResolved?.(offline.parsed, 'cache');
      return offline.parsed.endpoints;
    }

    let diagnosis: string | null = null;
    let logPath: string | null = null;
    if (kind === 'network' && deps.diagnose) {
      try {
        const report = await withDeadline(
          deps.diagnose(reason),
          deps.diagnosisBudgetMs ?? DIAGNOSIS_TOTAL_BUDGET_MS,
          'diagnosis',
        );
        diagnosis = report.summary;
        logPath = report.logPath;
      } catch (err) {
        log.debug('manifest fetch diagnosis failed: %s', String(err));
      }
    }

    log.warn(
      'client endpoints manifest unavailable (%s, kind=%s, diagnosis=%s, logPath=%s, offline=%s), prompting user',
      reason,
      kind,
      diagnosis ?? 'n/a',
      logPath ?? 'n/a',
      offline ? 'available' : 'none',
    );
    const choice = await deps.promptRetry({
      reason,
      kind,
      diagnosis,
      logPath,
      offlineSavedAt: offline?.savedAt ?? null,
    });
    if (choice === 'recovery-started') return null;
    if (choice === 'exit') {
      deps.exitApp();
      return null;
    }
    if (choice === 'offline' && offline) {
      log.warn(
        'starting with cached endpoint manifest (savedAt=%s) after user confirmation',
        offline.savedAt,
      );
      deps.onResolved?.(offline.parsed, 'cache');
      return offline.parsed.endpoints;
    }
  }
}

interface StartupRecovery {
  isBetaRecoveryAvailable(): boolean;
  launchStartupBetaRecovery(): Promise<boolean>;
}

function canRecoverStable(recovery?: StartupRecovery): boolean {
  try {
    return recovery?.isBetaRecoveryAvailable() ?? false;
  } catch {
    log.warn('Startup recovery unavailable');
    return false;
  }
}

export async function promptRetryDialog(
  context: ManifestPromptContext,
  sourceLabel: string,
  locale: EndpointManifestDialogLocale,
  recovery?: StartupRecovery,
): Promise<ManifestPromptResult> {
  let copyStatus: EndpointManifestDialogCopyStatus = 'idle';
  for (;;) {
    const content = buildEndpointManifestDialogContent({
      locale,
      kind: context.kind,
      reason: context.reason,
      source: sourceLabel,
      diagnosis: context.diagnosis,
      logPath: context.logPath,
      copyStatus,
      recoveryAvailable: canRecoverStable(recovery),
      offlineSavedAt: context.offlineSavedAt,
    });
    const clicked = dialog.showMessageBoxSync({
      type: 'warning',
      title: 'Cindy',
      message: content.message,
      detail: content.detail,
      buttons: content.buttons,
      defaultId: content.defaultId,
      cancelId: content.cancelId,
      noLink: true,
    });
    const action: EndpointManifestDialogAction = content.choices[clicked] ?? 'exit';
    if (action === 'recover-stable') {
      try {
        if (await recovery?.launchStartupBetaRecovery()) return 'recovery-started';
      } catch {
        recovery = undefined;
        log.warn('Startup recovery handoff failed');
      }
      continue;
    }
    if (action !== 'copy-diagnostics') return action;
    try {
      clipboard.writeText(content.diagnosticsText);
      copyStatus = 'success';
      log.info('copied endpoint manifest diagnostics (reason=%s)', context.reason);
    } catch (err) {
      copyStatus = 'failed';
      log.warn(
        'failed to copy endpoint manifest diagnostics (reason=%s): %s',
        context.reason,
        String(err),
      );
    }
  }
}

export function createUnattendedManifestRetry(
  sleep: (ms: number) => Promise<void> = defaultSleep,
): (context: ManifestPromptContext) => Promise<ManifestPromptResult> {
  let round = 0;
  return async (context) => {
    const delay = UNATTENDED_RETRY_DELAYS_MS[Math.min(round, UNATTENDED_RETRY_DELAYS_MS.length - 1)];
    round += 1;
    log.warn('unattended cloud computer retries the endpoint manifest in %dms (reason=%s)', delay, context.reason);
    await sleep(delay);
    return 'retry';
  };
}

let resolvedEndpoints: ClientEndpointMap | null = null;
let resolvedRegion: ClientEndpointRegion | null = null;
let crossRealmOrgLoginEnabled = BUILD_VARIANT !== 'dev';
let realmManifestBaseUrls: RealmManifestBaseUrls = DEFAULT_REALM_MANIFEST_BASE_URLS;
let activeSessionRealm: ClientEndpointRegion | null = null;
const realmEndpointCache = new Map<ClientEndpointRegion, ClientEndpointMap>();
let startedFromCachedManifest = false;

const BUILD_SCOPED_ENDPOINT_KEYS = new Set<ClientEndpointKey>([
  'websiteUrl',
  'cdnBaseUrl',
  'mobileUpdateBaseUrl',
]);

function resolveDialogLocale(): EndpointManifestDialogLocale {
  const langs = app.getPreferredSystemLanguages();
  return resolvePreferredSystemLocale(langs.length > 0 ? langs : [app.getLocale()]);
}

const ENDPOINT_NETLOG_PREFIX = 'endpoint-netlog';
const ENDPOINT_NETLOG_FILE_NAME = 'capture.json';
const DIAGNOSIS_ATTEMPT_TIMEOUT_MS = 5_000;
const NETLOG_STEP_TIMEOUT_MS = 3_000;
const NETLOG_STOP_ATTEMPTS = 2;
const NETLOG_BACKGROUND_STOP_SCHEDULE_MS: readonly number[] = [
  5_000, 5_000, 5_000, 5_000, 5_000, 5_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000,
];
const NETLOG_BACKGROUND_STOP_LONG_DELAY_MS = 300_000;

export interface PreparedNetLogCapture {
  file: string;
  dirDev: number;
  dirIno: number;
}

function isLogDirSafeForCapture(dir: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;
  const getuid = process.getuid?.bind(process);
  if (!getuid) return true;
  if (stat.uid !== getuid()) return false;
  return (stat.mode & 0o022) === 0;
}

export function prepareEndpointNetLogFile(logDir: string | null): PreparedNetLogCapture | null {
  const dir = logDir?.trim();
  if (!dir) return null;
  if (!isLogDirSafeForCapture(dir)) {
    log.debug('netlog capture skipped: log directory is not private (%s)', dir);
    return null;
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(ENDPOINT_NETLOG_PREFIX)) continue;
      try {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      } catch {
      }
    }
  } catch {
  }
  try {
    const captureDir = fs.mkdtempSync(path.join(dir, `${ENDPOINT_NETLOG_PREFIX}-`));
    const stat = fs.lstatSync(captureDir);
    return {
      file: path.join(captureDir, ENDPOINT_NETLOG_FILE_NAME),
      dirDev: stat.dev,
      dirIno: stat.ino,
    };
  } catch {
    return null;
  }
}

export function verifyEndpointNetLogCapture(capture: PreparedNetLogCapture): boolean {
  try {
    const dirStat = fs.lstatSync(path.dirname(capture.file));
    if (!dirStat.isDirectory()) return false;
    if (
      capture.dirIno &&
      dirStat.ino &&
      (dirStat.ino !== capture.dirIno || dirStat.dev !== capture.dirDev)
    ) {
      return false;
    }
    return fs.lstatSync(capture.file).isFile();
  } catch {
    return false;
  }
}

export interface NetLogLike {
  startLogging(file: string, options: { captureMode: 'default' }): Promise<void>;
  stopLogging(): Promise<unknown>;
  readonly currentlyLogging?: boolean;
}

export async function captureNetLogAround(
  netLogApi: NetLogLike,
  file: string,
  runWhileRecording: () => Promise<unknown>,
  stepTimeoutMs: number,
): Promise<string | null> {
  let stopped = false;
  let stopping = false;
  let backgroundStopScheduled = false;

  const tryStop = async (label: string): Promise<boolean> => {
    if (netLogApi.currentlyLogging === false) {
      stopped = true;
      return true;
    }
    try {
      await withDeadline(netLogApi.stopLogging(), stepTimeoutMs, 'netlog-stop');
      stopped = true;
      return true;
    } catch (err) {
      log.debug('netlog stopLogging did not settle (%s): %s', label, String(err));
      return false;
    }
  };

  const scheduleBackgroundStop = (): void => {
    if (stopped || backgroundStopScheduled) return;
    backgroundStopScheduled = true;
    let attempt = 0;
    const delayFor = (nextAttempt: number): number =>
      NETLOG_BACKGROUND_STOP_SCHEDULE_MS[nextAttempt] ?? NETLOG_BACKGROUND_STOP_LONG_DELAY_MS;
    const tick = (): void => {
      if (stopped) return;
      attempt += 1;
      void tryStop(`background attempt ${attempt}`).then((ok) => {
        if (ok) {
          log.debug('netlog capture stopped by background retry (attempt %d)', attempt);
          return;
        }
        if (attempt === NETLOG_BACKGROUND_STOP_SCHEDULE_MS.length) {
          log.warn(
            'netlog capture still running after %d background stop attempts; keeping a slow retry alive',
            attempt,
          );
        }
        arm();
      });
    };
    const arm = (): void => {
      const timer = setTimeout(tick, delayFor(attempt));
      timer.unref?.();
    };
    arm();
  };

  const stopOnce = async (): Promise<void> => {
    if (stopped || stopping) return;
    stopping = true;
    try {
      for (let attempt = 0; attempt < NETLOG_STOP_ATTEMPTS; attempt += 1) {
        if (await tryStop(`attempt ${attempt + 1}/${NETLOG_STOP_ATTEMPTS}`)) return;
      }
      log.warn(
        'netlog capture still running after foreground stop attempts; retrying in background',
      );
      scheduleBackgroundStop();
    } finally {
      stopping = false;
    }
  };

  const startPromise = netLogApi.startLogging(file, { captureMode: 'default' });
  try {
    await withDeadline(startPromise, stepTimeoutMs, 'netlog-start');
  } catch (err) {
    void startPromise.then(
      () => stopOnce(),
      () => {
      },
    );
    log.debug('netlog capture failed: %s', String(err));
    return null;
  }

  try {
    await runWhileRecording();
  } finally {
    await stopOnce();
  }
  return file;
}

async function captureEndpointNetLog(): Promise<string | null> {
  try {
    const capture = prepareEndpointNetLogFile(getLogDirSafe());
    if (!capture) {
      log.debug('netlog capture skipped: log directory unavailable or not private');
      return null;
    }
    const file = await captureNetLogAround(
      netLog,
      capture.file,
      () => fetchManifestViaCdn(DIAGNOSIS_ATTEMPT_TIMEOUT_MS),
      NETLOG_STEP_TIMEOUT_MS,
    );
    if (file && !verifyEndpointNetLogCapture(capture)) {
      log.warn('netlog capture discarded: capture directory changed during handoff');
      return null;
    }
    return file;
  } catch (err) {
    log.debug('netlog capture failed: %s', String(err));
    return null;
  }
}

async function diagnoseCdnManifestFetch(
  manifestUrl: string,
): Promise<{ summary: string | null; logPath: string | null }> {
  const [summary, netLogPath] = await Promise.all([
    probeEndpointFetch(manifestUrl, createDefaultProbes())
      .then((report) => {
        const line = formatEndpointFetchDiagnosis(report);
        log.warn('endpoint manifest fetch diagnosis: %s (%s)', line, manifestUrl);
        return line;
      })
      .catch((err: unknown) => {
        log.debug('endpoint fetch probe failed: %s', String(err));
        return null;
      }),
    captureEndpointNetLog(),
  ]);
  return { summary, logPath: netLogPath ?? getLogDirSafe() };
}

function getLogDirSafe(): string | null {
  try {
    return getLogDir().trim() || null;
  } catch {
    return null;
  }
}

export async function initClientEndpoints(recovery?: StartupRecovery): Promise<boolean> {
  const versionSnapshot = getCindyVersionEndpointOverride();
  const source: EndpointSource = versionSnapshot
    ? { kind: 'file', filePath: 'Cindy Make' }
    : resolveEndpointSource({
        isPackaged: app.isPackaged,
        env: {
          XDT_ENDPOINTS_CDN: process.env.XDT_ENDPOINTS_CDN,
          XDT_ENDPOINT_MANIFEST_FILE: process.env.XDT_ENDPOINT_MANIFEST_FILE,
        },
        repoRoot: path.resolve(app.getAppPath(), '..', '..'),
      });
  const manifestUrl = `${ENDPOINT_MANIFEST_BASE_URL}/${MANIFEST_FILE_NAME}`;
  const sourceLabel = source.kind === 'cdn' ? manifestUrl : source.filePath;
  const dialogLocale = resolveDialogLocale();
  const knownRegionDomains = Object.values(REGION_ENDPOINT_DOMAIN);
  const untrustedBootstrap = findBootstrapHostOutsideTrustedDomains(
    [ENDPOINT_MANIFEST_BASE_URL, ENDPOINT_MANIFEST_PEER_BASE_URL],
    knownRegionDomains,
  );
  if (untrustedBootstrap) {
    log.error(
      'bootstrap host %s is outside REGION_ENDPOINT_DOMAIN [%s]; offline start will be unavailable until the list is updated',
      untrustedBootstrap,
      knownRegionDomains.join(', '),
    );
  }
  const resolvedManifestBox: {
    value: Extract<ParseClientEndpointManifestResult, { ok: true }> | null;
    fromCache: boolean;
  } = { value: null, fromCache: false };
  const endpoints = await resolveClientEndpointsBlocking({
    fetchManifest: versionSnapshot
      ? () => Promise.resolve({ ok: true as const, text: versionSnapshot.manifestText })
      : source.kind === 'cdn'
        ? fetchManifestViaCdn
        : () => Promise.resolve(readManifestFromFile(source.filePath)),
    resolveManifest:
      source.kind === 'cdn'
        ? () =>
            resolveDesktopEndpointManifest(
              app.getPath('userData'),
              BUILD_AUTH_REGION,
              ENDPOINT_MANIFEST_BASE_URL,
              (url, timeoutMs) => fetchTextViaNet(`${url}?t=${Date.now()}`, timeoutMs),
            )
        : undefined,
    promptRetry: source.kind === 'cdn' && isUnattendedCloudGuest()
      ? createUnattendedManifestRetry()
      : (context) => promptRetryDialog(context, sourceLabel, dialogLocale, recovery),
    exitApp: () => app.exit(1),
    allowHttp: source.kind === 'file',
    expectedRegionWhenPresent: BUILD_AUTH_REGION,
    autoRetryDelaysMs: source.kind === 'cdn' ? undefined : [],
    classifyFailure: source.kind === 'cdn' ? undefined : () => 'config',
    diagnose: source.kind === 'cdn' ? () => diagnoseCdnManifestFetch(manifestUrl) : undefined,
    onResolved: (manifest, origin) => {
      resolvedManifestBox.value = manifest;
      resolvedManifestBox.fromCache = origin === 'cache' || origin === 'bundled';
      log.info('endpoint discovery source=%s region=%s', origin, BUILD_AUTH_REGION);
    },
  });
  if (endpoints === null) return false;
  const resolvedManifest = resolvedManifestBox.value;
  startedFromCachedManifest = resolvedManifestBox.fromCache;
  resolvedEndpoints = endpoints;
  resolvedRegion = resolvedManifest?.region ?? null;
  activeSessionRealm = resolvedRegion ?? BUILD_AUTH_REGION;
  realmEndpointCache.clear();
  const pinLocalEndpointsToAllRealms =
    versionSnapshot?.local === true ||
    (!app.isPackaged && process.env.XDT_DESKTOP_DEV_MODE === 'local' && source.kind === 'file');
  captureCindyVersionOriginEndpoints(
    source.kind === 'file'
      ? {
          manifestText: JSON.stringify({
            schemaVersion: 1,
            region: resolvedRegion ?? BUILD_AUTH_REGION,
            ...endpoints,
          }),
          local: pinLocalEndpointsToAllRealms,
        }
      : undefined,
  );
  if (pinLocalEndpointsToAllRealms) {
    realmEndpointCache.set('cn', endpoints);
    realmEndpointCache.set('global', endpoints);
  } else {
    realmEndpointCache.set(activeSessionRealm, endpoints);
  }
  log.info(
    'resolved from %s (%s): auth=%s cdn=%s',
    startedFromCachedManifest
      ? 'cached manifest (offline fallback)'
      : source.kind === 'cdn'
        ? 'remote manifest'
        : 'local manifest file',
    sourceLabel,
    endpoints.authApiBaseUrl,
    endpoints.cdnBaseUrl,
  );
  return true;
}

export function isUsingCachedClientEndpoints(): boolean {
  return startedFromCachedManifest;
}

function runtimeEndpoint(endpoints: ClientEndpointMap, key: ClientEndpointKey, region: ClientEndpointRegion): string {
  const local = app.isPackaged ? undefined : key === 'webhookApiBaseUrl'
    ? (region === 'cn' ? process.env.XDT_WEBHOOK_CN_LOCAL_URL : process.env.XDT_WEBHOOK_GLOBAL_LOCAL_URL)?.trim()
    : key === 'deviceLinkApiBaseUrl'
      ? (region === 'cn'
        ? process.env.XDT_DEVICE_LINK_CN_LOCAL_URL ?? process.env.XDT_DEVICE_LINK_LOCAL_URL
        : process.env.XDT_DEVICE_LINK_GLOBAL_LOCAL_URL)?.trim()
      : undefined;
  if (!local) return endpoints[key];
  let url: URL;
  try {
    url = new URL(local);
  } catch {
    throw new Error('Development endpoint override requires a loopback HTTP(S) URL with an explicit port');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash
  ) {
    throw new Error('Development endpoint override requires a loopback HTTP(S) URL with an explicit port');
  }
  return url.origin;
}

export function getClientEndpoint(key: ClientEndpointKey): string {
  if (resolvedEndpoints === null) {
    throw new Error(
      `client endpoints not initialized (getClientEndpoint('${key}') called before initClientEndpoints)`,
    );
  }
  if (BUILD_SCOPED_ENDPOINT_KEYS.has(key) || activeSessionRealm === null) {
    return runtimeEndpoint(resolvedEndpoints, key, resolvedRegion ?? BUILD_AUTH_REGION);
  }
  const sessionEndpoints = realmEndpointCache.get(activeSessionRealm);
  if (!sessionEndpoints) {
    throw new Error(`client endpoints for active realm '${activeSessionRealm}' not loaded`);
  }
  return runtimeEndpoint(sessionEndpoints, key, activeSessionRealm);
}

export function getBuildClientEndpoint(key: ClientEndpointKey): string {
  if (resolvedEndpoints === null) {
    throw new Error('client endpoints not initialized');
  }
  return resolvedEndpoints[key];
}

export function getClientEndpointRealmConfig(): {
  buildRegion: ClientEndpointRegion;
  crossRealmOrgLoginEnabled: boolean;
  realmManifestBaseUrls: RealmManifestBaseUrls;
} {
  if (resolvedEndpoints === null) {
    throw new Error('client endpoints not initialized');
  }
  return {
    buildRegion: BUILD_AUTH_REGION,
    crossRealmOrgLoginEnabled,
    realmManifestBaseUrls,
  };
}

export async function loadClientEndpointsForRealm(
  region: ClientEndpointRegion,
  cacheMode: 'read-write' | 'read-only' = 'read-write',
): Promise<ClientEndpointMap> {
  const cached = realmEndpointCache.get(region);
  if (cached) return cached;
  const baseUrl = realmManifestBaseUrls[region];
  if (!baseUrl) {
    throw new Error('realm-manifest-url-unavailable');
  }
  const result = await resolveDesktopEndpointManifest(
    app.getPath('userData'),
    region,
    baseUrl,
    (url, timeoutMs) => fetchTextViaNet(`${url}?t=${Date.now()}`, timeoutMs),
    cacheMode,
  );
  if (!result.ok) throw new Error(result.reason);
  log.info('realm endpoint discovery source=%s region=%s', result.source, region);
  if (cacheMode === 'read-write') realmEndpointCache.set(region, result.parsed.endpoints);
  return result.parsed.endpoints;
}

export function getClientEndpointForRealm(
  region: ClientEndpointRegion,
  key: ClientEndpointKey,
): string {
  if (BUILD_SCOPED_ENDPOINT_KEYS.has(key)) return getBuildClientEndpoint(key);
  const endpoints = realmEndpointCache.get(region);
  if (!endpoints) {
    throw new Error(`client endpoints for realm '${region}' not loaded`);
  }
  return runtimeEndpoint(endpoints, key, region);
}

export function isCloudInstanceServiceConfigured(): boolean {
  return (['cn', 'global'] as const).some((region) => {
    const loaded = realmEndpointCache.get(region);
    if (loaded) return loaded.cloudInstanceApiBaseUrl !== '';
    if (resolvedEndpoints === null || !crossRealmOrgLoginEnabled) return false;
    const bundled = resolveClientEndpointsStrict(
      getBundledEndpointManifest(region, `${realmManifestBaseUrls[region]}/${MANIFEST_FILE_NAME}`),
    );
    return bundled.ok && bundled.endpoints.cloudInstanceApiBaseUrl !== '';
  });
}

export function activateClientEndpointRealm(region: ClientEndpointRegion): void {
  if (!realmEndpointCache.has(region)) {
    throw new Error(`client endpoints for realm '${region}' not loaded`);
  }
  activeSessionRealm = region;
}

export function resetClientEndpointRealm(): void {
  activeSessionRealm = resolvedRegion ?? BUILD_AUTH_REGION;
}

export function getResolvedClientEndpoints(): ClientEndpointMap {
  if (resolvedEndpoints === null) {
    throw new Error('client endpoints not initialized');
  }
  return { ...resolvedEndpoints };
}

export function registerClientEndpointsIpc(): void {
  ipcMain.on(CLIENT_ENDPOINTS_SYNC_CHANNEL, (event) => {
    event.returnValue = getResolvedClientEndpoints();
  });
}

export interface ResetClientEndpointsForTestOptions {
  buildRegion?: ClientEndpointRegion;
  realmEndpoints?: Partial<Record<ClientEndpointRegion, ClientEndpointMap>>;
  crossRealmOrgLoginEnabled?: boolean;
  realmManifestBaseUrls?: RealmManifestBaseUrls | null;
}

export function resetClientEndpointsForTest(
  resolved?: ClientEndpointMap,
  options?: ResetClientEndpointsForTestOptions,
): void {
  resolvedEndpoints = resolved ?? null;
  resolvedRegion = resolved ? (options?.buildRegion ?? null) : null;
  startedFromCachedManifest = false;
  crossRealmOrgLoginEnabled = options?.crossRealmOrgLoginEnabled ?? BUILD_VARIANT !== 'dev';
  realmManifestBaseUrls = options?.realmManifestBaseUrls ?? DEFAULT_REALM_MANIFEST_BASE_URLS;
  activeSessionRealm = resolvedRegion;
  realmEndpointCache.clear();
  if (resolved) {
    if (resolvedRegion) {
      realmEndpointCache.set(resolvedRegion, resolved);
    } else {
      realmEndpointCache.set('cn', resolved);
      realmEndpointCache.set('global', resolved);
    }
  }
  for (const region of ['cn', 'global'] as const) {
    const endpoints = options?.realmEndpoints?.[region];
    if (endpoints) realmEndpointCache.set(region, endpoints);
  }
}
