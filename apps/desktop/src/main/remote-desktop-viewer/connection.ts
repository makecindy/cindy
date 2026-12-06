import {
  handoffWindowCapabilities,
  liveScreenCapabilities,
  isRemoteDesktopChannelRequest,
  parseRemoteDesktopRequest,
  remoteDesktopChannelTimeoutMs,
  remoteDesktopVideoSettingsWire,
  isDesktopAttemptId,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  type RemoteDesktopRequest,
  type RemoteDesktopLease,
  type RemoteDesktopCapabilities,
  type RemoteClipboardFileEntry,
  transferClipboardContent,
} from '@cindy/device-link';
import type {
  RemoteViewerReply,
  RemoteViewerTarget,
  RemoteViewerState,
} from '../../shared/remoteDesktopViewer.js';
import {
  DEFAULT_VIEWER_PREFERENCES,
  parseRememberedViewerResolution,
  parseRemoteViewerChannelOutcome,
  type RemoteViewerChannelOutcome,
  type RememberedViewerResolution,
  type RemoteViewerPreferences,
  type RemoteViewerSafety,
} from '../../shared/remoteDesktopViewer.js';
import { ViewerSafety, type ViewerClipboard } from './safety.js';
import type { ViewerCredentials } from './credentials.js';

/** After the window leaves the foreground, one last pass may still read the local clipboard. */
const CLIPBOARD_GRACE_MS = 1000;

/** Main owns the target, account generation and lease for one lightweight viewer.
 * A destroyed/hidden window cannot leave late starts or inputs alive. No closeLink.
 */
