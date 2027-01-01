import { createHash } from 'node:crypto';
import {
  ClipboardSync,
  clipboardWriteDigests,
  clipboardSyncErrorCode,
  clipboardSyncFailure,
  parseClipboardContent,
  type ClipboardSyncBaseline,
  type ClipboardSyncFailure,
  type ClipboardSyncIntent,
  type LocalClipboardReadCache,
  type RemoteDesktopCapabilities,
  type RemoteDesktopRequest,
} from '@cindy/device-link';
import type { RemoteViewerPreferences, RemoteViewerSafety } from '../../shared/remoteDesktopViewer';

export interface ViewerClipboard {
  version(current: () => boolean): Promise<string>;
  stop?(): void;
  read(current: () => boolean, includeConcealed?: boolean): Promise<string>;
  clear?(version: string, current: () => boolean): Promise<string>;
  emptyIsCleared?(): boolean;
  write(json: string, version: string | undefined, current: () => boolean): Promise<string>;
}

const VIEWER_CLIPBOARD_UNAVAILABLE = 'DESKTOP_VIEWER_CLIPBOARD_UNAVAILABLE';

function clipboardDigest(json: string): string {
  const c = parseClipboardContent(json);
  return createHash('sha256')
    .update(JSON.stringify([c.text, c.html, c.rtf, c.url, c.png]))
    .digest('hex');
}

export type ViewerClipboardFailure = ClipboardSyncFailure;

export function viewerClipboardFailure(error: unknown, failures: number): ViewerClipboardFailure {
  return clipboardSyncFailure(error, failures);
}

export class ViewerSafety {
  constructor(
    private readonly clipboardPeers: () => ViewerSafety[] = () => [],
    private readonly manualClipboardPending: () => boolean = () => false,
    private readonly activeClipboardLease: () => string | null = () => null,
  ) {}

