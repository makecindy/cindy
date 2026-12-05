/**
 * 客户端日志上报的 **electron 接线层** —— 本目录里唯一 import electron 的文件。
 *
 * 职责：
 *  - 把注入依赖（文件系统、时钟、fetch、授权读取、随机数）接到纯逻辑管道上；
 *  - 注册 `log-upload:*` IPC 与设置变更广播；
 *  - 接线三条自动路径：崩溃即时（`lifecycle.onFatalShutdown`）、启动补传、原生崩溃兜底
 *    （`startup-diagnostics.getPreviousRunReports`）。
 *
 * 时序约束（需求 §4.5）：
 *  - **不阻塞启动**：`scheduleStartupBackfill()` 由 bootstrap 在主窗口 `ready-to-show`
 *    之后延迟调用，采集本身是 async 流式读 + 定期让出事件循环。
 *  - **不拖慢退出**：崩溃即时路径只同步写一个 <400B 的标记文件，随后 fire-and-forget 发起
 *    上传；它注册在 `onFatalShutdown`（不是 `onQuit`），因此不占 disposer 超时预算。
 */

import { app, BrowserWindow, ipcMain } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import { LEGAL_TERMS_VERSION } from '../../shared/legalTermsVersion';
import {
  LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL,
  type LogUploadPreviewMeta,
  type LogUploadPreviewPayload,
  type LogUploadReason,
  type LogUploadResult,
  type LogUploadSettingsPayload,
} from '../../shared/logUpload';
import * as authManager from '../authManager';
import {
  isAnalyticsConsentRecordReadable,
  readAnalyticsConsentFromDisk,
  readAnalyticsSettings,
  refreshAnalyticsSettingsFromDisk,
} from '../analytics-settings-store';
import { isFatalShutdownReason, onFatalShutdown, onQuit } from '../lifecycle';
import { createLogger, getLogDir } from '../logger';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop';
import { getPreviousRunReports } from '../startup-diagnostics';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { collectLogsFromDisk } from './collectRuntime';
import {
  crashAtFromMarker,
  selectBackfillGrouping,
  shouldBackfillForReportKind,
} from './crashTriggers';
import type { ConsentGateDeps, GateVerdict } from './consentGate';
import { evaluateGate } from './consentGate';
import { sendLogs } from './logSink';
import { resolveLogUploadTarget } from './logUploadTarget';
import {
  clearCrashAutoUploadOverride,
  isCrashAutoUploadCustomized,
  isCrashAutoUploadEnabled,
  isLogUploadSettingsReadable,
  refreshLogUploadSettingsFromDisk,
  setCrashAutoUploadEnabled,
} from './logUploadSettingsStore';
import { PendingMarkerStore, type MarkerFs } from './pendingMarkers';
import type { CollectResult, LogUploadMeta, LogUploadTarget } from './types';
import { generateUploadCode } from './uploadCode';
import { runUpload, type UploadOutcome } from './uploadRunner';
import { activeOwnerScopeKey } from '../appSessionState';
import type { TraceReport } from '../performance-trace/report';
import { submitPerformanceReport } from '../performance-trace/upload';

const log = createLogger('log-upload');

/** 启动补传的延迟：让主窗口先出来、首帧的 IO 争用先过去。 */
const STARTUP_BACKFILL_DELAY_MS = 15_000;
/** 发送前预览快照在内存中的最长有效期（避免过久陈旧或占用内存）。 */
const MANUAL_PREVIEW_TTL_MS = 10 * 60 * 1000;

interface CachedManualPreview {
  token: string;
  createdAtMs: number;
  meta: LogUploadPreviewMeta;
  collected: CollectResult;
}

let ipcRegistered = false;
let markerStore: PendingMarkerStore | null = null;
/** 手动上传的并发闸：同一时刻只允许一次（采集会读几 MB，重入没有意义）。 */
let manualUploadInFlight = false;
let startupBackfillTimer: ReturnType<typeof setTimeout> | null = null;
/** 单槽内存快照：用户点「确认上传」时发送的正是刚才审阅过的脱敏记录，到期、退出或完成后即清。 */
let cachedManualPreview: CachedManualPreview | null = null;
let manualPreviewExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let manualPreviewGeneration = 0;

