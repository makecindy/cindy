import { VoiceCallContext, type VoiceCallRecord } from '@cindy/maker-core';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import { REMOTE_VOICE_ACTION, type RemoteVoiceEvent } from '../../shared/remoteCompanionVoice.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';

const MAX_BATCH_BYTES = 54_000;

type Target = { deviceId: string; botId: string; sessionId: string; callId: string };
/** Transmit transcript updates and renew the host lease on one ordered stream. PCM stays local. */
export class RemoteCallDialogue {
  private readonly owner = activeOwnerScopeKey();
  private readonly db = getCurrentDbClientSnapshot();
  private link?: typeof import('../device-link/index.js');
  private epoch?: number;
  private currentLink?: () => boolean;
  private removeClose?: () => void;
  private reference = '';
  private token = '';
  private seq = 0;
  private timer?: ReturnType<typeof setInterval>;
  private ended = false;
  private failed = false;
  private queue: RemoteVoiceEvent[] = [];
  private pending?: Promise<void>;
  private readonly mirror: VoiceCallContext;
  constructor(
    private readonly target: Target,
    emit: (record: VoiceCallRecord) => void,
    private readonly lost: () => void,
  ) {
    this.mirror = new VoiceCallContext({
      callId: target.callId,
      identity: '',
      reference: '',
      generate: async () => {
        throw Error('remote_voice_only');
      },
      handoff: async () => false,
      changed: emit,
    });
  }
  private assertOwner = () => {
    if (
      isAppSessionBoundaryPending() ||
      activeOwnerScopeKey() !== this.owner ||
      getCurrentDbClientSnapshot() !== this.db ||
      !this.link ||
      this.link.getRemoteLinkCloseEpoch(this.target.deviceId) !== this.epoch ||
      !this.currentLink?.() ||
      this.failed
    )
      throw Error('remote_voice_expired');
  };
  private async invoke(op: 'open' | 'sync' | 'close', events?: RemoteVoiceEvent[]) {
    this.assertOwner();
    const { deviceId, botId, sessionId } = this.target;
    const request = {
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
      collectionId: 'teammates',
      actionId: REMOTE_VOICE_ACTION,
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
      input: { op, sessionId, ...(op !== 'open' && { token: this.token, seq: ++this.seq }), events },
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        this.link!.remoteInvoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [request], {
          noResultCache: true,
          preSend: this.assertOwner,
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error('remote_voice_timeout')), 7000);
        }),
      ]);
      this.assertOwner();
      if (!response.ok) throw Error('remote_voice_unavailable');
      return (response.result as { result?: { token: string; reference: string } })?.result;
    } finally {
      clearTimeout(timeout);
    }
  }
  async start() {
    this.link = await import('../device-link/index.js');
    if (this.ended) throw Error('call_ended');
    this.epoch = this.link.getRemoteLinkCloseEpoch(this.target.deviceId);
    this.currentLink = this.link.captureRemoteVoiceLink(this.target.deviceId);
    const opened = await this.invoke('open');
    if (
      typeof opened?.token !== 'string' ||
      typeof opened.reference !== 'string' ||
      opened.reference.length > 20000
    )
      throw Error('remote_voice_unavailable');
    // Accept only the bounded identity fields, also when the peer runs a newer version.
    const companion = JSON.parse(opened.reference);
    if (typeof companion?.name !== 'string' || typeof companion.identity !== 'string')
      throw Error('remote_voice_unavailable');
    this.token = opened.token;
    if (this.ended) {
      await this.invoke('close');
      throw Error('call_ended');
    }
    this.removeClose = this.link.onRemoteLinkClosed(this.target.deviceId, () => this.fail());
    this.reference = JSON.stringify({ name: companion.name.slice(0, 128), identity: companion.identity.slice(0, 3000) });
    this.timer = setInterval(() => {
      void this.flush();
    }, 1500);
  }
  nativeContext() {
    return this.reference;
  }
  nativeReconnectContext() {
    const turns = this.mirror.record.turns
      .filter(turn => turn.complete && !turn.failed && turn.text.trim())
      .slice(-12)
      .map(({ role, text }) => ({ role, content: text.slice(0, 1200) }));
    return turns.length ? JSON.stringify({ companion: JSON.parse(this.reference), callResumeTurns: turns }) : this.reference;
  }
  private fail() {
    if (this.failed) return;
    this.failed = true;
    clearInterval(this.timer);
    if (!this.ended) this.lost();
  }
  private flush(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.failed) return Promise.resolve();
    const batch: RemoteVoiceEvent[] = [];
    let size = 0;
    while (this.queue.length && batch.length < 128) {
      const bytes = Buffer.byteLength(JSON.stringify(this.queue[0])) + (batch.length ? 1 : 0);
      if (size + bytes > MAX_BATCH_BYTES) break;
      size += bytes;
      batch.push(this.queue.shift()!);
    }
    this.pending = this.invoke('sync', batch)
      .then(() => {})
      .catch(() => this.fail())
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
  private add(e: RemoteVoiceEvent) {
    if (this.ended || this.failed) return false;
    if (Buffer.byteLength(JSON.stringify(e)) > MAX_BATCH_BYTES || this.queue.length >= 512) {
      this.fail();
      return false;
    }
    const last = this.queue.at(-1);
    if (
      e.kind === 'turn' &&
      last?.kind === 'turn' &&
      !last.complete &&
      last.id === e.id &&
      last.role === e.role
    )
      this.queue.pop();
    this.queue.push(e);
    return true;
  }
  // The separate OpenAI subtitle stream can finalize after the assistant starts.
  private readonly subtitleSlots = new Map<string, number>();
  beginNativeTurn(id: string, role?: 'user' | 'assistant') {
    if (role === 'user' && !this.subtitleSlots.has(id)) {
      this.subtitleSlots.set(id, Date.now());
      if (this.subtitleSlots.size > 8) this.subtitleSlots.delete(this.subtitleSlots.keys().next().value!);
    }
    if (this.add({ kind: 'begin', id })) this.mirror.beginNativeTurn(id);
  }
  nativeTurn(id: string, role: 'user' | 'assistant', text: string, complete = true) {
    if (role === 'user' && complete) this.subtitleSlots.delete(id);
    return (
      this.add({ kind: 'turn', id, role, text, complete }) &&
      this.mirror.recordNativeTurn(id, role, text, complete)
    );
  }
  sidecarUserTurn(asrId: string, text: string) {
    if (!text.trim()) return false;
    const now = Date.now();
    for (const [id, startedAt] of this.subtitleSlots) {
      if (now - startedAt <= 30_000) return this.nativeTurn(id, 'user', text.trim());
      this.subtitleSlots.delete(id);
    }
    return this.nativeTurn('asr:' + asrId, 'user', text.trim());
  }
  nativeInterrupt(id: string) {
    if (this.add({ kind: 'interrupt', id })) this.mirror.interruptNativeTurn(id);
  }
  async nativeHandoff() {
    return false;
  }
  async submit() {
    return false;
  }
  async promote() {
    return false;
  }
  async end() {
    if (this.ended) return;
    this.ended = true;
    this.removeClose?.();
    clearInterval(this.timer);
    this.mirror.end();
    await this.pending;
    while (this.token && this.queue.length && !this.failed) await this.flush();
    if (this.token && !this.failed) await this.invoke('close');
  }
}
