import fs from 'node:fs';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { app, BrowserWindow, powerMonitor } from 'electron';
import { asc } from 'drizzle-orm';

import '../../downloader/transport.desktop.js';
import { createLogger } from '../../logger.js';
import { isDbClientNotReadyError, tryGetDbClient } from '../../localDb/client/current.js';
import { botProfiles } from '../../localDb/schema.js';
import { isHostClientMode } from '../../host-client-mode.js';
import { focusMainWindow, getDeepLinkMainWindow, sendMainWindowMessage } from '../../deepLink.js';
import { companionHomes } from '../../companion-cloud/homes.js';
import { ensureBotCanonicalSession } from '../../maker-ipc/botCanonicalSessionEnsure.js';
import { isTrustedAppRendererWindow } from '../../security/trustedAppRenderer.js';
import { redact } from '../../log-upload/redact.js';
import { describeErrorChain } from '../../utils/errorChain.js';
import {
  hasVoiceConversationLease,
  isVoiceConversationSleeping,
} from '../../voice-conversation/lease.js';
import {
  getDefaultVoiceInputSettings,
  type VoiceInputSettings,
} from '../../../shared/voiceInputData.js';
import {
  defaultWakeWordPhrase,
  normalizeWakeWordPhrase,
  WAKE_WORD_THRESHOLDS,
} from '../../../shared/wakeWord.js';
import {
  WAKE_WORD_CHANNELS,
  type WakeWordDetection,
  type WakeWordStatus,
  type WakeWordTriggerError,
  type WakeWordTiming,
} from '../../../shared/wakeWordIpc.js';
import { WakeWordEngine } from './engine.js';
import { buildWakeWordKeywords, loadWakeWordLexicon } from './keywords.js';
import { ensureWakeWordModel } from './modelCore.js';

const log = createLogger('voice-wake-word');
const SUPPORTED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64']);
const REFRESH_DEBOUNCE_MS = 250;
const DB_NOT_READY_RETRY_MS = 2_000;
const CAPTURE_RETRY_MS = 2000;
const CAPTURE_RETRY_COOLDOWN_MS = 30_000;
const DETECTION_COOLDOWN_MS = 3000;
const MAX_AUDIO_BYTES = 32_000;
const MAX_DIAGNOSTIC_CHARS = 200;
const DIAGNOSTIC_PATH_RE =
  /(['"`]?)(?:\\\\|\b[A-Za-z]:[\\/]|(?<![A-Za-z0-9:])\/)[\s\S]*?(?= <- |$)/g;
const DIAGNOSTIC_FIELDS_RE =
  / \(([-\w]+(?:, [-\w]+){0,2})\)(?: \((-?\d{1,4})\))?(?=; | \[|\]?\s*$)/g;
const DIAGNOSTIC_CODES = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  'ERR_DLOPEN_FAILED',
  'MODULE_NOT_FOUND',
  'ERR_MODULE_NOT_FOUND',
  'AbortError',
  'InvalidStateError',
  'NotAllowedError',
  'NotFoundError',
  'NotReadableError',
  'NotSupportedError',
  'OverconstrainedError',
  'SecurityError',
]);

type WakeWordTarget = {
  bot: {
    id: string;
    name: string;
    kind: 'companion';
    avatar?: string | null;
    avatarColor?: string | null;
  };
  phrase: string;
};

type BotRow = {
  id: string;
  displayName: string;
  avatar: string;
  avatarColor: string;
  status: string;
  hiddenAt: number | null;
};

const INITIAL_STATUS: WakeWordStatus = {
  enabled: false,
  listening: false,
  epoch: 0,
  supported: isWakeWordPlatformSupported(),
  phraseCount: 0,
  unresolved: [],
  error: null,
};