// ── 依赖装配 ────────────────────────────────────────────────────────────────

function markerDir(): string {
  return path.join(app.getPath('userData'), 'diagnostics', 'log-upload');
}

const markerFs: MarkerFs = {
  mkdirSync: (dir) => fs.mkdirSync(dir, { recursive: true }),
  readdirSync: (dir) => fs.readdirSync(dir),
  readFileSync: (file) => fs.readFileSync(file, 'utf-8'),
  writeFileSync: (file, data) => fs.writeFileSync(file, data),
  renameSync: (from, to) => fs.renameSync(from, to),
  unlinkSync: (file) => fs.unlinkSync(file),
  statMtimeMs: (file) => fs.statSync(file).mtimeMs,
};

function ensureMarkerStore(): PendingMarkerStore {
  if (!markerStore) {
    markerStore = new PendingMarkerStore({
      dir: markerDir(),
      fs: markerFs,
      now: () => Date.now(),
      pid: process.pid,
      appVersion: app.getVersion(),
      randomToken: () => crypto.randomBytes(6).toString('hex'),
      joinPath: (...parts) => path.join(...parts),
      warn: (message, err) => log.warn(message, err),
    });
  }
  return markerStore;
}

/**
 * 本构建的上报目标。值由打包期注入（见 `logUploadTarget.ts`），这里只做区域交叉校验后取用。
 *
 * 不再看 `app.isPackaged`：目标是打包脚本按构建区域注入的，dev server 与本地 `pnpm dev`
 * 根本拿不到注入值 ⇒ 天然关闭。开发者要联调时显式设 `XDT_LOG_UPLOAD_TARGET`（且其中的
 * region 必须与本构建区域一致），那是一次明确的动作，不是意外。
 */
function currentTarget(): LogUploadTarget | null {
  return resolveLogUploadTarget({ region: CURRENT_CINDY_REGION });
}

/**
 * 授权闸的依赖。`refreshFromDisk` 同时刷两份 store —— 同意事实在 analytics 那份，
 * 崩溃开关在本功能自己那份，两者都可能被另一个实例改过。
 */
const gateDeps: ConsentGateDeps = {
  isTargetConfigured: () => currentTarget() !== null,
  refreshFromDisk: () => {
    refreshAnalyticsSettingsFromDisk();
    refreshLogUploadSettingsFromDisk();
  },
  // ⚠️ 读不出来必须**抛**,不能返回 false(2026-08-04 review P2)。
  // 两个 store 都基于 createOverrideSettingsFile,它读到坏 JSON 会吞掉异常并返回默认值
  // ——于是「文件损坏」和「用户明确没同意 / 明确关掉开关」在返回值上完全一样。闸把前者
  // 判成「明确拒绝」的后果是 runUpload 走 denied 分支**清空待补传标记**:一次设置文件
  // 读取故障就永久丢掉一个崩溃现场。抛出来才能让闸判 `unknown`(不传、也不清、留给下次启动)。
  readPrivacyConsentAccepted: () => {
    if (!isAnalyticsConsentRecordReadable()) {
      throw new Error('analytics settings record is present but unreadable');
    }
    return readAnalyticsSettings().privacyConsentAccepted;
  },
  readCrashAutoUploadEnabled: () => {
    if (!isLogUploadSettingsReadable()) {
      throw new Error('log-upload settings record is present but unreadable');
    }
    return isCrashAutoUploadEnabled();
  },
};

function manualConsentPath(): string {
  // Separate from crash overrides so another instance can change those without erasing the grant.
  return path.join(app.getPath('userData'), 'manual-log-upload-consent.json');
}

function parseManualConsent(content: string): boolean {
  const version: unknown = JSON.parse(content);
  if (typeof version !== 'string' || !version) throw new Error('invalid manual log upload consent');
  return version === LEGAL_TERMS_VERSION;
}

