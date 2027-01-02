import fs from 'node:fs';
import path from 'node:path';

import type { WebContents } from 'electron';

interface ArtifactLogger {
  warn(message: string, ...args: unknown[]): void;
}

interface DownloadItemLike {
  getFilename(): string;
  getURL(): string;
  getMimeType(): string;
  getTotalBytes(): number;
  getReceivedBytes(): number;
  setSavePath(filePath: string): void;
  cancel(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
}

interface SessionLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeListener(event: string, listener: (...args: unknown[]) => void): void;
}

export interface BrowserArtifact {
  id: string;
  fileName: string;
  path?: string;
  url?: string;
  mimeType?: string;
  bytes?: number;
  state: 'completed' | 'cancelled' | 'interrupted';
  startedAt: string;
  finishedAt: string;
}

interface PendingDownload {
  item: DownloadItemLike;
  done: Promise<BrowserArtifact>;
  filePath?: string;
  knownTotalBytes?: number;
  limitReason?: string;
  reservationReleased?: boolean;
}

interface ArtifactCapture {
  id: string;
  sessionId: string;
  webContents: WebContents;
  directory: string;
  accepting: boolean;
  backgroundBlocked?: boolean;
  opToken?: symbol;
  pending: PendingDownload[];
  usedNames: Set<string>;
  reservedBytes: number;
  onDone?: (pending: PendingDownload, artifact: BrowserArtifact) => void;
}

interface BackgroundCapture {
  capture: ArtifactCapture;
  closeWindow: () => void;
  markForegroundDone: (completedAny: boolean) => Promise<void>;
  cancel: () => Promise<void>;
}

const DOWNLOAD_GRACE_MS = 2_000;
const DEFAULT_BACKGROUND_SETTLE_MS = 50;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_DOWNLOADS_PER_CAPTURE = 8;
const MAX_DOWNLOAD_BYTES_PER_FILE = 32 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES_PER_CAPTURE = 64 * 1024 * 1024;
const MAX_RECENT_ARTIFACTS = 100;
const MAX_RETAINED_ARTIFACT_BYTES = 256 * 1024 * 1024;

let captureSequence = 0;
let artifactSequence = 0;

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return (cleaned || 'session').slice(0, 64);
}

function processArtifactRoot(rootDir: string): string {
  return path.join(rootDir, `process-${process.pid}`);
}

export function artifactSessionRoot(rootDir: string, sessionId: string): string {
  return path.join(processArtifactRoot(rootDir), safeSegment(sessionId));
}

async function reclaimStaleProcessRoots(rootDir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries.map(async (entry) => {
    if (!entry.isDirectory()) return;
    const match = /^process-(\d+)$/.exec(entry.name);
    if (!match) return;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid === process.pid) return;
    try {
      process.kill(pid, 0);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
    }
    await fs.promises.rm(path.join(rootDir, entry.name), { recursive: true, force: true });
  }));
}

function safeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  let cleaned = base
    // eslint-disable-next-line no-control-regex -- control characters are invalid in filenames
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (!cleaned || cleaned === '..') cleaned = 'download';
  if (cleaned.length > 160) cleaned = cleaned.slice(-160);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

