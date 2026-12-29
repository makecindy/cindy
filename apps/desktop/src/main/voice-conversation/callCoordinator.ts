import {
  canReplaceFailedVoiceCall,
  type VoiceCallCommand,
  type VoiceCallStatus,
  type VoiceCallStatusUpdate,
} from '../../shared/voiceConversation.js';

const COMMAND_CHANNEL = 'voice-conversation:call-command';
const STATUS_CHANNEL = 'voice-conversation:call-status-changed';
const START_REACTION_MS = 10_000;

type Line = 'free' | 'starting' | 'acked' | 'open';

type Deps = {
  hostSender(): number | null;
  send(sender: number, channel: string, payload: unknown): void;
  onActiveChange(active: boolean): void;
  onWakeWordBlockedChange?(blocked: boolean): void;
  leaseHeld(): boolean;
};

export class VoiceCallCoordinator {
  private deps: Deps | null = null;
  private status: VoiceCallStatus | null = null;
  private line: Line = 'free';
  private reaction: ReturnType<typeof setTimeout> | null = null;
  private lastHost: number | null = null;
  private hostReady = false;
  private wakeWordBlocked = false;
  private readonly subscribers = new Set<number>();

  configure(deps: Deps): void {
    this.deps = deps;
  }

  subscribe(sender: number): VoiceCallStatus | null {
    this.subscribers.add(sender);
    const current = this.status;
    const deps = this.deps;
    if (deps && sender !== deps.hostSender()) deps.send(sender, STATUS_CHANNEL, { status: current });
    return current;
  }

  publish(sender: number, update: VoiceCallStatusUpdate): void {
    if (sender !== this.deps?.hostSender()) return;
    this.lastHost = sender;
    if ('ready' in update) {
      this.hostReady = update.ready;
      if (!update.ready) this.release();
      return;
    }
    this.apply(update, sender);
  }

  command(command: VoiceCallCommand): boolean {
    const host = this.deps?.hostSender() ?? null;
    if (host === null || !this.hostReady) return false;
    if (command.type === 'start') {
      if (this.line !== 'free' || this.deps?.leaseHeld()) return false;
      this.line = 'starting';
      this.reaction = setTimeout(() => {
        if (this.line === 'starting') this.release();
      }, START_REACTION_MS);
    }
    this.deps?.send(host, COMMAND_CHANNEL, command);
    return true;
  }

  windowGone(sender: number): void {
    this.subscribers.delete(sender);
    if (sender !== this.deps?.hostSender() && sender !== this.lastHost) return;
    this.lastHost = null;
    this.hostReady = false;
    this.release();
    if (this.status) this.apply({ status: null }, sender);
  }

  private release(): void {
    if (this.reaction) clearTimeout(this.reaction);
    this.reaction = null;
    this.line = 'free';
  }

  private follow(update: VoiceCallStatusUpdate): void {
    if (!('status' in update)) return;
    if (update.status === null) {
      this.release();
    } else if (update.status.open) {
      if (this.reaction) clearTimeout(this.reaction);
      this.reaction = null;
      this.line = 'open';
    } else if (this.line === 'open') {
      this.release();
    } else if (this.line === 'starting') {
      if (this.reaction) clearTimeout(this.reaction);
      this.reaction = null;
      this.line = 'acked';
    }
  }

  private apply(update: VoiceCallStatusUpdate, sender: number): void {
    this.follow(update);
    const wasActive = this.status?.open ?? false;
    if ('ready' in update) return;
    if ('status' in update) this.status = update.status;
    else if (this.status)
      this.status = { ...this.status, state: { ...this.status.state, level: update.level } };
    else return;
    for (const subscriber of this.subscribers)
      if (subscriber !== sender) this.deps?.send(subscriber, STATUS_CHANNEL, update);
    const active = this.status?.open ?? false;
    if (active !== wasActive) this.deps?.onActiveChange(active);
    this.refreshWakeWordBlock();
  }

  refreshWakeWordBlock(): void {
    const status = this.status;
    const wakeWordBlocked = Boolean(
      status?.open && status.state.phase !== 'sleeping' &&
      (!canReplaceFailedVoiceCall(status) || this.deps?.leaseHeld()),
    );
    if (wakeWordBlocked !== this.wakeWordBlocked) {
      this.wakeWordBlocked = wakeWordBlocked;
      this.deps?.onWakeWordBlockedChange?.(wakeWordBlocked);
    }
  }
}

export const voiceCallCoordinator = new VoiceCallCoordinator();