async function readManualConsent(): Promise<boolean | null> {
  try {
    return parseManualConsent(await fs.promises.readFile(manualConsentPath(), 'utf8'));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
  }
}

async function evaluateManualConsent(): Promise<GateVerdict> {
  if (!currentTarget()) return { kind: 'denied', reason: 'not-configured' };
  const globalConsent = await readAnalyticsConsentFromDisk();
  const consent = globalConsent === false ? await readManualConsent() : globalConsent;
  if (consent === null) return { kind: 'unknown' };
  return consent ? { kind: 'allowed' } : { kind: 'denied', reason: 'no-consent' };
}

async function persistManualConsent(version: string): Promise<void> {
  const file = manualConsentPath();
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temp, JSON.stringify(version), { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(temp, file);
  } catch (err) {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function buildMeta(args: {
  uploadCode: string;
  reason: LogUploadReason;
  crashToken?: string;
  crashAtMs?: number;
}): LogUploadMeta {
  const authState = authManager.getAuthState();
  return {
    uploadCode: args.uploadCode,
    userId: authState.user?.id ?? '',
    deviceId: authManager.getDeviceId(),
    appVersion: app.getVersion(),
    region: CURRENT_CINDY_REGION,
    platform: process.platform,
    arch: process.arch,
    osVersion: os.release(),
    uiLanguage: app.getLocale(),
    reason: args.reason,
    crashToken: args.crashToken,
    crashAtMs: args.crashAtMs,
  };
}

function buildPreviewMeta(): LogUploadPreviewMeta {
  const full = buildMeta({ uploadCode: '', reason: 'manual' });
  return {
    userId: full.userId,
    deviceId: full.deviceId,
    appVersion: full.appVersion,
    region: full.region,
    platform: full.platform,
    arch: full.arch,
    osVersion: full.osVersion,
    uiLanguage: full.uiLanguage,
  };
}

function clearCachedManualPreview(): void {
  cachedManualPreview = null;
  if (manualPreviewExpiryTimer) {
    clearTimeout(manualPreviewExpiryTimer);
    manualPreviewExpiryTimer = null;
  }
}

function setCachedManualPreview(snapshot: CachedManualPreview | null): void {
  clearCachedManualPreview();
  if (!snapshot) return;
  cachedManualPreview = snapshot;
  const timer = setTimeout(() => {
    if (cachedManualPreview?.token === snapshot.token) {
      cachedManualPreview = null;
    }
    if (manualPreviewExpiryTimer === timer) {
      manualPreviewExpiryTimer = null;
    }
  }, MANUAL_PREVIEW_TTL_MS);
  timer.unref?.();
  manualPreviewExpiryTimer = timer;
}

function getValidManualPreview(token: string): CachedManualPreview | null {
  if (!cachedManualPreview) return null;
  if (Date.now() - cachedManualPreview.createdAtMs > MANUAL_PREVIEW_TTL_MS) {
    clearCachedManualPreview();
    return null;
  }
  if (cachedManualPreview.token !== token) return null;
  const currentUserId = authManager.getAuthState().user?.id ?? '';
  if (cachedManualPreview.meta.userId !== currentUserId) {
    clearCachedManualPreview();
    return null;
  }
  return cachedManualPreview;
}

function runnerDeps(evaluateManualConsent?: () => Promise<GateVerdict>) {
  return {
    gate: gateDeps,
    evaluateManualConsent,
    resolveTarget: currentTarget,
    collect: (request: { reason: LogUploadReason; anchors: number[] }) =>
      collectLogsFromDisk(request),
    send: (
      target: LogUploadTarget,
      meta: LogUploadMeta,
      records: Parameters<typeof sendLogs>[3],
      options?: Parameters<typeof sendLogs>[4],
    ) => sendLogs({ fetchImpl: outboundFetch }, target, meta, records, options),
    buildMeta,
    generateUploadCode: () => generateUploadCode((size) => crypto.randomBytes(size), CURRENT_CINDY_REGION),
    markers: ensureMarkerStore(),
    now: () => Date.now(),
    log: {
      info: (message: string, ...rest: unknown[]) => log.info(message, ...rest),
      warn: (message: string, ...rest: unknown[]) => log.warn(message, ...rest),
    },
  };
}

/** Explicit full-file performance upload. Files are selected by the recording controller,
 * redacted before compression, and sent separately from the ordinary log source allowlist. */
export async function uploadPerformanceTraceReport(
  report: TraceReport,
  note: string,
  artifacts: () => Promise<import('../performance-trace/artifacts').TraceArtifact[]>,
): Promise<void> {
  await submitPerformanceReport(
    {
      owner: activeOwnerScopeKey,
      gate: () => evaluateGate(gateDeps, 'manual'),
      target: currentTarget,
      meta: (uploadCode) => buildMeta({ uploadCode, reason: 'manual' }),
      fetch: outboundFetch,
      artifacts,
    },
    report,
    note,
  );
}

// ── 设置 payload 与广播 ─────────────────────────────────────────────────────

async function logUploadSettingsPayload(): Promise<LogUploadSettingsPayload> {
  const targetConfigured = currentTarget() !== null;
  const privacyConsentAccepted = readAnalyticsSettings().privacyConsentAccepted;
  const privacyConsent = targetConfigured && !privacyConsentAccepted
    ? await readAnalyticsConsentFromDisk()
    : null;
  const manualConsent = privacyConsent === false ? await readManualConsent() : null;
  return {
    targetConfigured,
    privacyConsentAccepted,
    crashAutoUploadEnabled: isCrashAutoUploadEnabled(),
    crashAutoUploadCustomized: isCrashAutoUploadCustomized(),
    manualUploadAvailable: targetConfigured &&
      (privacyConsentAccepted || privacyConsent === true || manualConsent === true),
    manualUploadConsentRequired: manualConsent === false,
  };
}

function broadcastSettingsChange(payload: LogUploadSettingsPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, payload);
    } catch (err) {
      log.warn(`broadcast '${LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL}' failed (non-fatal)`, err);
    }
  }
}