export class WakeWordService {
  private settings: VoiceInputSettings = getDefaultVoiceInputSettings();
  private status: WakeWordStatus = { ...INITIAL_STATUS, supported: this.isSupported() };
  private readonly targets = new Map<string, WakeWordTarget>();
  private readonly paused = new Set<string>();
  private readonly lastDetectionAt = new Map<string, number>();
  private readonly keywordsPath = path.join(app.getPath('userData'), 'wake-word', 'keywords.txt');
  private readonly engine = new WakeWordEngine(
    (keyword) => {
      const target = this.targets.get(keyword);
      if (!target || !this.isCaptureActive() || this.detectionBlocked()) return;
      const epoch = this.captureEpoch;
      void this.handleDetection(keyword, target, epoch).catch((error) => {
        const summary = sanitizeDiagnostic(describeErrorChain(error));
        log.warn('wake word trigger failed', { error: summary });
        if (this.isDetectionCurrent(keyword, target, epoch)) {
          this.notifyTriggerFailure(target, 'error');
        }
      });
    },
    (message) => this.fail('engine', message),
  );
  private model: ReturnType<WakeWordService['prepareModel']> | null = null;
  private generation = 0;
  private captureEpoch = 0;
  private wakeResumeEpoch: number | null = null;
  private retryCaptureAfter = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private listeningListener: ((listening: boolean) => void) | null = null;
  private resumeAccountGeneration: number | null = null;
  private observedMainWindow: BrowserWindow | null = null;
  private observedMainWindowLoadListener: (() => void) | null = null;

  constructor() {
    powerMonitor.on('lock-screen', () => this.setPaused('screen-lock', true));
    powerMonitor.on('unlock-screen', () => this.setPaused('screen-lock', false));
    powerMonitor.on('suspend', () => this.setPaused('suspend', true));
    powerMonitor.on('resume', () => this.setPaused('suspend', false));
    if (isScreenLocked()) this.paused.add('screen-lock');
  }

  getStatus(): WakeWordStatus {
    return { ...this.status, epoch: this.captureEpoch, supported: this.isSupported() };
  }

  onListeningChanged(listener: (listening: boolean) => void): void {
    this.listeningListener = listener;
    listener(this.status.listening);
  }

  applySettings(settings: VoiceInputSettings, options?: { resumeAccount?: boolean }): void {
    if (this.stopped) return;
    const disabling = this.settings.wakeWordEnabled === true && settings.wakeWordEnabled !== true;
    this.settings = settings;
    if (disabling) {
      const resumePending = options?.resumeAccount === true || this.resumeAccountGeneration !== null;
      this.cancelRefresh();
      if (resumePending) this.paused.delete('account');
      this.stopDisabled();
      return;
    }
    this.scheduleRefresh(options?.resumeAccount === true);
  }

  setPaused(reason: string, paused: boolean): void {
    const changed = paused ? !this.paused.has(reason) : this.paused.delete(reason);
    if (changed && paused && reason !== 'voice-call') this.revokeWakeResume();
    if (paused && reason === 'account') this.cancelRefresh();
    if (!changed || this.stopped) return;
    if (paused) this.paused.add(reason);
    this.syncCapture();
  }

  feed(value: unknown): void {
    if (!this.isCaptureActive()) return;
    const { pcm: rawPcm, epoch } = parseAudioPayload(value);
    if (epoch !== this.captureEpoch) return;
    const pcm = toArrayBuffer(rawPcm);
    if (!pcm || pcm.byteLength === 0 || pcm.byteLength > MAX_AUDIO_BYTES) return;
    this.engine.feed(pcm);
  }

  captureFailed(message: string, epoch: number): void {
    if (epoch !== this.captureEpoch) return;
    if (this.paused.size > 0) {
      log.info('wake word capture interrupted while paused', {
        message: sanitizeDiagnostic(message),
        paused: [...this.paused],
      });
      return;
    }
    if (!this.isCaptureActive()) return;
    this.fail('microphone', message);
    if (message === 'interrupted' && Date.now() >= this.retryCaptureAfter) {
      this.retryCaptureAfter = Date.now() + CAPTURE_RETRY_COOLDOWN_MS;
      this.scheduleRefresh(false, CAPTURE_RETRY_MS);
    }
  }