export class RemoteViewerConnection {
  target: RemoteViewerTarget | null = null;
  active = false;
  generation = 0;
  private owner = '';
  private lease: string | null = null;
  private starting: { lockScreen: boolean } | null = null;
  private pending = 0;
  private attempted = false;
  private mediaAttempt: string | null = null;
  private controlling = false;
  private wantsControl = false;
  private controlGeneration = 0;
  private controlPending = false;
  private clipboardPending: object | null = null;
  private lifecycle: Promise<void> | null = null;
  private caps: RemoteDesktopCapabilities | null = null;
  private preferencesValue = { ...DEFAULT_VIEWER_PREFERENCES };
  private safetyState = new ViewerSafety();
  private clipboardProgress: number | null = null;
  private clipboardGrace = 0;
  private channelRequests = new Map<string, (outcome: RemoteViewerChannelOutcome) => void>();
  private channelRequestId = 0;
  constructor(
    private readonly deps: {
      owner(): string;
      request(deviceId: string, request: RemoteDesktopRequest, check: () => void): Promise<unknown>;
      readClipboard(): string;
      writeClipboard(value: string): void;
      clipboard?: ViewerClipboard;
      /** Optional file-clipboard handoff when both ends advertise `clipboardFiles: true`. */
      clipboardFiles?: {
        readLocalFiles(): string[];
        receiveRemoteFiles(deviceId: string, files: RemoteClipboardFileEntry[]): Promise<void>;
        sendLocalFiles(deviceId: string, paths: string[]): Promise<void>;
      };
      credentials?: Pick<ViewerCredentials, 'run' | 'dispose'>;
      focused?(): boolean;
      preferences?(device: string): RemoteViewerPreferences;
      savePreferences?(
        device: string,
        patch: Partial<RemoteViewerPreferences>,
      ): Promise<RemoteViewerPreferences>;
      /** Hands a request to the viewer window's media data channel; false when it cannot. */
      channel?(generation: number, id: string, request: RemoteDesktopRequest): boolean;
      resolution?(device: string, display: string): RememberedViewerResolution | null;
      saveResolution?(
        device: string,
        display: string,
        value: RememberedViewerResolution | null,
      ): Promise<void>;
    },
  ) {}
  bind(target: RemoteViewerTarget): void {
    const owner = this.deps.owner();
    const samePeer = this.owner === owner && this.target?.deviceId === target.deviceId;
    this.deactivate();
    if (!samePeer) this.lifecycle = null;
    this.owner = owner;
    this.target = target;
    this.attempted = false;
    this.caps = null;
    this.preferencesValue = this.deps.preferences?.(target.deviceId) ?? {
      ...DEFAULT_VIEWER_PREFERENCES,
    };
    this.safetyState.invalidate(true);
  }
  isCurrentOwner(): boolean {
    return this.owner === this.deps.owner();
  }
  updateTargetName(name: string): void {
    if (this.target) this.target = { ...this.target, name };
  }
  snapshot(): RemoteViewerState {
    return {
      target: this.target,
      active: this.active,
      generation: this.generation,
      resume: this.attempted,
    };
  }
  setActive(active: boolean): void {
    if (this.owner !== this.deps.owner()) {
      this.deactivate();
      this.target = null;
      return;
    }
    if (!active) {
      if (this.active) this.deactivate();
      return;
    }
    this.active = Boolean(this.target);
  }
  check(generation: number): void {
    if (
      !this.active ||
      !this.target ||
      generation !== this.generation ||
      this.owner !== this.deps.owner()
    )
      throw new Error('DESKTOP_STOPPED');
  }
  beginMedia(generation: number, attempt: unknown): string {
    this.check(generation);
    const target = this.target;
    if (!target || !this.lease || !isDesktopAttemptId(attempt))
      throw new Error('DESKTOP_VIDEO_STOPPED');
    this.mediaAttempt = attempt;
    return target.deviceId;
  }
  checkMedia(generation: number, attempt: unknown): void {
    this.check(generation);
    if (!this.mediaAttempt || attempt !== this.mediaAttempt)
      throw new Error('DESKTOP_VIDEO_STOPPED');
  }
  /** Renderer replacement revokes authority immediately but must not bypass same-peer cleanup. */
  private serializeLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    let pending: Promise<T>;
    try {
      pending = this.lifecycle ? this.lifecycle.then(operation) : operation();
    } catch (error) {
      return Promise.reject(error);
    }
    const settled = () => {
      if (this.lifecycle === tail) this.lifecycle = null;
    };
    const tail = pending.then(settled, settled);
    this.lifecycle = tail;
    return pending;
  }
  deactivate(lockScreen = false): void {
    this.safetyState.invalidate();
    this.clipboardProgress = null;
    this.deps.credentials?.dispose();
    this.generation++;
    this.active = false;
    const lease = this.lease,
      target = this.target,
      owner = this.owner;
    this.lease = null;
    this.mediaAttempt = null;
    this.controlling = false;
    this.wantsControl = false;
    this.controlPending = false;
    this.controlGeneration++;
    this.clipboardPending = null;
    this.starting = null;
    // Their media peer belongs to the retired viewer; the outcome is unknown.
    for (const settle of [...this.channelRequests.values()])
      settle({ kind: 'error', code: 'INVOKE_TIMEOUT' });
    if (lease && target && owner === this.deps.owner())
      void this.serializeLifecycle(() =>
        this.deps.request(
          target.deviceId,
          { op: 'stop', lease, ...(lockScreen ? { lockScreen: true } : {}) },
          () => {
            if (owner !== this.deps.owner()) throw new Error('DESKTOP_STOPPED');
          },
        ),
      ).catch(() => {});
  }
  async request(
    generation: number,
    value: unknown,
    mediaAttempt?: string,
  ): Promise<RemoteViewerReply> {
    try {
      this.check(generation);
      const request = parseRemoteDesktopRequest(value);
      const check = () =>
        request.op === 'offer' || request.op === 'ice'
          ? this.checkMedia(generation, mediaAttempt)
          : this.check(generation);
      check();
      if ('lease' in request && request.lease !== this.lease)
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (request.op === 'start' && this.starting) throw new Error('DESKTOP_BUSY');
      // The window decides whether this is a 代输入 window view; the page cannot widen or swap it.
      if (request.op === 'start' && request.handoff !== this.target?.handoff)
        throw new Error('DESKTOP_UNAVAILABLE');
      // Likewise a device screen: the page shows exactly the one this window was opened for.
      if (
        request.op === 'start' &&
        (request.screen?.plugin !== this.target?.screen?.plugin ||
          request.screen?.pluginIdentity !== this.target?.screen?.pluginIdentity ||
          request.screen?.id !== this.target?.screen?.id)
      )
        throw new Error('DESKTOP_UNAVAILABLE');
      // Clipboard contents and credentials are handled only by dedicated Main adapters.
      if (
        request.op === 'clipboard' ||
        request.op === 'clipboardContent' ||
        request.op === 'presentation' ||
        (request.op === 'stop' && request.lockScreen)
      )
        throw new Error('DESKTOP_UNAVAILABLE');
      if (this.pending >= 12) throw new Error('DESKTOP_INPUT_BUSY');
      const target = this.target!,
        owner = this.owner;
      const isStart = request.op === 'start';
      const isControl = request.op === 'control';
      // Start and display changes may grant control within the same request
      // (`autoControl`); their reply is a control confirmation like `control`.
      const grantsControl = 'control' in request && request.control === true;
      const confirmsControl = isControl || grantsControl;
      if (confirmsControl || request.op === 'stop' || isStart) {
        this.safetyState.invalidate();
        this.controlGeneration++;
        this.wantsControl = isControl ? request.enabled : grantsControl;
        this.controlling = false;
        if (!confirmsControl) this.controlPending = false;
      }
      const controlGeneration = this.controlGeneration;
      const controlPendingAtStart = this.controlPending;
      if (confirmsControl) this.controlPending = true;
      const starting = isStart ? { lockScreen: false } : null;
      if (isStart) this.starting = starting;
      this.pending++;
      try {
        const execute = async () => {
          check();
          if ('lease' in request && request.lease !== this.lease)
            throw new Error('DESKTOP_LEASE_EXPIRED');
          if (isStart) this.attempted = true;
          // Parsing normalizes offer settings to `quality`; older hosts still
          // require the legacy `bitrate`, so restore the wire shape before sending.
          const outgoing =
            request.op === 'offer' && request.settings
              ? { ...request, settings: remoteDesktopVideoSettingsWire(request.settings) }
              : (request.op === 'start' || request.op === 'heartbeat') && !target.screen
                ? {
                    ...request,
                    lockOnExit: this.preferencesValue.lockOnExit,
                    ...(this.caps?.idleLock && !target.handoff
                      ? { idleTimeoutMinutes: this.preferencesValue.idleTimeoutMinutes }
                      : {}),
                  }
                : request;
          const result = await this.send(outgoing, check);
          if (request.op === 'capabilities') {
            check();
            const caps = result as RemoteDesktopCapabilities;
            // A window view never runs whole-desktop safety features (masks, mute, clipboard sync).
            // Nor does a device screen: nothing on it acts on the computer itself.
            this.caps =
              target.handoff && caps?.handoffWindow
                ? handoffWindowCapabilities(caps)
                : target.screen && caps?.liveScreens
                  ? liveScreenCapabilities(caps)
                  : caps;
          }
          if (isStart) {
            const lease = result as RemoteDesktopLease;
            if (!lease || typeof lease.lease !== 'string') throw new Error('DESKTOP_UNAVAILABLE');
            if (!this.active || generation !== this.generation || owner !== this.deps.owner()) {
              if (owner === this.deps.owner())
                await this.deps
                  .request(
                    target.deviceId,
                    {
                      op: 'stop',
                      lease: lease.lease,
                      ...(starting?.lockScreen ? { lockScreen: true } : {}),
                    },
                    () => {
                      if (owner !== this.deps.owner()) throw new Error('DESKTOP_STOPPED');
                    },
                  )
                  .catch(() => {});
              throw new Error('DESKTOP_STOPPED');
            }
            if (this.lease !== lease.lease) this.mediaAttempt = null;
            this.lease = lease.lease;
          }
          this.check(generation);
          if (
            controlGeneration === this.controlGeneration &&
            (confirmsControl ||
              (request.op === 'heartbeat' && !controlPendingAtStart && !this.controlPending))
          ) {
            const wasControlling = this.controlling;
            this.controlling =
              this.wantsControl &&
              !!result &&
              typeof result === 'object' &&
              'controlling' in result &&
              result.controlling === true;
            if (wasControlling && !this.controlling) this.safetyState.invalidate();
          }
          if (request.op === 'stop' && this.lease === request.lease) {
            this.lease = null;
            this.mediaAttempt = null;
          }
          return result;
        };
        const result = await (isStart || request.op === 'stop'
          ? this.serializeLifecycle(execute)
          : execute());
        return { ok: true, result };
      } finally {
        this.pending--;
        if (confirmsControl && controlGeneration === this.controlGeneration)
          this.controlPending = false;
        if (generation === this.generation && isStart) this.starting = null;
      }
    } catch (error) {
      return viewerFailure(error);
    }
  }
  async clipboard(generation: number, action: unknown): Promise<RemoteViewerReply> {
    const transfer = {};
    try {
      this.check(generation);
      const lease = this.lease;
      if (!lease) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (!this.controlling) throw new Error('DESKTOP_VIEW_ONLY');
      if (this.clipboardPending) throw new Error('DESKTOP_CLIPBOARD_BUSY');
      this.clipboardPending = transfer;
      const controlGeneration = this.controlGeneration;
      const check = () => {
        this.check(generation);
        if (this.lease !== lease) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (!this.controlling || controlGeneration !== this.controlGeneration)
          throw new Error('DESKTOP_VIEW_ONLY');
      };
      if (action !== 'copy' && action !== 'paste') throw new Error('INVALID_REQUEST');
      const supportsClipboardFiles = Boolean(
        this.caps?.clipboardFiles && this.deps.clipboardFiles,
      );
      if (action === 'paste' && supportsClipboardFiles) {
        const localFiles = this.deps.clipboardFiles!.readLocalFiles();
        if (localFiles.length > 0) {
          await this.safetyState.pause();
          check();
          await this.deps.clipboardFiles!.sendLocalFiles(this.target!.deviceId, localFiles);
          check();
          return { ok: true, result: { handedOffFiles: localFiles.length } };
        }
      }
      if (this.caps?.clipboardContent && this.deps.clipboard) {
        const current = () => {
          try {
            check();
            return true;
          } catch {
            return false;
          }
        };
        await this.safetyState.pause();
        check();
        this.clipboardProgress = 0;
        let handedOffFiles = 0;
        await transferClipboardContent(
          action,
          lease,
          async (message) => {
            check();
            const result = await this.deps.request(this.target!.deviceId, message, check);
            check();
            return result as never;
          },
          check,
          {
            read: () => this.deps.clipboard!.read(current),
            write: async (json) => {
              await this.deps.clipboard!.write(json, undefined, current);
            },
            progress: (done, total) => {
              if (current()) this.clipboardProgress = done / total;
            },
            ...(supportsClipboardFiles
              ? {
                  acceptFiles: true,
                  onFiles: async (files) => {
                    handedOffFiles = files.length;
                    await this.deps.clipboardFiles!.receiveRemoteFiles(
                      this.target!.deviceId,
                      files,
                    );
                  },
                }
              : {}),
          },
        );
        if (handedOffFiles > 0) return { ok: true, result: { handedOffFiles } };
      } else if (action === 'copy') {
        const result = (await this.deps.request(
          this.target!.deviceId,
          { op: 'clipboard', lease, action: 'copy' },
          check,
        )) as { text?: unknown };
        check();
        if (typeof result.text !== 'string') throw new Error('CLIPBOARD_UNSUPPORTED');
        if (!result.text) throw new Error('CLIPBOARD_EMPTY');
        if (result.text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS)
          throw new Error('CLIPBOARD_TOO_LONG');
        this.deps.writeClipboard(result.text);
      } else if (action === 'paste') {
        const text = this.deps.readClipboard();
        if (!text) throw new Error('CLIPBOARD_EMPTY');
        if (text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) throw new Error('CLIPBOARD_TOO_LONG');
        await this.deps.request(
          this.target!.deviceId,
          { op: 'clipboard', lease, action: 'paste', text },
          check,
        );
        check();
      } else throw new Error('INVALID_REQUEST');
      return { ok: true, result: null };
    } catch (error) {
      return viewerFailure(error);
    } finally {
      if (this.clipboardPending === transfer) {
        this.clipboardPending = null;
        this.clipboardProgress = null;
      }
    }
  }
  async preferences(
    generation: number,
    patch?: Partial<RemoteViewerPreferences>,
  ): Promise<RemoteViewerPreferences> {
    this.check(generation);
    if (patch !== undefined) {
      if (!this.deps.savePreferences) throw new Error('DESKTOP_UNAVAILABLE');
      const value = await this.deps.savePreferences(this.target!.deviceId, patch);
      this.check(generation);
      const safetyChanged =
        value.privacyScreen !== this.preferencesValue.privacyScreen ||
        value.hostMute !== this.preferencesValue.hostMute ||
        value.clipboardSync !== this.preferencesValue.clipboardSync;
      const reset = value.clipboardSync !== this.preferencesValue.clipboardSync;
      this.preferencesValue = value;
      if (safetyChanged) this.safetyState.invalidate(reset);
      if (
        (patch.lockOnExit !== undefined || patch.idleTimeoutMinutes !== undefined) &&
        this.lease
      ) {
        // Saving is local; a slow or failed sync must not leave the switch
        // showing the old value. Regular heartbeats also carry this policy.
        void this.request(generation, { op: 'heartbeat', lease: this.lease });
      }
    }
    return { ...this.preferencesValue };
  }
  /**
   * Main still decides and checks every request; small ones only ride the
   * viewer window's live media data channel instead of the relay. Anything the
   * window did not send uses the relay, and a sent request is never replayed.
   */
  private async send(request: RemoteDesktopRequest, check: () => void): Promise<unknown> {
    const deviceId = this.target!.deviceId;
    if (
      !this.deps.channel ||
      this.caps?.channelRequests !== true ||
      (request.op === 'heartbeat' && this.caps.signalingContinuity !== true) ||
      !('lease' in request) ||
      request.lease !== this.lease ||
      !isRemoteDesktopChannelRequest(request)
    )
      return this.deps.request(deviceId, request, check);
    check();
    const generation = this.generation;
    const id = `${generation}-${++this.channelRequestId}`;
    const outcome = await new Promise<RemoteViewerChannelOutcome>((resolve) => {
      const timer = setTimeout(
        () => settle({ kind: 'error', code: 'INVOKE_TIMEOUT' }),
        remoteDesktopChannelTimeoutMs(request),
      );
      const settle = (value: RemoteViewerChannelOutcome) => {
        if (this.channelRequests.get(id) !== settle) return;
        this.channelRequests.delete(id);
        clearTimeout(timer);
        resolve(value);
      };
      this.channelRequests.set(id, settle);
      if (!this.deps.channel!(generation, id, request)) settle({ kind: 'relay' });
    });
    if (outcome.kind === 'result') return outcome.value;
    if (outcome.kind === 'error') throw new Error(outcome.code);
    return this.deps.request(deviceId, request, check);
  }
  /** The viewer window's answer for a request handed to its data channel. */
  channelReply(generation: number, id: unknown, outcome: unknown): void {
    this.check(generation);
    const parsed = parseRemoteViewerChannelOutcome(outcome);
    if (typeof id !== 'string' || !parsed) throw new Error('INVALID_REQUEST');
    this.channelRequests.get(id)?.(parsed);
  }
  /** Remembered display choice for one monitor of the bound target. */
  async resolution(
    generation: number,
    displayId: unknown,
    value?: unknown,
  ): Promise<RememberedViewerResolution | null> {
    this.check(generation);
    // Only monitors this target reported; the payload never chooses the device.
    if (
      typeof displayId !== 'string' ||
      !this.caps?.displays.some((display) => display.id === displayId)
    )
      throw new Error('INVALID_REQUEST');
    if (value === undefined)
      return this.deps.resolution?.(this.target!.deviceId, displayId) ?? null;
    const parsed = value === null ? null : parseRememberedViewerResolution(value);
    if (value !== null && !parsed) throw new Error('INVALID_REQUEST');
    if (!this.deps.saveResolution) throw new Error('DESKTOP_UNAVAILABLE');
    await this.deps.saveResolution(this.target!.deviceId, displayId, parsed);
    this.check(generation);
    return parsed;
  }
  private focused(): boolean {
    return this.deps.focused?.() ?? true;
  }
  /**
   * Focus only decides when this window reads its own clipboard; the computer's
   * sync stays enabled for the whole control session. Regaining focus syncs at
   * once; leaving runs one pass at once (so a copy made on the computer arrives
   * here before the user pastes). New local reads stay
   * allowed for CLIPBOARD_GRACE_MS after the blur, not just for that pass: a
   * copy chord's delayed pull (about 200 ms after the key) may land after it.
   */
  async focusChanged(): Promise<void> {
    const generation = this.generation;
    const live = () => this.active && generation === this.generation;
    if (this.focused()) {
      // Wake only after in-flight work settles: its failure would re-arm the backoff.
      await this.safetyState.idle();
      this.safetyState.wake();
      if (live()) await this.safety(generation).catch(() => {});
      return;
    }
    this.clipboardGrace = Date.now() + CLIPBOARD_GRACE_MS;
    await this.safetyState.idle();
    if (!live() || this.focused()) return;
    await this.safety(generation).catch(() => {});
    // No blur cleanup: idle() waiters may already have started the delayed
    // copy pass. The grace gates new passes; ClipboardCounter retires itself
    // when idle. Only authority changes cancel work already admitted.
  }
  /** A copy or paste in the picture: sync now instead of at the next poll. */
  async syncClipboard(generation: number): Promise<RemoteViewerSafety> {
    this.check(generation);
    await this.safetyState.idle();
    this.safetyState.wake();
    return this.safety(generation);
  }
  async safety(generation: number, retry = false): Promise<RemoteViewerSafety> {
    this.check(generation);
    if (retry) this.safetyState.invalidate(true);
    const lease = this.lease,
      revision = this.controlGeneration;
    const current = () => {
      try {
        this.check(generation);
        return this.controlling && this.lease === lease && this.controlGeneration === revision;
      } catch {
        return false;
      }
    };
    // Focus and blur grace only admit a pass. Once admitted it finishes across
    // focus changes and deadline expiry; authority and manual transfers still
    // invalidate it through current()/clipboardPending.
    const clipboardAllowed = this.focused() || Date.now() < this.clipboardGrace;
    const value =
      lease && this.caps
        ? await this.safetyState.tick({
            lease,
            caps: this.caps,
            preferences: { ...this.preferencesValue },
            current,
            clipboardCurrent: () => current() && !this.clipboardPending && clipboardAllowed,
            clipboard: this.deps.clipboard,
            request: async (message, check) => {
              check();
              const result = await this.send(message, check);
              check();
              return result as never;
            },
          })
        : this.safetyState.snapshot();
    this.check(generation);
    return { ...value, clipboardProgress: this.clipboardProgress };
  }
  async credential(generation: number, action: unknown, enabled: unknown) {
    this.check(generation);
    // A device screen never unlocks or signs in to the computer that shows it.
    if (!this.deps.credentials || this.target?.screen) throw new Error('CREDENTIAL_UNAVAILABLE');
    return this.deps.credentials.run(
      this.target!.deviceId,
      this.caps?.platform,
      action,
      enabled,
      () => {
        this.check(generation);
      },
    );
  }
  close(generation: number): void {
    this.check(generation);
    // Every end, including this computer locking or sleeping, protects the remote one
    // only as 「退出后保护电脑」 says; the host covers rather than locks where it can.
    const lockScreen =
      !this.target?.handoff &&
      !this.target?.screen &&
      this.preferencesValue.lockOnExit &&
      this.caps?.lockOnExit === true;
    // A start reply may arrive after close. Its own cleanup must retain the
    // explicit exit policy even if this window has already opened a new target.
    if (this.starting) this.starting.lockScreen = lockScreen;
    // Retire local authority now. Cleanup remains serialized with a later
    // start for this peer, but its network outcome never gates window close.
    this.deactivate(lockScreen);
  }
}

/** Only stable codes cross the dedicated bridge; never raw IPC/OS error text. */
export function viewerFailure(error: unknown): RemoteViewerReply {
  const value = error instanceof Error ? error.message : '';
  const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(value) ? value : 'DESKTOP_UNAVAILABLE';
  return { ok: false, code };
}