  private clipboard: ViewerClipboard | undefined;
  private syncingClipboard = false;
  private revision = 0;
  private inflight: Promise<RemoteViewerSafety> | null = null;
  private settled: Promise<void> = Promise.resolve();
  async pause(): Promise<void> {
    this.invalidate();
    await this.settled;
  }
  idle(): Promise<void> {
    return this.settled;
  }
  pendingClipboard(): Promise<void> | undefined {
    const active = this.syncingClipboard ? this : this.clipboardPeers().find(peer => peer.syncingClipboard);
    return active?.idle();
  }
  wake(): void {
    this.retryAt = 0;
    this.failures = 0;
  }
  private baseline: ClipboardSyncBaseline = { local: '', remote: '' };
  private localReadCache: LocalClipboardReadCache = {};
  private applied = new Map<string, boolean>();
  private notices = new Map<string, string>();
  private clipboardNoticeVersion = 0;
  private retryAt = 0;
  private failures = 0;
  private privacyActive = false;
  private localPermissionDenied = false;
  invalidate(resetBaseline = false): void {
    this.revision++;
    this.clipboard?.stop?.();
    this.applied.clear();
    this.notices.clear();
    this.privacyActive = false;
    this.localPermissionDenied = false;
    this.retryAt = 0;
    this.failures = 0;
    if (resetBaseline) this.resetClipboardBaseline();
  }
  resetClipboardBaseline(): void {
    this.baseline = { local: '', remote: '' };
    this.localReadCache = {};
  }
  recordMacPaste(pasted: { json: string; local: string } | undefined): void {
    if (!pasted) {
      this.resetClipboardBaseline();
      for (const peer of this.clipboardPeers()) peer.resetClipboardBaseline();
      return;
    }
    this.baseline = {
      local: pasted.local, remote: this.baseline.remote, initial: 'manual-paste',
      ...clipboardWriteDigests(pasted.json, clipboardDigest, 'darwin'),
    };
    this.shareClipboardBaseline('manual');
  }
  private shareClipboardBaseline(source: 'manual' | 'sync'): void {
    const { syncedCopy, ...baseline } = this.baseline;
    for (const peer of this.clipboardPeers()) {
      const lease = syncedCopy && peer.activeClipboardLease();
      peer.baseline = {
        ...baseline,
        remote: source === 'sync' ? baseline.remote : peer.baseline.remote,
        syncedCopy: syncedCopy && lease ? { side: syncedCopy.side, lease } : undefined,
      };
    }
  }
  private inheritClipboardDigests(): void {
    const baseline = this.baseline;
    const peers = this.clipboardPeers().map(peer => peer.baseline);
    const match = peers.find(peer =>
      !peer.initial && peer.local === baseline.local && peer.remote === baseline.remote &&
      peer.localDigest && peer.remoteDigest,
    );
    const local = match ?? peers.find(peer => peer.local === baseline.local && peer.localDigest);
    const remote = match ?? peers.find(peer => peer.remote === baseline.remote && peer.remoteDigest);
    if (local) {
      baseline.localDigest = local.localDigest;
      baseline.remoteEchoDigest = local.remoteEchoDigest;
    }
    if (remote) baseline.remoteDigest = remote.remoteDigest;
    if (match) baseline.initial = false;
    else if (local || remote) baseline.initial = 'partial';
  }
  snapshot(): RemoteViewerSafety {
    return {
      privacyActive: this.privacyActive,
      notice:
        this.notices.get('privacyScreen') ??
        this.notices.get('hostMute') ??
        this.notices.get('clipboardSync') ??
        null,
      clipboardProgress: null,
      clipboardNoticeVersion: this.clipboardNoticeVersion,
    };
  }
  private clearClipboardErrorNotice(): void {
    const current = this.notices.get('clipboardSync');
    if (
      current === 'clipboardSyncFailed' ||
      (current === 'clipboardSyncPermission' && !this.localPermissionDenied)
    )
      this.notices.delete('clipboardSync');
  }
  private recordClipboardFailure(error: unknown): void {
    const failure = viewerClipboardFailure(error, this.failures);
    if (!failure.transient) this.failures++;
    if (failure.code === 'DESKTOP_CLIPBOARD_UNAVAILABLE') {
      this.applied.delete('clipboardSync');
      this.clearClipboardErrorNotice();
    }
    if (failure.notice) this.notices.set('clipboardSync', failure.notice);
    this.retryAt = failure.delay === null ? Infinity : Date.now() + failure.delay;
  }
  async tick(options: {
    lease: string;
    caps: RemoteDesktopCapabilities;
    preferences: RemoteViewerPreferences;
    current(): boolean;
    clipboardCurrent(): boolean;
    clipboard?: ViewerClipboard;
    intent?: ClipboardSyncIntent;
    request<T>(request: RemoteDesktopRequest, check: () => void): Promise<T>;
  }): Promise<RemoteViewerSafety> {
    if (this.inflight) {
      if (!options.intent) return this.inflight;
      while (this.inflight) {
        await this.inflight.catch(() => {});
      }
      this.wake();
    }
    if (!options.current()) return this.snapshot();
    this.clipboard = options.clipboard;
    let settle!: () => void;
    this.settled = new Promise((resolve) => {
      settle = resolve;
    });
    this.inflight = this.pass(options).finally(() => {
      this.syncingClipboard = false;
      this.inflight = null;
      settle();
    });
    return this.inflight;
  }
  private async pass(options: {
    lease: string;
    caps: RemoteDesktopCapabilities;
    preferences: RemoteViewerPreferences;
    current(): boolean;
    clipboardCurrent(): boolean;
    clipboard?: ViewerClipboard;
    intent?: ClipboardSyncIntent;
    request<T>(request: RemoteDesktopRequest, check: () => void): Promise<T>;
  }): Promise<RemoteViewerSafety> {
    const revision = this.revision;
    const valid = () => revision === this.revision && options.current();
    const check = () => {
      if (!valid()) throw new Error('DESKTOP_STOPPED');
    };
    const request = <T>(message: RemoteDesktopRequest) => options.request<T>(message, check);
    const { caps, lease, preferences } = options;
    for (const op of ['privacyScreen', 'hostMute', 'clipboardSync'] as const) {
      const enabled = op === 'clipboardSync' ? true : preferences[op];
      if (!caps[op]) continue;
      if (op === 'clipboardSync') {
        for (;;) {
          if (!valid() || Date.now() < this.retryAt || this.manualClipboardPending()) return this.snapshot();
          const pending = this.pendingClipboard();
          if (!pending) break;
          if (!options.intent) return this.snapshot();
          await pending;
        }
        this.syncingClipboard = true;
      }
      if (this.applied.get(op) === enabled) continue;
      try {
        check();
        const result = await request<{ enabled?: boolean }>({
          op,
          lease,
          enabled,
          ...(op === 'privacyScreen' ? { lockOnExit: preferences.lockOnExit } : {}),
        });
        check();
        this.applied.set(op, enabled);
        if (op === 'privacyScreen') this.privacyActive = result.enabled === true;
        this.notices.delete(op);
      } catch (error) {
        if (!valid()) return this.snapshot();
        if (op === 'clipboardSync') this.recordClipboardFailure(error);
        else {
          this.notices.set(
            op,
            op === 'privacyScreen'
              ? clipboardSyncErrorCode(error) === 'DESKTOP_ACCESSIBILITY_REQUIRED'
                ? 'privacyPermissionRequired'
                : 'privacyFailed'
              : 'hostMuteFailed',
          );
          this.applied.set(op, enabled);
        }
      }
    }
    if (
      !this.syncingClipboard ||
      !options.clipboard ||
      this.applied.get('clipboardSync') !== true ||
      this.manualClipboardPending() ||
      !options.clipboardCurrent()
    )
      return this.snapshot();
    const baseline = this.baseline;
    const current = () => baseline === this.baseline && valid() && options.clipboardCurrent();
    const clipboardCheck = () => {
      if (!current()) throw new Error('DESKTOP_STOPPED');
    };
    const local = <T>(work: Promise<T>) =>
      work.catch((error: unknown) => {
        throw error instanceof Error && error.message === 'DESKTOP_CLIPBOARD_UNAVAILABLE'
          ? new Error(VIEWER_CLIPBOARD_UNAVAILABLE)
          : error;
      });
    const clear = options.clipboard.clear;
    const engine = new ClipboardSync(
      {
        lease,
        current,
        inline: caps.clipboardInline === true,
        request: (message) => options.request(message, clipboardCheck),
        localVersion: () => local(options.clipboard!.version(current)),
        readLocal: (includeConcealed) => local(options.clipboard!.read(current, includeConcealed)),
        ...(clear ? { clearLocal: (version: string) => local(clear(version, current)) } : {}),
        localEmptyIsCleared: options.clipboard.emptyIsCleared?.() === true,
        remoteClear: caps.clipboardClear === true,
        remoteEmptyIsCleared: caps.clipboardEmptyIsCleared === true,
        writeLocal: (json, version) => local(options.clipboard!.write(json, version, current)),
        localReadCache: this.localReadCache,
        trace: (stage, code) => {
          if (!valid()) return;
          const committed = stage === 'phone-to-computer-complete' ||
            stage === 'computer-to-phone-complete' || stage === 'content-cleared';
          const converged = stage === 'unchanged-content' && baseline.localDigest &&
            baseline.localDigest === baseline.remoteDigest;
          if ((committed || converged) && current()) this.shareClipboardBaseline('sync');
          if (stage === 'content-skipped' && code === 'CLIPBOARD_TOO_LONG') {
            this.notices.set('clipboardSync', 'clipboardSyncTooLarge');
          } else if (stage === 'permission-denied') {
            this.localPermissionDenied = true;
            this.notices.set('clipboardSync', 'clipboardSyncPermission');
          } else if (stage === 'phone-read-complete') {
            this.localPermissionDenied = false;
            if (this.notices.get('clipboardSync') === 'clipboardSyncPermission')
              this.notices.delete('clipboardSync');
          } else if (stage === 'phone-to-computer-complete') {
            this.localPermissionDenied = false;
            this.notices.delete('clipboardSync');
          } else if (committed || stage === 'unchanged-content' || stage === 'content-empty') {
            if (
              this.notices.get('clipboardSync') !== 'clipboardSyncPermission' ||
              !this.localPermissionDenied
            )
              this.notices.delete('clipboardSync');
          }
        },
        digest: clipboardDigest,
        remotePlatform: caps.platform,
      },
      baseline,
    );
    const { local: previousLocal, remote: previousRemote } = this.baseline;
    try {
      await engine.tick(options.intent);
      if (current()) {
        if (!previousRemote && !options.intent && baseline.initial) this.inheritClipboardDigests();
        this.clearClipboardErrorNotice();
        this.failures = 0;
      }
    } catch (error) {
      if (!current()) return this.snapshot();
      this.recordClipboardFailure(error);
    }
    if (
      current() &&
      (this.baseline.local !== previousLocal || this.baseline.remote !== previousRemote) &&
      ['clipboardSyncTooLarge', 'clipboardSyncPermission'].includes(
        this.notices.get('clipboardSync') ?? '',
      )
    )
      this.clipboardNoticeVersion++;
    return this.snapshot();
  }
}