  recordTiming(timing: WakeWordTiming): void {
    log.info('wake word trigger timings', {
      botId: timing.botId,
      detectedToReadyMs: timing.readyAt - timing.detectedAt,
      readyToStartMs: timing.startAcceptedAt - timing.readyAt,
      detectedToStartMs: timing.startAcceptedAt - timing.detectedAt,
      startAccepted: timing.startAccepted,
      ...(timing.connectedAt
        ? { detectedToConnectedMs: timing.connectedAt - timing.detectedAt }
        : {}),
    });
  }

  authorizeWakeResume(epoch: number): void {
    if (epoch === this.captureEpoch) this.wakeResumeEpoch = epoch;
  }

  isWakeResumeAuthorized(epoch: number | undefined): boolean {
    return (
      epoch !== undefined &&
      epoch === this.wakeResumeEpoch &&
      (epoch === this.captureEpoch ||
        (this.paused.size === 1 && this.paused.has('voice-call')))
    );
  }

  shutdown(): void {
    this.stopped = true;
    this.cancelRefresh();
    this.invalidateDetections();
    this.revokeWakeResume();
    this.engine.stop('quit');
    this.detachMainWindowLoadListener();
    if (this.status.listening) this.updateStatus({ listening: false });
    this.sendCapture(false);
  }

  private clearRefreshTimer(): void {
    if (!this.refreshTimer) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private cancelRefresh(): void {
    this.generation += 1;
    this.resumeAccountGeneration = null;
    this.clearRefreshTimer();
    this.model?.controller.abort();
    this.model = null;
    if (this.status.downloading) this.updateStatus({ downloading: false });
  }

  private prepareModel() {
    const controller = new AbortController();
    const ready = ensureWakeWordModel(path.dirname(this.keywordsPath), controller.signal, () => {
      this.updateStatus({ enabled: true, downloading: true, listening: false, phraseCount: 0, unresolved: [], error: null });
    }).then(spec => ({ spec, lexicon: loadWakeWordLexicon(spec) }));
    return { controller, ready };
  }

  private scheduleRefresh(resumeAccount = false, delayMs = REFRESH_DEBOUNCE_MS): void {
    this.clearRefreshTimer();
    if (this.stopped) return;
    this.generation += 1;
    const generation = this.generation;
    if (resumeAccount || this.resumeAccountGeneration !== null) {
      this.resumeAccountGeneration = generation;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (generation !== this.generation) return;
      void this.refresh(generation)
        .catch((error) => {
          if (generation === this.generation) this.fail('engine', describeErrorChain(error));
        })
        .finally(() => {
          if (generation !== this.generation) return;
          if (this.resumeAccountGeneration === generation) {
            this.resumeAccountGeneration = null;
            this.paused.delete('account');
          }
          if (this.status.enabled && !this.status.error) this.syncCapture();
        });
    }, delayMs);
    this.refreshTimer.unref?.();
  }