// ── 三条自动路径 ────────────────────────────────────────────────────────────

/**
 * 崩溃即时：`lifecycle` 判定为致命 shutdown 的那一刻。
 *
 * 先**同步**写标记（进程可能马上就没了），再 fire-and-forget 发起一次尽最大努力的上传。
 * 即时上传拿不到崩溃后的收尾日志，所以**成功也不清标记**——完整现场靠下次启动补传
 * （需求 §4.1）。这里刻意不认领任何标记，`claimed` 传空数组即表达了这一点。
 */
function handleFatalShutdown(reason: string): void {
  try {
    const target = currentTarget();
    if (!target) return; // 功能整体关闭:不写标记、不发字节
    // 授权判定要现读盘(用户可能刚在另一个实例里关掉)。denied 时连标记都不写。
    const verdict = evaluateGate(gateDeps, 'crash-immediate');
    if (verdict.kind === 'denied') {
      // 明确拒绝 ⇒ 顺手清掉存量标记(授权已关闭,不得在下次启动补传)。
      ensureMarkerStore().clearAll();
      return;
    }
    const crashAtMs = Date.now();
    // unknown(读不出授权)也要写标记:把最终判定留给下次启动的可靠读取。
    const marker = ensureMarkerStore().write('crash', crashAtMs);
    if (verdict.kind !== 'allowed') return;
    log.warn(`fatal shutdown (${reason}) — attempting immediate log upload (best effort)`);
    // 不 await:退出链不等它,进程没了就没了。
    void runUpload(runnerDeps(), {
      reason: 'crash-immediate',
      anchors: [crashAtMs],
      claimed: [],
      crashToken: marker?.token,
      crashAtMs,
    }).catch(() => undefined);
  } catch (err) {
    // 崩溃处理链上绝不能抛第二个异常。
    log.warn('fatal-shutdown log upload hook failed (non-fatal)', err);
  }
}