function uniqueName(base: string, used: Set<string>): string {
  const extension = path.extname(base);
  const stem = base.slice(0, base.length - extension.length);
  let candidate = base;
  for (let index = 2; used.has(candidate.toLowerCase()); index += 1) {
    candidate = `${stem}-${index}${extension}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function sessionFor(wc: WebContents): SessionLike {
  const session = (wc as unknown as { session?: SessionLike }).session;
  if (!session) throw new Error('webContents session is unavailable');
  return session;
}

function boundedTimeout(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(MAX_DOWNLOAD_TIMEOUT_MS, Math.floor(value))
    : DEFAULT_DOWNLOAD_TIMEOUT_MS;
}

function displayUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWebContentsDestroyed(wc: WebContents): boolean {
  const candidate = wc as unknown as { isDestroyed?: () => boolean };
  return typeof candidate.isDestroyed === 'function' && candidate.isDestroyed() === true;
}

export class RsbWebviewArtifacts {
  private static readonly observers = new WeakMap<SessionLike, {
    owners: Set<RsbWebviewArtifacts>;
    listener: (...args: unknown[]) => void;
  }>();
  private readonly sessions = new Set<SessionLike>();
  private readonly captures = new Map<WebContents, ArtifactCapture>();
  private readonly preparingCaptures = new Set<{
    webContents: WebContents;
    sessionId: string;
    cancelled: boolean;
  }>();
  private readonly backgroundCaptures = new Set<BackgroundCapture>();
  private readonly inFlightDirectories = new Set<string>();
  private readonly lateDownloads: Array<{ wc: WebContents; sessionId: string; artifact: BrowserArtifact; opToken?: symbol }> = [];
  private readonly destroyedListeners = new Map<WebContents, () => void>();
  private readonly recent: BrowserArtifact[] = [];
  private readonly artifactSessions = new Map<string, string>();
  private readonly preparedRoots = new Set<string>();
  private retainedBytes = 0;
  private disposed = false;

  constructor(
    private readonly rootDir: () => string,
    private readonly logger: ArtifactLogger,
    private readonly downloadGraceMs = DOWNLOAD_GRACE_MS,
    private readonly isAgentTab: (wc: WebContents) => boolean = () => true,
  ) {}

  async capture<T>(
    wc: WebContents,
    context: { sessionId: string; timeoutMs?: number; settleMs?: number; backgroundGrace?: boolean; opToken?: symbol },
    action: () => Promise<T>,
  ): Promise<{ value: T; downloads: BrowserArtifact[] }> {
    this.assertActive();
    if (isWebContentsDestroyed(wc)) {
      throw new Error('browser tab was destroyed');
    }
    if (this.captures.has(wc) || [...this.preparingCaptures].some((entry) => entry.webContents === wc)) {
      throw new Error('another download-aware action is already running for this tab');
    }
    this.observeDownloads(wc);
    this.attachDestroyedListener(wc);
    const prep = { webContents: wc, sessionId: context.sessionId, cancelled: false };
    this.preparingCaptures.add(prep);
    let capture: ArtifactCapture;
    let directory: string;
    try {
      const rootDir = this.rootDir();
      if (!this.preparedRoots.has(rootDir)) {
        await fs.promises.mkdir(rootDir, { recursive: true });
        await reclaimStaleProcessRoots(rootDir);
        this.assertActive();
        this.preparedRoots.add(rootDir);
      }
      const parent = artifactSessionRoot(rootDir, context.sessionId);
      await fs.promises.mkdir(parent, { recursive: true });
      this.assertActive();
      captureSequence += 1;
      directory = await fs.promises.mkdtemp(
        path.join(parent, `${Date.now().toString(36)}-${captureSequence.toString(36)}-`),
      );
      if (this.disposed) {
        await this.removeDirectory(directory);
        this.assertActive();
      }
      capture = {
        id: `${Date.now().toString(36)}-${captureSequence.toString(36)}`,
        sessionId: context.sessionId,
        webContents: wc,
        directory,
        accepting: !prep.cancelled,
        backgroundBlocked: prep.cancelled,
        opToken: context.opToken,
        pending: [],
        usedNames: new Set(),
        reservedBytes: 0,
      };
      if (!prep.cancelled) {
        for (const bg of this.backgroundCaptures) {
          if (bg.capture.webContents === wc && bg.capture.accepting) bg.closeWindow();
        }
      }
      this.captures.set(wc, capture);
    } finally {
      this.preparingCaptures.delete(prep);
      this.detachDestroyedListenerIfUnused(wc);
    }
    if (prep.cancelled) {
      try {
        await this.removeDirectory(directory);
      } finally {
        if (this.captures.get(wc) === capture) this.captures.delete(wc);
        this.detachDestroyedListenerIfUnused(wc);
      }
      throw new Error('browser session was cleared');
    }

    let value: T;
    let actionDoneAt = 0;
    try {
      value = await action();
      actionDoneAt = Date.now();
      const settleMs = context.backgroundGrace
        ? Math.min(this.downloadGraceMs, Math.max(0, context.settleMs ?? DEFAULT_BACKGROUND_SETTLE_MS))
        : this.downloadGraceMs;
      if (settleMs > 0) await wait(settleMs);
      this.assertActive();
      if (context.backgroundGrace && capture.pending.length === 0) {
        this.captures.delete(wc);
        const remainingMs = this.downloadGraceMs - (Date.now() - actionDoneAt);
        if (!capture.backgroundBlocked && remainingMs > 0 && !isWebContentsDestroyed(wc)) {
          this.startBackgroundCapture(wc, capture, remainingMs, boundedTimeout(context.timeoutMs));
        } else {
          capture.accepting = false;
          this.detachDestroyedListenerIfUnused(wc);
          await this.removeDirectory(directory);
        }
        return { value, downloads: [] };
      }
    } catch (err) {
      capture.accepting = false;
      this.captures.delete(wc);
      this.detachDestroyedListenerIfUnused(wc);
      for (const pending of capture.pending) pending.item.cancel();
      await this.removeDirectory(directory);
      throw err;
    }
    const initialPending = [...capture.pending];
    if (initialPending.length === 0) {
      capture.accepting = false;
      this.captures.delete(wc);
      this.detachDestroyedListenerIfUnused(wc);
      await this.removeDirectory(directory);
      return { value, downloads: [] };
    }

    const timeoutMs = boundedTimeout(context.timeoutMs);
    const remainingMs = context.backgroundGrace && !capture.backgroundBlocked && !isWebContentsDestroyed(wc)
      ? this.downloadGraceMs - (Date.now() - actionDoneAt)
      : 0;
    this.captures.delete(wc);
    const followUpBg = remainingMs > 0
      ? this.startBackgroundCapture(wc, capture, remainingMs, timeoutMs, new Set(initialPending))
      : undefined;
    if (!followUpBg) {
      capture.accepting = false;
      this.detachDestroyedListenerIfUnused(wc);
    }

    const completion = Promise.all(initialPending.map((entry) => entry.done));
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<BrowserArtifact[]>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        for (const pending of initialPending) pending.item.cancel();
        reject(new Error(`download did not finish within ${timeoutMs}ms`));
      }, timeoutMs);
    });
    let downloads: BrowserArtifact[];
    this.inFlightDirectories.add(directory);
    try {
      downloads = await Promise.race([completion, timeout]);
      this.assertActive();
    } catch (err) {
      if (followUpBg) {
        await followUpBg.cancel();
        await Promise.all(initialPending.map((pending) => (
          pending.filePath ? this.removeArtifactFile(pending.filePath) : Promise.resolve()
        )));
        await followUpBg.markForegroundDone(false);
      } else {
        await this.removeDirectory(directory);
      }
      throw err;
    } finally {
      this.inFlightDirectories.delete(directory);
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
    for (const artifact of downloads) {
      await this.recordArtifact(context.sessionId, artifact);
      this.assertActive();
    }
    const fgCompleted = downloads.some((artifact) => artifact.state === 'completed');
    if (followUpBg) {
      await followUpBg.markForegroundDone(fgCompleted);
    } else if (!fgCompleted) {
      await this.removeDirectory(directory);
    }
    return { value, downloads };
  }

  takeLateDownloads(wc: WebContents, sessionId: string, excludeOpToken?: symbol): BrowserArtifact[] {
    const taken: BrowserArtifact[] = [];
    for (let i = 0; i < this.lateDownloads.length; ) {
      const entry = this.lateDownloads[i]!;
      if (
        entry.wc === wc
        && entry.sessionId === sessionId
        && (!excludeOpToken || entry.opToken !== excludeOpToken)
      ) {
        taken.push({ ...entry.artifact });
        this.lateDownloads.splice(i, 1);
      } else i += 1;
    }
    this.detachDestroyedListenerIfUnused(wc);
    return taken;
  }

  clearTab(wc: WebContents): Promise<void> {
    this.detachDestroyedListener(wc);
    return this.cancelBackground((c) => c.webContents === wc);
  }

  clearSession(sessionId: string): Promise<void> {
    return this.cancelBackground((c) => c.sessionId === sessionId);
  }

  diagnostics(sessionId?: string): { activeCaptures: number; recentArtifacts: BrowserArtifact[] } {
    return {
      activeCaptures: [...this.captures.values()]
        .filter((capture) => !sessionId || capture.sessionId === sessionId)
        .length,
      recentArtifacts: this.recent
        .filter((artifact) => !sessionId || this.artifactSessions.get(artifact.id) === sessionId)
        .slice(-20)
        .map((artifact) => ({ ...artifact })),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const session of this.sessions) {
      const observer = RsbWebviewArtifacts.observers.get(session);
      if (!observer) continue;
      observer.owners.delete(this);
      if (observer.owners.size === 0) {
        session.removeListener('will-download', observer.listener);
        RsbWebviewArtifacts.observers.delete(session);
      }
    }
    this.sessions.clear();
    const active = [...this.captures.values()];
    this.captures.clear();
    this.inFlightDirectories.clear();
    const backgrounds = [...this.backgroundCaptures];
    this.lateDownloads.length = 0;
    for (const wc of [...this.destroyedListeners.keys()]) this.detachDestroyedListener(wc);
    await Promise.all([
      ...active.map(async (capture) => {
        capture.accepting = false;
        for (const pending of capture.pending) pending.item.cancel();
        await this.removeDirectory(capture.directory);
      }),
      ...backgrounds.map((bg) => bg.cancel()),
    ]);
    const retained = this.recent.splice(0);
    this.artifactSessions.clear();
    this.retainedBytes = 0;
    await Promise.all(retained.map((artifact) => (
      artifact.path ? this.removeArtifactFile(artifact.path) : Promise.resolve()
    )));
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('browser artifact capture is disposed');
  }

  observeDownloads(wc: WebContents): void {
    this.assertActive();
    const session = sessionFor(wc);
    if (this.sessions.has(session)) return;
    let observer = RsbWebviewArtifacts.observers.get(session);
    if (!observer) {
      const owners = new Set<RsbWebviewArtifacts>();
      const listener = (...args: unknown[]) => RsbWebviewArtifacts.routeDownload(owners, args);
      session.on('will-download', listener);
      observer = { owners, listener };
      RsbWebviewArtifacts.observers.set(session, observer);
    }
    observer.owners.add(this);
    this.sessions.add(session);
  }

  private static routeDownload(owners: Set<RsbWebviewArtifacts>, args: unknown[]): void {
    const event = args[0] as { preventDefault?: () => void } | undefined;
    const item = args[1] as DownloadItemLike | undefined;
    const wc = args[2] as WebContents | undefined;
    if (!item || !wc) return;
    for (const owner of owners) {
      const capture = owner.captures.get(wc);
      if (capture?.accepting) {
        owner.trackDownload(capture, item);
        return;
      }
    }
    for (const owner of owners) {
      for (const bg of owner.backgroundCaptures) {
        if (bg.capture.webContents === wc && bg.capture.accepting) {
          owner.trackDownload(bg.capture, item);
          return;
        }
      }
    }
    for (const owner of owners) {
      if (!owner.isAgentTab(wc)) continue;
      event?.preventDefault?.();
      owner.logger.warn('browser download cancelled: no active action is capturing downloads');
      return;
    }
  }

  private trackDownload(capture: ArtifactCapture, item: DownloadItemLike): void {
    artifactSequence += 1;
    const id = `artifact-${Date.now().toString(36)}-${artifactSequence.toString(36)}`;
    const fileName = uniqueName(safeFileName(item.getFilename()), capture.usedNames);
    const filePath = path.join(capture.directory, fileName);
    const startedAt = new Date().toISOString();
    const totalBytes = this.positiveBytes(item.getTotalBytes());
    let finishDownload: (artifact: BrowserArtifact) => void = () => undefined;
    const done = new Promise<BrowserArtifact>((resolve) => {
      finishDownload = resolve;
    });
    const pending: PendingDownload = {
      item,
      ...(totalBytes ? { knownTotalBytes: totalBytes } : {}),
      done,
    };
    item.once('done', (_event: unknown, rawState: unknown) => {
      const receivedBytes = this.positiveBytes(item.getReceivedBytes());
      const observedBytes = Math.max(totalBytes ?? 0, receivedBytes ?? 0);
      const exceededFileQuota = observedBytes > MAX_DOWNLOAD_BYTES_PER_FILE;
      const exceededCaptureQuota = this.receivedBytes(capture) > MAX_DOWNLOAD_BYTES_PER_CAPTURE;
      const state = pending.limitReason || exceededFileQuota || exceededCaptureQuota
        ? 'cancelled'
        : rawState === 'completed'
          ? 'completed'
          : rawState === 'cancelled'
            ? 'cancelled'
            : 'interrupted';
      if (state !== 'completed') this.releaseReservation(capture, pending);
      if (state !== 'completed' && pending.filePath) {
        try {
          fs.rmSync(pending.filePath, { force: true });
        } catch (err) {
          this.logger.warn('failed to remove incomplete browser artifact', {
            artifactId: id,
            err,
          });
        }
      }
      const url = displayUrl(item.getURL());
      const artifact: BrowserArtifact = {
        id,
        fileName,
        ...(state === 'completed' && pending.filePath ? { path: pending.filePath } : {}),
        ...(url ? { url } : {}),
        ...(item.getMimeType() ? { mimeType: item.getMimeType() } : {}),
        ...(observedBytes > 0 ? { bytes: observedBytes } : {}),
        state,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
      if (capture.pending.includes(pending)) capture.onDone?.(pending, artifact);
      finishDownload(artifact);
    });

    const quotaReason = this.quotaReason(capture, totalBytes);
    if (quotaReason) {
      this.cancelForQuota(pending, quotaReason);
      if (capture.pending.length < MAX_DOWNLOADS_PER_CAPTURE) {
        capture.pending.push(pending);
      }
      return;
    }

    capture.pending.push(pending);
    if (totalBytes) capture.reservedBytes += totalBytes;
    pending.filePath = filePath;
    item.setSavePath(filePath);
    item.on('updated', () => {
      if (pending.limitReason) return;
      const receivedBytes = this.positiveBytes(item.getReceivedBytes());
      if (
        (receivedBytes && receivedBytes > MAX_DOWNLOAD_BYTES_PER_FILE)
        || this.receivedBytes(capture) > MAX_DOWNLOAD_BYTES_PER_CAPTURE
      ) {
        this.cancelForQuota(
          pending,
          receivedBytes && receivedBytes > MAX_DOWNLOAD_BYTES_PER_FILE
            ? 'single download exceeds the size limit'
            : 'capture exceeds the total download limit',
        );
      }
    });
  }

  private quotaReason(capture: ArtifactCapture, totalBytes: number | undefined): string | undefined {
    if (capture.pending.length >= MAX_DOWNLOADS_PER_CAPTURE) {
      return 'capture exceeds the download count limit';
    }
    if (totalBytes && totalBytes > MAX_DOWNLOAD_BYTES_PER_FILE) {
      return 'single download exceeds the size limit';
    }
    if (
      totalBytes
      && capture.reservedBytes + totalBytes > MAX_DOWNLOAD_BYTES_PER_CAPTURE
    ) {
      return 'capture exceeds the total download limit';
    }
    return undefined;
  }

  private cancelForQuota(pending: PendingDownload, reason: string): void {
    pending.limitReason = reason;
    this.logger.warn('browser download cancelled by quota', {
      reason,
      fileName: pending.item.getFilename(),
    });
    pending.item.cancel();
  }

  private receivedBytes(capture: ArtifactCapture): number {
    return capture.reservedBytes + capture.pending.reduce((sum, pending) => {
      if (pending.limitReason) return sum;
      const received = this.positiveBytes(pending.item.getReceivedBytes()) ?? 0;
      if (pending.knownTotalBytes) {
        return sum + Math.max(0, received - pending.knownTotalBytes);
      }
      return sum + received;
    }, 0);
  }

  private releaseReservation(capture: ArtifactCapture, pending: PendingDownload): void {
    if (!pending.knownTotalBytes || pending.reservationReleased) return;
    pending.reservationReleased = true;
    capture.reservedBytes = Math.max(0, capture.reservedBytes - pending.knownTotalBytes);
  }

  private positiveBytes(value: number): number | undefined {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }

  private async fileSize(filePath: string): Promise<number | undefined> {
    try {
      const stat = await fs.promises.stat(filePath);
      return stat.isFile() ? stat.size : undefined;
    } catch {
      return undefined;
    }
  }

  private async trimRecent(): Promise<void> {
    const evicted: BrowserArtifact[] = [];
    while (
      this.recent.length > MAX_RECENT_ARTIFACTS
      || this.retainedBytes > MAX_RETAINED_ARTIFACT_BYTES
    ) {
      const artifact = this.recent.shift();
      if (!artifact) break;
      evicted.push(artifact);
      this.artifactSessions.delete(artifact.id);
      for (let i = this.lateDownloads.length - 1; i >= 0; i -= 1) {
        if (this.lateDownloads[i]!.artifact.id === artifact.id) this.lateDownloads.splice(i, 1);
      }
      if (artifact.path && artifact.bytes) this.retainedBytes -= artifact.bytes;
    }
    await Promise.all(evicted.map((artifact) => (
      artifact.path ? this.removeArtifactFile(artifact.path) : Promise.resolve()
    )));
  }

  private isCaptureDirectoryActive(directory: string): boolean {
    if (this.disposed) return false;
    const normalized = path.resolve(directory);
    for (const activeDir of this.inFlightDirectories) {
      if (path.resolve(activeDir) === normalized) return true;
    }
    for (const capture of this.captures.values()) {
      if (path.resolve(capture.directory) === normalized) return true;
    }
    for (const bg of this.backgroundCaptures) {
      if (path.resolve(bg.capture.directory) === normalized) return true;
    }
    return false;
  }

  private async removeEmptyCaptureDirectories(directory: string): Promise<void> {
    if (this.isCaptureDirectoryActive(directory)) return;
    try {
      await fs.promises.rmdir(directory);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        this.logger.warn('failed to remove empty browser artifact directory', { err });
      }
      return;
    }
    try {
      await fs.promises.rmdir(path.dirname(directory));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        this.logger.warn('failed to remove empty browser artifact session directory', { err });
      }
    }
  }

  private async removeArtifactFile(filePath: string): Promise<void> {
    try {
      await fs.promises.rm(filePath, { force: true });
    } catch (err) {
      this.logger.warn('failed to remove retained browser artifact', {
        filePath,
        err,
      });
      return;
    }
    await this.removeEmptyCaptureDirectories(path.dirname(filePath));
  }

  private async cancelBackground(predicate: (capture: ArtifactCapture) => boolean): Promise<void> {
    for (const prep of this.preparingCaptures) {
      if (predicate({ webContents: prep.webContents, sessionId: prep.sessionId } as ArtifactCapture)) {
        prep.cancelled = true;
      }
    }
    for (const capture of this.captures.values()) {
      if (predicate(capture)) capture.backgroundBlocked = true;
    }
    for (let i = this.lateDownloads.length - 1; i >= 0; i -= 1) {
      const e = this.lateDownloads[i]!;
      if (predicate({ webContents: e.wc, sessionId: e.sessionId } as ArtifactCapture)) this.lateDownloads.splice(i, 1);
    }
    await Promise.all([...this.backgroundCaptures].filter((bg) => predicate(bg.capture)).map((bg) => bg.cancel()));
  }

  private attachDestroyedListener(wc: WebContents): void {
    if (this.destroyedListeners.has(wc)) return;
    const emitter = wc as unknown as { once?: (ev: string, fn: () => void) => void };
    if (typeof emitter.once !== 'function') return;
    const onDestroyed = () => {
      this.destroyedListeners.delete(wc);
      void this.clearTab(wc);
    };
    this.destroyedListeners.set(wc, onDestroyed);
    emitter.once('destroyed', onDestroyed);
  }

  private hasTabCaptureOrLateDownloads(wc: WebContents): boolean {
    if (this.captures.has(wc)) return true;
    for (const prep of this.preparingCaptures) {
      if (prep.webContents === wc) return true;
    }
    for (const bg of this.backgroundCaptures) {
      if (bg.capture.webContents === wc) return true;
    }
    return this.lateDownloads.some((entry) => entry.wc === wc);
  }

  private detachDestroyedListenerIfUnused(wc: WebContents): void {
    if (!this.hasTabCaptureOrLateDownloads(wc)) {
      this.detachDestroyedListener(wc);
    }
  }

  private detachDestroyedListener(wc: WebContents): void {
    const listener = this.destroyedListeners.get(wc);
    if (!listener) return;
    this.destroyedListeners.delete(wc);
    (wc as unknown as { removeListener?: (ev: string, fn: () => void) => void }).removeListener?.('destroyed', listener);
  }

  private async recordArtifact(
    sessionId: string,
    artifact: BrowserArtifact,
    isCancelled?: () => boolean,
    onRecorded?: () => void,
  ): Promise<boolean> {
    if (artifact.state === 'completed' && artifact.path && artifact.bytes === undefined) {
      artifact.bytes = await this.fileSize(artifact.path);
    }
    if (this.disposed || isCancelled?.()) {
      if (artifact.path) await this.removeArtifactFile(artifact.path);
      return false;
    }
    this.recent.push(artifact);
    this.artifactSessions.set(artifact.id, sessionId);
    if (artifact.path && artifact.bytes) this.retainedBytes += artifact.bytes;
    onRecorded?.();
    await this.trimRecent();
    return true;
  }

  private startBackgroundCapture(
    wc: WebContents,
    capture: ArtifactCapture,
    graceMs: number,
    timeoutMs: number,
    initialPending: ReadonlySet<PendingDownload> = new Set(),
  ): BackgroundCapture {
    this.attachDestroyedListener(wc);
    const recordJobs: Promise<void>[] = [];
    let cancelled = false;
    let completedAny = false;
    let foregroundDone = initialPending.size === 0;
    let bgDone = false;
    let closed = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const bgPending = () => capture.pending.filter((p) => !initialPending.has(p));
    const cleanupDirIfEmpty = async () => {
      if (this.disposed || (foregroundDone && bgDone && !completedAny)) {
        await this.removeDirectory(capture.directory);
        return;
      }
      if (foregroundDone && bgDone) {
        await this.removeEmptyCaptureDirectories(capture.directory);
      }
    };
    const closeWindow = () => {
      if (closed) return;
      closed = true;
      if (graceTimer) clearTimeout(graceTimer);
      capture.accepting = false;
      void (async () => {
        const trailing = bgPending();
        if (trailing.length > 0 && !cancelled && !this.disposed) {
          timeoutTimer = setTimeout(() => { for (const p of trailing) p.item.cancel(); }, timeoutMs);
          timeoutTimer.unref?.();
          await Promise.allSettled(trailing.map((p) => p.done));
          clearTimeout(timeoutTimer);
        }
        await Promise.allSettled(recordJobs);
        bgDone = true;
        this.backgroundCaptures.delete(bg);
        this.detachDestroyedListenerIfUnused(wc);
        await cleanupDirIfEmpty();
      })();
    };
    const bg: BackgroundCapture = {
      capture,
      closeWindow,
      markForegroundDone: async (fgCompleted) => {
        foregroundDone = true;
        if (fgCompleted) completedAny = true;
        await cleanupDirIfEmpty();
      },
      cancel: async () => {
        cancelled = true;
        closed = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        capture.accepting = false;
        this.backgroundCaptures.delete(bg);
        this.detachDestroyedListenerIfUnused(wc);
        for (const p of bgPending()) p.item.cancel();
        await Promise.allSettled(recordJobs);
        bgDone = true;
        await cleanupDirIfEmpty();
      },
    };
    capture.onDone = (pending, artifact) => {
      if (initialPending.has(pending)) return;
      if (cancelled || this.disposed) return;
      recordJobs.push(this.recordArtifact(capture.sessionId, artifact, () => cancelled, () => {
        if (artifact.state === 'completed') completedAny = true;
        this.lateDownloads.push({ wc, sessionId: capture.sessionId, artifact, opToken: capture.opToken });
      }).then(() => undefined));
    };
    this.backgroundCaptures.add(bg);
    graceTimer = setTimeout(closeWindow, graceMs);
    graceTimer.unref?.();
    return bg;
  }

  private async removeDirectory(directory: string): Promise<void> {
    try {
      await fs.promises.rm(directory, { recursive: true, force: true });
    } catch (err) {
      this.logger.warn('failed to clean browser artifact directory', { err });
    }
  }
}