  private async refresh(generation: number): Promise<void> {
    if (generation !== this.generation) return;
    const supported = this.isSupported();
    if (this.status.supported !== supported) this.updateStatus({ supported });
    if (this.settings.wakeWordEnabled !== true) {
      this.stopDisabled();
      return;
    }
    if (!supported) {
      this.model?.controller.abort();
      this.model = null;
      this.fail('unsupported');
      return;
    }
    if (this.paused.has('account') && this.resumeAccountGeneration !== generation) return;
    const sources = await this.readTargets();
    if (generation !== this.generation) return;
    if (sources === null) {
      this.setPaused('db-not-ready', true);
      this.targets.clear();
      this.updateStatus({
        enabled: true,
        downloading: false,
        listening: false,
        phraseCount: 0,
        unresolved: [],
        error: null,
      });
      this.scheduleRefresh(false, DB_NOT_READY_RETRY_MS);
      return;
    }
    const model = (this.model ??= this.prepareModel());
    const loaded = await model.ready.catch((error) => {
      if (this.model === model) this.model = null;
      if (generation === this.generation) this.fail('model_missing', describeErrorChain(error));
    });
    if (!loaded || generation !== this.generation) return;
    const { spec, lexicon } = loaded;
    const keywords = buildWakeWordKeywords(
      sources.map(({ target }) => ({ botId: target.bot.id, phrase: target.phrase })),
      lexicon,
    );
    if (keywords.lines.length === 0) {
      this.targets.clear();
      this.fail('no_hotwords', keywords.unresolved.join(','), {
        phraseCount: 0,
        unresolved: keywords.unresolved,
      });
      return;
    }
    fs.mkdirSync(path.dirname(this.keywordsPath), { recursive: true });
    fs.writeFileSync(this.keywordsPath, `${keywords.lines.join('\n')}\n`, 'utf8');
    const nextTargets = new Map<string, WakeWordTarget>();
    for (const [label, botId] of keywords.labels) {
      const match = sources.find(({ target }) => target.bot.id === botId);
      if (match) nextTargets.set(label, match.target);
    }
    const threshold = WAKE_WORD_THRESHOLDS[this.settings.wakeWordSensitivity ?? 'balanced'];
    if (this.engine.signatureOf(spec, this.keywordsPath, threshold)) {
      for (const [label, next] of nextTargets) {
        const existing = this.targets.get(label);
        if (existing) existing.bot = next.bot;
        else this.targets.set(label, next);
      }
      for (const label of [...this.targets.keys()]) {
        if (!nextTargets.has(label)) this.targets.delete(label);
      }
    } else {
      this.invalidateDetections();
      this.revokeWakeResume();
      this.targets.clear();
      for (const [label, target] of nextTargets) this.targets.set(label, target);
    }
    await this.engine.start(spec, this.keywordsPath, threshold);
    if (generation !== this.generation) return;
    this.paused.delete('db-not-ready');
    this.updateStatus({
      enabled: true,
      downloading: false,
      phraseCount: keywords.lines.length,
      unresolved: keywords.unresolved,
      error: null,
    });
  }

  private stopDisabled(): void {
    this.invalidateDetections();
    this.revokeWakeResume();
    this.paused.delete('db-not-ready');
    this.engine.stop('disabled');
    this.targets.clear();
    this.updateStatus({
      enabled: false,
      listening: false,
      phraseCount: 0,
      unresolved: [],
      error: null,
    });
    this.sendCapture(false);
  }

  private isSupported(): boolean {
    return isWakeWordPlatformSupported() && !isHostClientMode();
  }

  private async readTargets(): Promise<Array<{ target: WakeWordTarget }> | null> {
    const client = tryGetDbClient();
    if (!client) return null;
    let rows: BotRow[];
    try {
      rows = (await client.drizzle
        .select({
          id: botProfiles.id,
          displayName: botProfiles.displayName,
          avatar: botProfiles.avatar,
          avatarColor: botProfiles.avatarColor,
          status: botProfiles.status,
          hiddenAt: botProfiles.hiddenAt,
        })
        .from(botProfiles)
        .orderBy(asc(botProfiles.createdAt))) as BotRow[];
    } catch (error) {
      if (isDbClientNotReadyError(error)) return null;
      throw error;
    }
    const overrides = this.settings.wakeWordPhrases ?? {};
    return rows
      .filter(
        (row: BotRow) =>
          row.status === 'active' && row.hiddenAt === null && !companionHomes.isShadowed(row.id),
      )
      .map((row: BotRow): { target: WakeWordTarget } => ({
        target: {
          bot: {
            id: row.id,
            name: row.displayName,
            kind: 'companion',
            avatar: row.avatar,
            avatarColor: row.avatarColor,
          },
          phrase:
            normalizeWakeWordPhrase(overrides[row.id]) || defaultWakeWordPhrase(row.displayName),
        },
      }))
      .filter(({ target }) => target.phrase.length > 0);
  }