/**
 * 原生崩溃兜底：启动尸检判定上次运行「异常退出且无任何退出记录」时补写标记。
 *
 * segfault / 被系统 kill / 主线程 hang 这类崩溃 JS 层根本没机会反应，只有 run marker 的
 * 尸检能发现。补写的标记会被同一次启动的补传路径捡走。
 */
function backfillMarkersFromPostmortem(): void {
  const store = ensureMarkerStore();
  for (const report of getPreviousRunReports()) {
    if (!shouldBackfillForReportKind(report.kind)) continue;
    const crashAtMs = crashAtFromMarker(report.marker) ?? Date.now();
    const written = store.write('native-crash', crashAtMs);
    log.warn(
      `postmortem kind=${report.kind} → pending log-upload marker ` +
        `${written ? `token=${written.token}` : '(write failed)'} crashAt=${new Date(crashAtMs).toISOString()}`,
    );
  }
}

/**
 * 启动补传 —— **崩溃场景的主力**。崩溃当时的收尾日志此刻已完整落盘。
 *
 * 一次处理所有已认领的标记：窗口按最早一次未传崩溃放宽，裁剪以「离任一崩溃时刻最近」为准，
 * 所以多次未传崩溃能在同一次上报里都被覆盖（需求 §4.5）。
 */
async function runStartupBackfill(): Promise<void> {
  const store = ensureMarkerStore();
  const claimed = store.claimAll();
  if (claimed.length === 0) return;
  const anchors = claimed.map((c) => c.marker.crashAtMs);
  log.info(`startup log-upload backfill: ${claimed.length} pending crash marker(s)`);
  // 归组令牌与崩溃时刻都取**最早那次崩溃**的同一个标记(claimAll 按 readdir 顺序返回,
  // claimed[0] 不一定是最早那次——token 与 crashAtMs 取自不同标记会归错组,见 selectBackfillGrouping)。
  const grouping = selectBackfillGrouping(claimed);
  const outcome = await runUpload(runnerDeps(), {
    reason: 'crash-backfill',
    anchors,
    claimed,
    crashToken: grouping.crashToken,
    crashAtMs: grouping.crashAtMs,
  });
  log.info(`startup log-upload backfill outcome=${outcome.kind}`);
}

/** 由 bootstrap 在主窗口 ready-to-show 之后调用。幂等。 */
export function scheduleStartupBackfill(): void {
  if (startupBackfillTimer) return;
  startupBackfillTimer = setTimeout(() => {
    startupBackfillTimer = null;
    // 尸检补标记排在补传之前:同一次启动就能把原生崩溃的现场传上来。
    try {
      backfillMarkersFromPostmortem();
    } catch (err) {
      log.warn('postmortem marker backfill failed (non-fatal)', err);
    }
    void runStartupBackfill().catch((err) => {
      log.warn('startup log-upload backfill failed (non-fatal)', err);
    });
  }, STARTUP_BACKFILL_DELAY_MS);
  // 不阻止进程退出。
  startupBackfillTimer.unref?.();
}

// ── IPC ─────────────────────────────────────────────────────────────────────

/** outcome → IPC 错误码。renderer 据此给出可区分的本地化文案。 */
function throwForOutcome(outcome: UploadOutcome): never {
  switch (outcome.kind) {
    case 'skipped-not-configured':
      return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'log upload target is not configured');
    case 'skipped-no-consent':
    case 'skipped-consent-unknown':
      return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'privacy policy consent is required');
    case 'empty':
      return throwIpcError('LOG_UPLOAD_EMPTY', 'no uploadable log records were collected');
    case 'failed':
      return throwIpcError('LOG_UPLOAD_FAILED', `log upload failed with status ${outcome.status}`);
    default:
      return throwIpcError('LOG_UPLOAD_FAILED', `log upload failed (${outcome.kind})`);
  }
}

