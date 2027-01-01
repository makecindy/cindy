import {
  handoffWindowCapabilities,
  liveScreenCapabilities,
  isRemoteDesktopChannelRequest,
  parseRemoteDesktopRequest,
  remoteDesktopChannelTimeoutMs,
  remoteDesktopVideoSettingsWire,
  isDesktopAttemptId,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  type ClipboardSyncIntent,
  type RemoteDesktopRequest,
  type RemoteDesktopLease,
  type RemoteDesktopCapabilities,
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
import { FILE_RESUME_MS, transferViewerFiles, type DesktopFileCheckpoint, type ViewerFileAction } from '../remote-desktop/desktopFilesTransportCore.js';
import { fileClipboardSupported, type FileClipboardPort } from '../remote-desktop/fileClipboardCore.js';
import { ViewerSafety, type ViewerClipboard } from './safety.js';
import type { ViewerCredentials } from './credentials.js';

const CLIPBOARD_GRACE_MS = 1000;
const CLOSE_STOP_WAIT_MS = 1500;

type PendingClipboard = {
  macTransfer: boolean;
  file?: { cancelled: boolean; progress?: number };
};

export class RemoteViewerConnection {
  target: RemoteViewerTarget | null = null;
  active = false;
  generation = 0;
  private owner = '';
  private lease: string | null = null;
  private windowsDesktop = false;
  private protectedLease = false;
  private leaseRetired = false;
  private starting: { lockScreen: boolean } | null = null;
  private pending = 0;
  private attempted = false;
  private mediaAttempt: string | null = null;
  private readonly pendingReads = new Map<AbortController, RemoteDesktopRequest['op']>();
  private controlling = false;
  private wantsControl = false;
  private controlGeneration = 0;
  private controlPending = false;
  private clipboardPending: PendingClipboard | null = null;
  private pausedFiles?: DesktopFileCheckpoint;
  private pauseExpiry?: NodeJS.Timeout;
  private lifecycle: Promise<void> | null = null;
  private caps: RemoteDesktopCapabilities | null = null;
  private currentDisplayValue: { id: string; name: string } | null = null;
  private preferencesValue = { ...DEFAULT_VIEWER_PREFERENCES };
  private readonly safetyState: ViewerSafety = new ViewerSafety(
    () => this.macClipboardPeers().map(peer => peer.safetyState),
    () => this.macClipboardBusy(),
    () => this.controlling && this.caps?.clipboardSync ? this.lease : null,
  );
  private clipboardProgress: number | null = null;
  private clipboardGrace = 0;
  private channelRequests = new Map<string, (outcome: RemoteViewerChannelOutcome) => void>();
  private channelRequestId = 0;
  constructor(
    private readonly deps: {
      owner(): string;
      request(
        deviceId: string,
        request: RemoteDesktopRequest,
        check: () => void,
        cancelWait?: AbortSignal,
      ): Promise<unknown>;
      downloads?(): string;
      directFiles?(deviceId: string): boolean;
      fileClipboard?: FileClipboardPort;
      readClipboard(): string;
      writeClipboard(value: string): void;
      clipboard?: ViewerClipboard;
      credentials?: Pick<ViewerCredentials, 'run' | 'dispose'>;
      focused?(): boolean;
      preferences?(device: string): RemoteViewerPreferences;
      savePreferences?(
        device: string,
        patch: Partial<RemoteViewerPreferences>,
      ): Promise<RemoteViewerPreferences>;
      channel?(generation: number, id: string, request: RemoteDesktopRequest): boolean;
      resolution?(device: string, display: string): RememberedViewerResolution | null;
      saveResolution?(
        device: string,
        display: string,
        value: RememberedViewerResolution | null,
      ): Promise<void>;
      hasSiblingDesktop?(): boolean;
      siblingDesktops?(deviceId: string): RemoteViewerConnection[];
      siblingState?(): {
        siblingDisplays?: string[];
        ownedDisplays?: string[];
        hasSiblingWindows?: boolean;
        windowRole?: 'primary' | 'child';
        dropTarget?: boolean;
        activateDisplayId?: string;
        activateDisplaySeq?: number;
        audioOwner?: boolean;
      };
      onDisplayChanged?(): void;
      onPreferencesChanged?(): void;
      onControlChanged?(): void;
    },
  ) {}
  get currentDisplay(): { id: string; name: string } | null {
    return this.currentDisplayValue;
  }
  get activeDisplayId(): string | null {
    return this.currentDisplayValue?.id ?? this.target?.displayId ?? null;
  }
  get activeDisplayIds(): string[] {
    const primary = this.activeDisplayId;
    return primary ? [primary] : [];
  }
  get displayIds(): string[] {
    return this.caps?.displays.map((display) => display.id) ?? [];
  }
  canOpenDisplay(displayId: string): boolean {
    return (
      this.active &&
      this.isCurrentOwner() &&
      Boolean(this.target && !this.target.handoff && !this.target.screen) &&
      this.caps?.multiDisplay === true &&
      this.caps.displays.some((display) => display.id === displayId)
    );
  }
  displayName(displayId = this.activeDisplayId): string | null {
    if (!displayId) return null;
    if (this.currentDisplayValue?.id === displayId && this.currentDisplayValue.name.trim()) {
      return this.currentDisplayValue.name.trim();
    }
    const found = this.caps?.displays.find((display) => display.id === displayId);
    if (found?.name?.trim()) return found.name.trim();
    return null;
  }
  applyExternalPreferences(value: RemoteViewerPreferences): void {
    const safetyChanged =
      value.privacyScreen !== this.preferencesValue.privacyScreen ||
      value.hostMute !== this.preferencesValue.hostMute;
    const lifecycleChanged =
      value.lockOnExit !== this.preferencesValue.lockOnExit ||
      value.idleTimeoutMinutes !== this.preferencesValue.idleTimeoutMinutes;
    this.preferencesValue = { ...value };
    if (safetyChanged) this.safetyState.invalidate(false);
    if (lifecycleChanged && this.lease && this.active) {
      void this.request(this.generation, { op: 'heartbeat', lease: this.lease });
    }
  }
  bind(target: RemoteViewerTarget): void {
    const owner = this.deps.owner();
    const samePeer = this.owner === owner && this.target?.deviceId === target.deviceId;
    this.deactivate();
    if (!samePeer || target.screen || target.handoff) this.clearFileCheckpoint();
    if (!samePeer) {
      this.lifecycle = null;
      this.windowsDesktop = false;
    }
    this.owner = owner;
    this.target = target;
    this.attempted = false;
    this.caps = null;
    this.currentDisplayValue = null;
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
    const siblings = this.deps.siblingState?.();
    return {
      target: this.target,
      active: this.active,
      generation: this.generation,
      resume: this.attempted,
      ...(siblings?.siblingDisplays ? { siblingDisplays: siblings.siblingDisplays } : {}),
      ...(siblings?.ownedDisplays ? { ownedDisplays: siblings.ownedDisplays } : {}),
      ...(siblings?.hasSiblingWindows ? { hasSiblingWindows: true } : {}),
      ...(siblings?.windowRole ? { windowRole: siblings.windowRole } : {}),
      ...(siblings?.dropTarget ? { dropTarget: true } : {}),
      ...(siblings?.activateDisplayId && siblings.activateDisplaySeq
        ? {
            activateDisplayId: siblings.activateDisplayId,
            activateDisplaySeq: siblings.activateDisplaySeq,
          }
        : {}),
      ...(siblings?.audioOwner !== undefined ? { audioOwner: siblings.audioOwner } : {}),
      ...(this.target ? { preferences: { ...this.preferencesValue } } : {}),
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
    const next = Boolean(this.target);
    const changed = this.active !== next;
    this.active = next;
    if (changed) this.deps.onDisplayChanged?.();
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
  hasEnded(generation: unknown): boolean {
    return typeof generation === 'number' && generation < this.generation;
  }
  peer(generation: number): string {
    this.check(generation);
    return this.target!.deviceId;
  }
  private get windows() {
    return this.windowsDesktop && !this.target?.screen && !this.target?.handoff;
  }
  get isWindowsDesktop(): boolean {
    return this.windows;
  }
  get privacyScreenPreference(): boolean {
    return this.preferencesValue.privacyScreen;
  }
  get captureSystemShortcutsPreference(): boolean {
    return this.preferencesValue.captureSystemShortcuts !== false;
  }
  get isControlling(): boolean {
    return this.controlling;
  }
  private setControlling(value: boolean): void {
    if (this.controlling === value) return;
    this.controlling = value;
    this.deps.onControlChanged?.();
  }
  private retireWindowsLease(): void {
    if (!this.windows || !this.lease) return;
    this.leaseRetired = true;
    this.mediaAttempt = null;
    this.setControlling(false);
    this.safetyState.invalidate();
    this.cancelReads();
  }
  beginMedia(generation: number, attempt: unknown): string {
    this.check(generation);
    const target = this.target;
    if (!target || !this.lease || this.leaseRetired || !isDesktopAttemptId(attempt))
      throw new Error('DESKTOP_VIDEO_STOPPED');
    if (this.mediaAttempt !== attempt) this.cancelReads(true);
    this.mediaAttempt = attempt;
    return target.deviceId;
  }
  checkMedia(generation: number, attempt: unknown): void {
    this.check(generation);
    if (!this.mediaAttempt || attempt !== this.mediaAttempt)
      throw new Error('DESKTOP_VIDEO_STOPPED');
  }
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
  private cancelReads(mediaOnly = false): void {
    for (const [controller, op] of this.pendingReads) {
      if (mediaOnly && op !== 'offer') continue;
      this.pendingReads.delete(controller);
      controller.abort();
    }
  }
  deactivate(lockScreen = false): Promise<void> {
    this.safetyState.invalidate();
    this.clipboardProgress = null;
    this.deps.credentials?.dispose();
    this.generation++;
    this.active = false;
    const lease = this.lease,
      target = this.target,
      owner = this.owner;
    this.lease = null;
    this.currentDisplayValue = null;
    this.leaseRetired = false;
    this.protectedLease = false;
    this.mediaAttempt = null;
    this.cancelReads();
    this.setControlling(false);
    this.wantsControl = false;
    this.controlPending = false;
    this.controlGeneration++;
    this.clipboardPending = null;
    this.starting = null;
    for (const settle of [...this.channelRequests.values()])
      settle({ kind: 'error', code: 'INVOKE_TIMEOUT' });
    this.deps.onDisplayChanged?.();
    if (target && owner === this.deps.owner() && lease) {
      return this.serializeLifecycle(() =>
        this.deps.request(
          target.deviceId,
          { op: 'stop', lease, ...(lockScreen ? { lockScreen: true } : {}) },
          () => {
            if (owner !== this.deps.owner()) throw new Error('DESKTOP_STOPPED');
          },
        ),
      )
        .then(() => undefined)
        .catch(() => {});
    }
    return Promise.resolve();
  }
  async request(
    generation: number,
    value: unknown,
    mediaAttempt?: string,
  ): Promise<RemoteViewerReply> {
    try {
      this.check(generation);
      const request = parseRemoteDesktopRequest(value);
      const check = () => {
        if (request.op === 'offer' || request.op === 'ice') this.checkMedia(generation, mediaAttempt);
        else this.check(generation);
        if ('lease' in request && request.op !== 'stop' && this.leaseRetired)
          throw new Error('DESKTOP_LEASE_EXPIRED');
      };
      check();
      if ('lease' in request && request.lease !== this.lease)
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (request.op === 'start' && this.starting) throw new Error('DESKTOP_BUSY');
      if (request.op === 'start' && request.handoff !== this.target?.handoff)
        throw new Error('DESKTOP_UNAVAILABLE');
      if (
        request.op === 'start' &&
        (request.screen?.plugin !== this.target?.screen?.plugin ||
          request.screen?.pluginIdentity !== this.target?.screen?.pluginIdentity ||
          request.screen?.id !== this.target?.screen?.id)
      )
        throw new Error('DESKTOP_UNAVAILABLE');
      if (
        request.op === 'clipboard' ||
        request.op === 'clipboardContent' ||
        request.op === 'desktopFiles' ||
        request.op === 'presentation' ||
        (request.op === 'stop' && request.lockScreen)
      )
        throw new Error('DESKTOP_UNAVAILABLE');
      if (this.pending >= 12) throw new Error('DESKTOP_INPUT_BUSY');
      const target = this.target!,
        owner = this.owner;
      const isStart = request.op === 'start';
      const windows = this.windows;
      const protectedStart = isStart && request.privacyScreenOnStart === true;
      if (isStart && (
        protectedStart !== (windows && this.preferencesValue.privacyScreen) ||
        (protectedStart && (this.caps?.platform !== 'win32' ||
          this.caps.privacyScreen !== true || this.caps.privacyScreenOnStart !== true ||
          this.caps.canControl !== true || this.caps.autoControl !== true))
      )) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (windows && request.op === 'privacyScreen') throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (isStart || request.op === 'stop') this.retireWindowsLease();
      const isControl = request.op === 'control';
      const grantsControl = 'control' in request && request.control === true;
      const confirmsControl = isControl || grantsControl;
      if (confirmsControl || request.op === 'stop' || isStart) {
        this.safetyState.invalidate();
        this.controlGeneration++;
        this.wantsControl = isControl ? request.enabled : grantsControl;
        this.setControlling(false);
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
            if (caps?.platform === 'win32') this.windowsDesktop = true;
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
            const invalidPrivacy =
              (windows && protectedStart !== this.preferencesValue.privacyScreen) ||
              (protectedStart && (lease.privacyActive !== true || lease.controlling !== true ||
                !!lease.window || !!lease.screen || !lease.lease));
            if (invalidPrivacy || !this.active || generation !== this.generation || owner !== this.deps.owner()) {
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
              throw new Error(invalidPrivacy ? 'DESKTOP_PRIVACY_UNAVAILABLE' : 'DESKTOP_STOPPED');
            }
            this.leaseRetired = false;
            this.protectedLease = protectedStart;
            if (this.lease !== lease.lease) {
              this.mediaAttempt = null;
              this.cancelReads();
            }
            this.lease = lease.lease;
            this.currentDisplayValue =
              lease.display && typeof lease.display.id === 'string'
                ? { id: lease.display.id, name: lease.display.name ?? '' }
                : null;
            this.deps.onDisplayChanged?.();
          }
          this.check(generation);
          if (
            request.op === 'switchDisplay' &&
            result &&
            typeof result === 'object' &&
            'display' in result &&
            result.display &&
            typeof result.display === 'object' &&
            typeof (result.display as { id?: unknown }).id === 'string'
          ) {
            const switched = result.display as { id: string; name?: string };
            this.currentDisplayValue = { id: switched.id, name: switched.name ?? '' };
            this.deps.onDisplayChanged?.();
          }
          if (
            controlGeneration === this.controlGeneration &&
            (confirmsControl ||
              (request.op === 'heartbeat' && !controlPendingAtStart && !this.controlPending))
          ) {
            const wasControlling = this.controlling;
            this.setControlling(
              this.wantsControl &&
                !!result &&
                typeof result === 'object' &&
                'controlling' in result &&
                result.controlling === true,
            );
            if (wasControlling && !this.controlling) {
              this.safetyState.invalidate();
              if (this.protectedLease) this.retireWindowsLease();
            }
          }
          if (request.op === 'stop' && this.lease === request.lease) {
            this.lease = null;
            this.currentDisplayValue = null;
            this.protectedLease = false;
            this.mediaAttempt = null;
            this.cancelReads();
            this.deps.onDisplayChanged?.();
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
  private clearFileCheckpoint(keep = false) {
    clearTimeout(this.pauseExpiry);
    if (!keep) void this.pausedFiles?.sink?.discard();
    this.pausedFiles = undefined;
  }

  async files(generation: number, action: ViewerFileAction | 'cancel' | 'resume'):
    Promise<boolean | 'cancelled' | 'paused' | 'downloaded'> {
    this.check(generation);
    if (action === 'cancel') {
      const active = this.clipboardPending?.file;
      if (!active && this.pausedFiles) {
        const { id } = this.pausedFiles;
        this.clearFileCheckpoint();
        const { lease, target } = this;
        if (lease && target && this.controlling) {
          const verify = () => {
            this.check(generation);
            if (this.lease !== lease || !this.controlling || this.target !== target)
              throw new Error('DESKTOP_LEASE_EXPIRED');
          };
          await this.deps.request(target.deviceId, { op: 'desktopFiles', action: 'cancel',
            lease, id, stream: true }, verify).catch(() => {});
        }
        return true;
      }
      if (!active || active.progress === undefined || active.progress >= 1) return false;
      active.cancelled = true;
      return true;
    }
    const { lease, controlGeneration, target } = this;
    if (!lease || !target || target.screen || target.handoff || !this.caps?.desktopFiles ||
        !fileClipboardSupported) throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
    if ((action === 'copy' || action === 'paste') && !this.preferencesValue.clipboardSync)
      throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
    const stream = this.caps.desktopFileStream === true;
    const resume = action === 'resume' ? this.pausedFiles : undefined;
    if (action === 'resume' && (!resume || !stream)) throw new Error('CLIPBOARD_EXPIRED');
    if (this.pausedFiles && (action === 'download' || typeof action === 'object'))
      throw new Error('DESKTOP_CLIPBOARD_BUSY');
    const transfer = { cancelled: false, progress: undefined as number | undefined };
    const checkSession = () => {
      this.check(generation);
      if (lease !== this.lease || this.leaseRetired || target !== this.target)
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (!this.controlling || controlGeneration !== this.controlGeneration)
        throw new Error('DESKTOP_VIEW_ONLY');
    };
    const check = () => {
      checkSession();
      if (transfer.cancelled) throw new Error('DESKTOP_FILE_CANCELLED');
    };
    check();
    if (typeof action === 'string' && !this.focused()) throw new Error('DESKTOP_VIEW_ONLY');
    const owner = this.owner;
    const direct = () => this.caps?.desktopFileDirect === true && this.deps.directFiles?.(target.deviceId) === true;
    const pending = this.reserveClipboard(transfer);
    try {
      await this.safetyState.idle();
      if (pending.macTransfer) await this.safetyState.pendingClipboard();
      check();
      if (resume) {
        if (resume !== this.pausedFiles) throw new Error('CLIPBOARD_EXPIRED');
        if (resume.direct && !direct()) return 'paused';
        this.clearFileCheckpoint(true);
      }
      const done = await transferViewerFiles(action, {
        check, stream, resume, direct,
        pause: checkpoint => {
          if (transfer.cancelled || this.owner !== owner || this.deps.owner() !== owner ||
              this.target?.deviceId !== target.deviceId || this.target.handoff || this.target.screen) {
            void checkpoint.sink?.discard();
            return;
          }
          this.clearFileCheckpoint();
          this.pausedFiles = checkpoint;
          this.pauseExpiry = setTimeout(() => this.clearFileCheckpoint(), FILE_RESUME_MS).unref();
        },
        downloads: this.deps.downloads,
        board: this.deps.fileClipboard,
        progress: value => { transfer.progress = value; },
        request: request => {
          const verify = () => {
            if (request.action === 'cancel') return checkSession();
            check();
            if (request.direct && request.action !== 'pause' && !direct())
              throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
          };
          verify();
          return this.deps.request(target.deviceId, { op: 'desktopFiles', lease, ...request }, verify);
        },
      });
      if (done === true && this.clipboardPending === pending) {
        this.safetyState.resetClipboardBaseline();
        if (action === 'copy' || action === 'paste') {
          for (const peer of this.macClipboardPeers()) peer.safetyState.resetClipboardBaseline();
        }
      }
      if (done === true && resume?.sink) return 'downloaded';
      return done;
    } catch (error) {
      if (transfer.cancelled) return 'cancelled';
      throw error;
    } finally {
      this.releaseClipboard(pending);
    }
  }
  private macClipboardPeers(): RemoteViewerConnection[] {
    const target = this.target;
    if (!target || target.screen || target.handoff || this.caps?.platform !== 'darwin') return [];
    return this.deps.siblingDesktops?.(target.deviceId) ?? [];
  }
  private macClipboardBusy(): boolean {
    return !!this.clipboardPending?.macTransfer ||
      this.macClipboardPeers().some(peer => peer.clipboardPending?.macTransfer);
  }
  private reserveClipboard(file?: PendingClipboard['file']): PendingClipboard {
    const macTransfer = this.caps?.platform === 'darwin' && this.caps.clipboardSync === true;
    if (this.clipboardPending || (macTransfer && this.macClipboardBusy()))
      throw new Error('DESKTOP_CLIPBOARD_BUSY');
    this.clipboardPending = { macTransfer, file };
    return this.clipboardPending;
  }
  private releaseClipboard(pending: PendingClipboard): void {
    if (this.clipboardPending !== pending) return;
    this.clipboardPending = null;
    this.clipboardProgress = null;
  }
  async clipboard(generation: number, action: unknown): Promise<RemoteViewerReply> {
    let transfer: PendingClipboard | undefined;
    try {
      this.check(generation);
      const lease = this.lease;
      if (!lease) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (!this.controlling) throw new Error('DESKTOP_VIEW_ONLY');
      transfer = this.reserveClipboard();
      const controlGeneration = this.controlGeneration;
      const check = () => {
        this.check(generation);
        if (this.lease !== lease) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (!this.controlling || controlGeneration !== this.controlGeneration)
          throw new Error('DESKTOP_VIEW_ONLY');
      };
      if (action !== 'copy' && action !== 'paste') throw new Error('INVALID_REQUEST');
      if (transfer.macTransfer) {
        await this.safetyState.pendingClipboard();
        check();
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
        if (!transfer.macTransfer) await this.safetyState.pause();
        check();
        this.clipboardProgress = 0;
        const pasted = await transferClipboardContent(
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
            version: transfer.macTransfer ? () => this.deps.clipboard!.version(current) : undefined,
            read: () => this.deps.clipboard!.read(current, true),
            write: async (json) => {
              await this.deps.clipboard!.write(json, undefined, current);
            },
            progress: (done, total) => {
              if (current()) this.clipboardProgress = done / total;
            },
          },
        );
        check();
        if (transfer.macTransfer && action === 'paste') this.safetyState.recordMacPaste(pasted);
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
      if (transfer) this.releaseClipboard(transfer);
    }
  }
  async preferences(
    generation: number,
    patch?: Partial<RemoteViewerPreferences>,
  ): Promise<RemoteViewerPreferences> {
    this.check(generation);
    if (patch !== undefined) {
      if (!this.deps.savePreferences) throw new Error('DESKTOP_UNAVAILABLE');
      if (patch.privacyScreen !== undefined && patch.privacyScreen !== this.preferencesValue.privacyScreen)
        this.retireWindowsLease();
      const value = await this.deps.savePreferences(this.target!.deviceId, patch);
      this.check(generation);
      const safetyChanged =
        value.privacyScreen !== this.preferencesValue.privacyScreen ||
        value.hostMute !== this.preferencesValue.hostMute;
      this.preferencesValue = value;
      if (safetyChanged) this.safetyState.invalidate(false);
      this.deps.onPreferencesChanged?.();
      if (
        (patch.lockOnExit !== undefined || patch.idleTimeoutMinutes !== undefined) &&
        this.lease
      ) {
        void this.request(generation, { op: 'heartbeat', lease: this.lease });
      }
    }
    return { ...this.preferencesValue };
  }
  private async send(request: RemoteDesktopRequest, check: () => void): Promise<unknown> {
    const deviceId = this.target!.deviceId;
    const relay = async () => {
      check();
      if (request.op !== 'offer' && request.op !== 'frame' && request.op !== 'heartbeat')
        return this.deps.request(deviceId, request, check);
      if (request.lease !== this.lease) throw new Error('DESKTOP_LEASE_EXPIRED');
      const controller = new AbortController();
      this.pendingReads.set(controller, request.op);
      try {
        const result = await this.deps.request(deviceId, request, check, controller.signal);
        controller.signal.throwIfAborted();
        return result;
      } catch (error) {
        if (controller.signal.aborted) {
          check();
          throw new Error('DESKTOP_LEASE_EXPIRED');
        }
        throw error;
      } finally {
        this.pendingReads.delete(controller);
      }
    };
    if (
      !this.deps.channel ||
      this.caps?.channelRequests !== true ||
      (request.op === 'heartbeat' && this.caps.signalingContinuity !== true) ||
      (request.op === 'switchDisplay' && this.caps.multiDisplay !== true) ||
      !('lease' in request) ||
      request.lease !== this.lease ||
      !isRemoteDesktopChannelRequest(request)
    )
      return relay();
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
    if (
      request.op === 'switchDisplay' &&
      outcome.kind === 'error' &&
      (outcome.code === 'INVALID_REQUEST' || outcome.code === 'DESKTOP_CHANNEL_UNSUPPORTED')
    )
      return relay();
    if (outcome.kind === 'error') throw new Error(outcome.code);
    return relay();
  }
  channelReply(generation: number, id: unknown, outcome: unknown): boolean {
    this.check(generation);
    const parsed = parseRemoteViewerChannelOutcome(outcome);
    if (typeof id !== 'string' || !parsed) throw new Error('INVALID_REQUEST');
    const settle = this.channelRequests.get(id);
    settle?.(parsed);
    return settle !== undefined;
  }
  async resolution(
    generation: number,
    displayId: unknown,
    value?: unknown,
  ): Promise<RememberedViewerResolution | null> {
    this.check(generation);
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
  async focusChanged(): Promise<void> {
    const generation = this.generation;
    const live = () => this.active && generation === this.generation;
    if (this.focused()) {
      await this.safetyState.idle();
      this.safetyState.wake();
      if (live()) await this.safety(generation).catch(() => {});
      return;
    }
    this.clipboardGrace = Date.now() + CLIPBOARD_GRACE_MS;
    await this.safetyState.idle();
    if (!live() || this.focused()) return;
    await this.safety(generation).catch(() => {});
  }
  async syncClipboard(
    generation: number,
    intent?: ClipboardSyncIntent,
  ): Promise<RemoteViewerSafety> {
    this.check(generation);
    await this.safetyState.idle();
    this.safetyState.wake();
    return this.safety(generation, false, intent);
  }
  async safety(
    generation: number,
    retry = false,
    intent?: ClipboardSyncIntent,
  ): Promise<RemoteViewerSafety> {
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
    const clipboardAllowed = this.focused() || Date.now() < this.clipboardGrace;
    const value =
      lease && this.caps
        ? await this.safetyState.tick({
            lease,
            caps: this.windows
              ? { ...this.caps, privacyScreen: false }
              : this.caps,
            preferences: { ...this.preferencesValue },
            current,
            clipboardCurrent: () => current() && clipboardAllowed &&
              (!this.clipboardPending || this.clipboardPending.macTransfer),
            clipboard: this.deps.clipboard,
            intent,
            request: async (message, check) => {
              check();
              const result = await this.send(message, check);
              check();
              return result as never;
            },
          })
        : this.safetyState.snapshot();
    this.check(generation);
    const fileTransfer = this.clipboardPending?.file;
    return {
      ...value,
      privacyActive: this.protectedLease ? current() : value.privacyActive,
      clipboardProgress: this.clipboardProgress,
      ...(fileTransfer?.progress !== undefined ? { fileProgress: fileTransfer.progress } : {}),
      ...(this.pausedFiles && !fileTransfer && this.caps?.desktopFileStream && current()
        ? { filePaused: this.pausedFiles.progress, ...(this.pausedFiles.direct ? { filePausedDirect: true as const } : {}) } : {}),
    };
  }
  async credential(generation: number, action: unknown, enabled: unknown) {
    this.check(generation);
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
    const lockScreen =
      !this.target?.handoff &&
      !this.target?.screen &&
      !this.deps.hasSiblingDesktop?.() &&
      this.preferencesValue.lockOnExit &&
      this.caps?.lockOnExit === true;
    if (this.starting) this.starting.lockScreen = lockScreen;
    void this.deactivate(lockScreen);
  }
  async closeAndWait(generation: number): Promise<void> {
    this.check(generation);
    const lockScreen =
      !this.target?.handoff &&
      !this.target?.screen &&
      !this.deps.hasSiblingDesktop?.() &&
      this.preferencesValue.lockOnExit &&
      this.caps?.lockOnExit === true;
    if (this.starting) this.starting.lockScreen = lockScreen;
    const stopping = this.deactivate(lockScreen);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      stopping,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_STOP_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function viewerFailure(error: unknown): RemoteViewerReply {
  const value = error instanceof Error ? error.message : '';
  const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(value) ? value : 'DESKTOP_UNAVAILABLE';
  return { ok: false, code };
}