  private async handleDetection(
    label: string,
    target: WakeWordTarget,
    epoch: number,
  ): Promise<void> {
    const now = Date.now();
    const previous = this.lastDetectionAt.get(target.bot.id) ?? 0;
    if (now - previous < DETECTION_COOLDOWN_MS) return;
    this.lastDetectionAt.set(target.bot.id, now);
    const ensured = await ensureBotCanonicalSession(target.bot.id);
    if (!ensured.ok) {
      log.warn('wake word target has no canonical session', {
        botId: target.bot.id,
        errorCode: ensured.errorCode,
      });
      if (this.isDetectionCurrent(label, target, epoch)) {
        this.notifyTriggerFailure(target, 'no_target');
      }
      return;
    }
    const sessionId = ensured.sessionId;
    if (!this.isDetectionCurrent(label, target, epoch)) return;
    const detection: WakeWordDetection = {
      bot: target.bot,
      sessionId,
      phrase: target.phrase,
      detectedAt: now,
      epoch,
    };
    focusMainWindow();
    this.authorizeWakeResume(epoch);
    if (
      !sendMainWindowMessage(WAKE_WORD_CHANNELS.detected, detection) &&
      !this.sendDetectionNow(detection)
    ) {
      await delay(250);
      if (!this.isDetectionCurrent(label, target, epoch)) return;
      if (
        !sendMainWindowMessage(WAKE_WORD_CHANNELS.detected, detection) &&
        !this.sendDetectionNow(detection)
      ) {
        log.warn('wake word detected but the main window is not ready', { botId: target.bot.id });
        return;
      }
    }
    log.info('wake word detected', {
      botId: target.bot.id,
      sessionId,
      elapsedMs: Date.now() - now,
    });
  }

  private canCapture(): boolean {
    return !this.stopped && this.status.enabled && !this.status.downloading && this.status.error === null && this.paused.size === 0;
  }

  private isCaptureActive(): boolean {
    return this.status.listening && this.canCapture();
  }

  private detectionBlocked(): boolean {
    return hasVoiceConversationLease() && !isVoiceConversationSleeping();
  }

  private isDetectionCurrent(label: string, target: WakeWordTarget, epoch: number): boolean {
    return (
      epoch === this.captureEpoch &&
      this.isCaptureActive() &&
      this.targets.get(label) === target &&
      !this.detectionBlocked()
    );
  }

  private invalidateDetections(): void {
    this.captureEpoch += 1;
    this.engine.reset();
  }

  private revokeWakeResume(): void {
    this.wakeResumeEpoch = null;
  }

  private syncCapture(): void {
    if (this.stopped) {
      this.sendCapture(false);
      return;
    }
    const listening = this.canCapture();
    if (!listening) this.invalidateDetections();
    if (this.status.listening === listening && !listening) {
      this.sendCapture(false);
      return;
    }
    this.updateStatus({ listening });
    this.sendCapture(listening);
  }

  private sendCapture(enabled: boolean): void {
    const payload = { enabled, epoch: this.captureEpoch };
    if (sendMainWindowMessage(WAKE_WORD_CHANNELS.capture, payload)) return;
    if (!enabled && this.sendCaptureStopNow(payload)) return;
    this.awaitMainWindowReady();
  }

  private sendCaptureStopNow(payload: { enabled: boolean; epoch: number }): boolean {
    const win = getDeepLinkMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
    win.webContents.send(WAKE_WORD_CHANNELS.capture, payload);
    return true;
  }

  private sendDetectionNow(detection: WakeWordDetection): boolean {
    const win = getDeepLinkMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
    win.webContents.send(WAKE_WORD_CHANNELS.detected, detection);
    return true;
  }

  private notifyTriggerFailure(target: WakeWordTarget, reason: WakeWordTriggerError['reason']): void {
    sendMainWindowMessage(WAKE_WORD_CHANNELS.triggerError, {
      botId: target.bot.id,
      reason,
    });
  }

  private awaitMainWindowReady(): void {
    const win = getDeepLinkMainWindow();
    if (!win || win.webContents.isDestroyed() || !win.webContents.isLoading()) return;
    if (this.observedMainWindow === win) return;
    this.detachMainWindowLoadListener();
    const listener = () => {
      this.detachMainWindowLoadListener();
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (win.webContents.isLoading()) {
        this.awaitMainWindowReady();
        return;
      }
      this.sendCapture(this.isCaptureActive());
    };
    this.observedMainWindow = win;
    this.observedMainWindowLoadListener = listener;
    win.webContents.once('did-stop-loading', listener);
  }