export function initLogUploadService(): void {
  if (ipcRegistered) {
    log.warn('initLogUploadService called twice, ignoring');
    return;
  }
  ipcRegistered = true;

  const target = currentTarget();
  log.info(
    `log upload ${target ? 'enabled' : 'DISABLED (no target configured for this build)'} ` +
      `region=${CURRENT_CINDY_REGION} packaged=${app.isPackaged === true}`,
  );

  // 崩溃即时路径。注册在 onFatalShutdown 而不是 onQuit:见 lifecycle.onFatalShutdown 注释。
  onFatalShutdown(handleFatalShutdown);

  ipcMain.handle('log-upload:settings-get', (event) => {
    assertTrustedAppRendererEvent(event);
    return logUploadSettingsPayload();
  });

  ipcMain.handle('log-upload:set-crash-auto', async (event, rawEnabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    // 非布尔一律当关闭处理(fail closed)。
    const enabled = rawEnabled === true;
    try {
      setCrashAutoUploadEnabled(enabled);
    } catch (err) {
      log.error('write log-upload setting failed', err);
      return throwIpcError('INTERNAL', 'failed to persist log upload settings');
    }
    // 关掉开关 ⇒ 立刻清掉待补传标记(需求 §4.3 末条:不得在下次启动补传)。
    if (!enabled) {
      const removed = ensureMarkerStore().clearAll();
      if (removed > 0) {
        log.info(`crash auto-upload disabled — cleared ${removed} pending marker(s)`);
      }
    }
    const payload = await logUploadSettingsPayload();
    broadcastSettingsChange(payload);
    return payload;
  });

  ipcMain.handle('log-upload:reset-crash-auto', async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      clearCrashAutoUploadOverride();
    } catch (err) {
      log.error('clear log-upload override failed', err);
      return throwIpcError('INTERNAL', 'failed to reset log upload settings');
    }
    // 恢复默认 = 回到默认关闭,同样要清标记(此刻自动上传已不再被授权)。
    if (!isCrashAutoUploadEnabled()) ensureMarkerStore().clearAll();
    const payload = await logUploadSettingsPayload();
    broadcastSettingsChange(payload);
    return payload;
  });

  ipcMain.handle('log-upload:accept-manual-consent', async (event, policyVersion: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (policyVersion !== LEGAL_TERMS_VERSION) {
      return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'current privacy policy consent is required');
    }
    const verdict = await evaluateManualConsent();
    if (verdict.kind === 'unknown') {
      return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'privacy consent could not be verified');
    }
    if (verdict.kind === 'denied') {
      if (verdict.reason === 'not-configured') {
        return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'log upload is unavailable');
      }
      try {
        await persistManualConsent(policyVersion);
      } catch (err) {
        log.error('write manual log upload consent failed', err);
        return throwIpcError('INTERNAL', 'failed to persist manual log upload consent');
      }
    }
    const payload = await logUploadSettingsPayload();
    broadcastSettingsChange(payload);
    return payload;
  });

  ipcMain.handle('log-upload:preview-manual', async (event): Promise<LogUploadPreviewPayload> => {
    assertTrustedAppRendererEvent(event);
    const generation = ++manualPreviewGeneration;
    const collected = await collectLogsFromDisk({ reason: 'manual', anchors: [] });
    const meta = buildPreviewMeta();
    const generatedAtMs = Date.now();
    const isLatest = generation === manualPreviewGeneration;
    const previewToken = isLatest && collected.records.length > 0 ? crypto.randomUUID() : '';
    if (isLatest) {
      setCachedManualPreview(
        previewToken.length > 0
          ? { token: previewToken, createdAtMs: generatedAtMs, meta, collected }
          : null,
      );
    }
    return {
      previewToken,
      generatedAtMs,
      meta,
      stats: {
        kept: collected.stats.kept ?? collected.records.length,
        droppedBySource: collected.stats.droppedBySource ?? 0,
        droppedByCap: collected.stats.droppedByCap ?? 0,
        lookbackDays: collected.stats.lookbackDays ?? 0,
        filesRead: collected.stats.filesRead ?? 0,
      },
      records: collected.records.map((r) => ({
        ts: r.ts,
        level: r.level,
        src: r.src,
        scope: r.scope,
        msg: r.msg,
      })),
    };
  });

  ipcMain.handle('log-upload:upload-now', async (event, rawOptions?: unknown): Promise<LogUploadResult> => {
    assertTrustedAppRendererEvent(event);
    if (manualUploadInFlight) {
      return throwIpcError('LOG_UPLOAD_BUSY', 'a log upload is already in progress');
    }
    const previewToken =
      rawOptions &&
      typeof rawOptions === 'object' &&
      'previewToken' in rawOptions &&
      typeof (rawOptions as { previewToken?: unknown }).previewToken === 'string'
        ? (rawOptions as { previewToken: string }).previewToken
        : undefined;

    manualUploadInFlight = true;
    try {
      if (previewToken !== undefined) {
        // 复用 runUpload 的授权闸与拒绝收尾（含明确撤权时清 pending markers、无目标/读取失败保留），
        // 获准后再在采集阶段校验快照，避免撤权漏清标记或用「预览过期」掩盖授权错误。
        let previewExpired = false;
        let resolvedSnapshot: CachedManualPreview | null = null;
        const deps = runnerDeps(evaluateManualConsent);
        const outcome = await runUpload(
          {
            ...deps,
            collect: async () => {
              const snapshot = getValidManualPreview(previewToken);
              if (!snapshot) {
                previewExpired = true;
                return {
                  records: [],
                  coveredAnchors: [],
                  stats: {
                    filesRead: 0,
                    kept: 0,
                    lookbackDays: 0,
                    bytesRead: 0,
                    linesScanned: 0,
                    droppedBySource: 0,
                    droppedByCap: 0,
                    filesSkippedLegacyFormat: 0,
                    mainFilesStoppedAtViolation: 0,
                  },
                };
              }
              resolvedSnapshot = snapshot;
              return snapshot.collected;
            },
            buildMeta: (args) => ({
              ...(resolvedSnapshot ? resolvedSnapshot.meta : buildPreviewMeta()),
              uploadCode: args.uploadCode,
              reason: args.reason,
              crashToken: args.crashToken,
              crashAtMs: args.crashAtMs,
            }),
          },
          {
            reason: 'manual',
            anchors: [],
            claimed: [],
          },
        );
        if (previewExpired) {
          return throwIpcError(
            'LOG_UPLOAD_PREVIEW_EXPIRED',
            'log upload preview has expired; refresh and review before uploading',
          );
        }
        if (outcome.kind !== 'uploaded') return throwForOutcome(outcome);
        if (cachedManualPreview?.token === previewToken) {
          clearCachedManualPreview();
        }
        return { uploadCode: outcome.uploadCode, recordCount: outcome.recordCount };
      }

      const outcome = await runUpload(runnerDeps(evaluateManualConsent), {
        reason: 'manual',
        anchors: [],
        claimed: [],
      });
      if (outcome.kind !== 'uploaded') return throwForOutcome(outcome);
      return { uploadCode: outcome.uploadCode, recordCount: outcome.recordCount };
    } finally {
      manualUploadInFlight = false;
    }
  });

  onQuit('log-upload', () => {
    ipcRegistered = false;
    clearCachedManualPreview();
    if (startupBackfillTimer) {
      clearTimeout(startupBackfillTimer);
      startupBackfillTimer = null;
    }
  });
}

export const __testing = {
  handleFatalShutdown,
  backfillMarkersFromPostmortem,
  runStartupBackfill,
  isFatalShutdownReason,
  hasCachedManualPreviewForTests(): boolean {
    return cachedManualPreview !== null;
  },
  resetForTests(): void {
    ipcRegistered = false;
    markerStore = null;
    manualUploadInFlight = false;
    clearCachedManualPreview();
    manualPreviewGeneration = 0;
    if (startupBackfillTimer) {
      clearTimeout(startupBackfillTimer);
      startupBackfillTimer = null;
    }
  },
};
