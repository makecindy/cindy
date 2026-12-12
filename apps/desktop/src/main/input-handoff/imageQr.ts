import type {
  InputHandoffDecision,
  InputHandoffHolder,
  InputHandoffPhase,
  InputHandoffPicture,
  InputHandoffQr,
  InputHandoffSnapshot,
  InputHandoffSource,
  InputHandoffSubmission,
} from '@cindy/device-link';
import { classifyOrigin } from './originPolicy.js';
import type { HandoffEndReason, HandoffResult } from './session.js';

export interface PictureQr {
  jpeg: Buffer;
  width: number;
  height: number;
  qr: InputHandoffQr;
}

export interface ImageQrSessionOptions {
  requestId: string;
  purpose: string;
  note?: string;
  requester?: string;
  timeoutMs: number;
  remoteInput: boolean;
  picture: PictureQr;
  checkAccount?(): void;
  publish(snapshot: InputHandoffSnapshot): void;
  finish(result: HandoffResult): void;
}

function sameHolder(a: InputHandoffHolder, b: InputHandoffHolder): boolean {
  return a.local === true ? b.local === true : b.local !== true && a.deviceId === b.deviceId;
}

export function pictureQrSource(qr: InputHandoffQr): InputHandoffSource {
  const { origin, warning } = qr.url ? classifyOrigin(qr.url, false) : {};
  return { app: 'Cindy', ...(origin ? { origin } : {}), ...(warning ? { warning } : {}) };
}

export class ImageQrHandoffSession {
  private revision = 0;
  private unheldClaimFrom: number | null = null;
  private phase: InputHandoffPhase = 'ready';
  private holder: InputHandoffHolder | undefined;
  private answeredOn: InputHandoffHolder | undefined;
  private failure: HandoffResult['failure'];
  private ended = false;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private source: InputHandoffSource;

  constructor(private readonly options: ImageQrSessionOptions) {
    this.source = pictureQrSource(options.picture.qr);
  }

  get requestId(): string {
    return this.options.requestId;
  }

  snapshot(): InputHandoffSnapshot {
    const ready = this.phase === 'ready' && !this.ended;
    return {
      kind: 'input_handoff',
      requestId: this.options.requestId,
      revision: this.revision,
      phase: this.phase,
      purpose: this.options.purpose,
      ...(this.options.note ? { note: this.options.note } : {}),
      ...(this.holder ? { holder: { ...this.holder } } : {}),
      ...(this.options.requester ? { requester: this.options.requester } : {}),
      source: this.source,
      stepNumber: 1,
      controls: [],
      ...(this.failure ? { failure: this.failure } : {}),
      ...(this.options.checkAccount ? { accountVerification: true as const } : { agentControlled: true as const, agentPicture: true as const }),
      ...(this.options.remoteInput && !this.ended ? { remoteInput: true as const } : {}),
      ...(this.ended ? { terminal: true as const } : {}),
      ...(ready ? { picture: true as const, qr: 'scan' as const } : {}),
    };
  }

  isActionable(revision: number): boolean {
    return !this.ended && this.phase === 'ready' && this.acceptsRevision(revision);
  }

  private acceptsRevision(revision: number): boolean {
    return revision === this.revision || (this.unheldClaimFrom !== null && revision === this.unheldClaimFrom && this.revision === revision + 1);
  }

  async start(): Promise<void> {
    this.publish('ready');
    this.expiryTimer = setTimeout(() => this.end('expired', 'timeout', 'timeout'), this.options.timeoutMs);
    this.expiryTimer.unref?.();
  }

  async submit(submission: InputHandoffSubmission): Promise<boolean> {
    for (const key of Object.keys(submission.values)) delete submission.values[key];
    return false;
  }

  async decide(decision: InputHandoffDecision, actor?: InputHandoffHolder): Promise<boolean> {
    if (this.ended || decision.expectedRevision !== this.revision) return false;
    switch (decision.action) {
      case 'done':
        if (this.options.checkAccount) { this.options.checkAccount(); return true; }
        this.answeredOn = actor ?? { local: true };
        this.end('succeeded', 'owner');
        return true;
      case 'cancel':
        this.end('cancelled', 'cancelled');
        return true;
      case 'claim': {
        if (!actor) return false;
        if (this.holder && sameHolder(this.holder, actor)) return true;
        const unheld = this.holder ? null : this.revision;
        this.holder = actor;
        this.publish(this.phase);
        this.unheldClaimFrom = unheld;
        return true;
      }
      case 'refresh':
        if (this.options.checkAccount) { this.options.checkAccount(); return true; }
        this.publish(this.phase);
        return true;
      default:
        return false;
    }
  }

  updateAccountPicture(picture: PictureQr): void {
    if (this.ended) { picture.jpeg.fill(0); return; }
    this.options.picture.jpeg.fill(0);
    this.options.picture = picture;
    this.source = pictureQrSource(picture.qr);
    this.publish('ready');
  }

  accountVerified(): void {
    this.end('succeeded', 'detected');
  }

  cancel(reason: HandoffEndReason = 'cancelled'): void {
    this.end('cancelled', reason);
  }

  pictureFor(revision: number): InputHandoffPicture | null {
    if (!this.isActionable(revision)) return null;
    const { picture } = this.options;
    return {
      mime: 'image/jpeg',
      width: picture.width,
      height: picture.height,
      data: picture.jpeg.toString('base64'),
      qr: { ...picture.qr },
    };
  }

  private publish(phase: InputHandoffPhase): void {
    this.phase = phase;
    this.revision++;
    this.options.publish(this.snapshot());
  }

  private end(status: HandoffResult['status'], reason: HandoffEndReason, failure?: HandoffResult['failure']): void {
    if (this.ended) return;
    this.ended = true;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.failure = failure;
    this.options.picture.jpeg.fill(0);
    const phase: InputHandoffPhase = status === 'succeeded' ? 'succeeded' : status === 'expired' ? 'expired'
      : status === 'cancelled' ? 'cancelled' : 'failed';
    this.publish(phase);
    this.options.finish({
      status,
      reason,
      steps: status === 'succeeded' ? 1 : 0,
      scanned: true,
      ...(failure ? { failure } : {}),
      ...(this.source.origin ? { finalOrigin: this.source.origin } : {}),
      ...(this.answeredOn ? { answeredOn: { ...this.answeredOn } } : {}),
    });
  }
}