  private detachMainWindowLoadListener(): void {
    const win = this.observedMainWindow;
    const listener = this.observedMainWindowLoadListener;
    this.observedMainWindow = null;
    this.observedMainWindowLoadListener = null;
    if (!win || !listener || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.removeListener('did-stop-loading', listener);
  }

  private updateStatus(patch: Partial<WakeWordStatus>): void {
    const wasListening = this.status.listening;
    this.status = { ...this.status, ...patch, epoch: this.captureEpoch };
    if (this.status.listening !== wasListening) this.listeningListener?.(this.status.listening);
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(win)) win.webContents.send(WAKE_WORD_CHANNELS.status, this.status);
    }
  }

  private fail(
    error: WakeWordStatus['error'],
    diagnostic?: string,
    patch?: Partial<WakeWordStatus>,
  ): void {
    this.invalidateDetections();
    this.revokeWakeResume();
    this.engine.stop(error ?? 'error');
    this.updateStatus({
      ...patch,
      enabled: error !== 'unsupported' && this.settings.wakeWordEnabled === true,
      downloading: false,
      listening: false,
      error,
    });
    this.sendCapture(false);
    log.warn('wake word unavailable', {
      error,
      ...(diagnostic ? { detail: sanitizeDiagnostic(diagnostic) } : {}),
    });
  }
}

let service: WakeWordService | null = null;

export function getWakeWordService(): WakeWordService {
  service ??= new WakeWordService();
  return service;
}

export function isWakeWordPlatformSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return SUPPORTED_PLATFORMS.has(`${platform}-${arch}`);
}

export function isWakeWordMainWindowSender(sender: Electron.WebContents): boolean {
  return getDeepLinkMainWindow()?.webContents === sender;
}

function isScreenLocked(): boolean {
  try {
    return powerMonitor.getSystemIdleState(1) === 'locked';
  } catch {
    return false;
  }
}

function toArrayBuffer(value: unknown): ArrayBuffer | null {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  return null;
}

export function parseCaptureErrorPayload(value: unknown): { message: string; epoch: number } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { message?: unknown; epoch?: unknown };
  if (typeof record.epoch !== 'number') return null;
  return {
    message:
      typeof record.message === 'string' ? record.message.slice(0, 200) : 'microphone',
    epoch: record.epoch,
  };
}

function parseAudioPayload(value: unknown): { pcm: unknown; epoch: number | null } {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { pcm: value, epoch: null };
  }
  if (value && typeof value === 'object' && 'pcm' in value) {
    const record = value as { pcm?: unknown; epoch?: unknown };
    return {
      pcm: record.pcm,
      epoch: typeof record.epoch === 'number' ? record.epoch : null,
    };
  }
  return { pcm: null, epoch: null };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskDiagnosticPath(matched: string, quote: string): string {
  const fields: string[] = [];
  for (const [field, group, errno] of matched.matchAll(DIAGNOSTIC_FIELDS_RE)) {
    const [code, ...details] = group.split(', ');
    if (
      DIAGNOSTIC_CODES.has(code) &&
      details.every((value) => DIAGNOSTIC_CODES.has(value) || /^-?\d{1,4}$/.test(value))
    ) {
      fields.push(field.trim());
    } else if (/^-\d{1,4}$/.test(errno ?? group)) {
      fields.push(`(${errno ?? group})`);
    }
  }
  const masked = `${quote}<path>${quote}`;
  return fields.length ? `${masked} ${fields.join('; ')}` : masked;
}

function sanitizeDiagnostic(raw: string): string {
  const masked = raw.replace(DIAGNOSTIC_PATH_RE, maskDiagnosticPath);
  const redacted = redact(masked);
  const normalized = redacted.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_DIAGNOSTIC_CHARS) return normalized;
  return `${normalized.slice(0, MAX_DIAGNOSTIC_CHARS - 1)}…`;
}
