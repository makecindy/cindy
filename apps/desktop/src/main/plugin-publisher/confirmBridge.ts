import type { MobilePluginPublishRequest } from '@cindy/device-link';
import { parseVisibilityAudience } from '@cindy/plugin-protocol';
import { randomUUID } from 'node:crypto';

import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { AuthorVisibilityAudience } from '../../shared/pluginAuthor.js';
import type {
  PluginPublisherConfirmDecision,
  PublisherAudienceContext,
} from '../../shared/pluginPublisher.js';
import type { PluginPublisherConfirmFacts } from './types.js';

export interface PluginPublisherConfirmRequest {
  requestId: string;
  ownerStamp: DataOwnerPushStamp;
  facts: PluginPublisherConfirmFacts;
  audience: PublisherAudienceContext;
}

interface PendingConfirm {
  mobile?: { sessionId: string; request: MobilePluginPublishRequest; ownerStamp: DataOwnerPushStamp; dismiss(): void };
  requesterId: number;
  audience: PublisherAudienceContext;
  resolve: (decision: PluginPublisherConfirmDecision) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const KEEP_CURRENT: PublisherAudienceContext = { kind: 'locked' };

export class PluginPublisherConfirmBridge {
  private readonly pending = new Map<string, PendingConfirm>();

  request(
    requesterId: number,
    facts: PluginPublisherConfirmFacts,
    ownerStamp: DataOwnerPushStamp,
    send: (request: PluginPublisherConfirmRequest) => boolean,
    signal?: AbortSignal,
    audience: PublisherAudienceContext = KEEP_CURRENT,
    mobile?: { sessionId: string; show(request: MobilePluginPublishRequest): void; dismiss(requestId: string): void },
  ): Promise<PluginPublisherConfirmDecision> {
    if (signal?.aborted) return Promise.resolve({ confirmed: false });
    const requestId = randomUUID();
    return new Promise<PluginPublisherConfirmDecision>((resolve) => {
      const onAbort = (): void => this.settle(requestId, { confirmed: false });
      const request: MobilePluginPublishRequest = { kind: 'plugin_publish_confirm', requestId, facts, audience };
      const session = mobile && { sessionId: mobile.sessionId, request, ownerStamp, dismiss: () => mobile.dismiss(requestId) };
      this.pending.set(requestId, { requesterId, audience, resolve, signal, onAbort, mobile: session });
      signal?.addEventListener('abort', onAbort, { once: true });
      let delivered = false;
      try {
        delivered = send({ requestId, ownerStamp, facts, audience });
        if (mobile) {
          mobile.show(request);
          delivered = true;
        }
      } finally {
        if (!delivered) this.settle(requestId, { confirmed: false });
      }
    });
  }

  resolve(
    requesterId: number,
    requestId: string,
    confirmed: unknown,
    visibilityAudience?: AuthorVisibilityAudience,
  ): boolean {
    const pending = this.pending.get(requestId);
    if (!pending || (pending.requesterId !== 0 && pending.requesterId !== requesterId)) {
      return false;
    }
    const accepted = confirmed === true;
    this.settle(requestId, {
      confirmed: accepted,
      ...(accepted && pending.audience.kind === 'editable' && visibilityAudience
        ? { visibilityAudience }
        : {}),
    });
    return true;
  }

  mobileSnapshots(sessionId: string, owner: DataOwnerPushStamp): MobilePluginPublishRequest[] {
    return Array.from(this.pending.values()).flatMap(({ mobile }) =>
      mobile?.sessionId === sessionId && mobile.ownerStamp.dataOwnerId === owner.dataOwnerId &&
      mobile.ownerStamp.ownerGeneration === owner.ownerGeneration ? [mobile.request] : []);
  }

  resolveMobile(requestId: string, decision: Record<string, unknown>, owner: DataOwnerPushStamp): boolean {
    const pending = this.pending.get(requestId);
    const mobile = pending?.mobile;
    if (!mobile || mobile.sessionId !== decision.sessionId || decision.kind !== 'plugin_publish_confirm' || typeof decision.confirmed !== 'boolean' ||
        mobile.ownerStamp.dataOwnerId !== owner.dataOwnerId || mobile.ownerStamp.ownerGeneration !== owner.ownerGeneration) return false;
    let visibilityAudience: AuthorVisibilityAudience | undefined;
    const { audience } = mobile.request;
    if (decision.confirmed) {
      if (audience.kind === 'denied' || audience.kind === 'blocked') return false;
      if (audience.kind === 'editable') {
        const existingRoles = audience.current.type === 'matchAny' ? audience.current.roles ?? [] : [];
        try {
          visibilityAudience = parseVisibilityAudience(decision.visibilityAudience, 'visibilityAudience', { existingRoles });
        } catch { return false; }
      } else if (decision.visibilityAudience !== undefined) return false;
    }
    this.settle(requestId, { confirmed: decision.confirmed, visibilityAudience });
    return true;
  }

  cancelSession(sessionId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.mobile?.sessionId === sessionId) this.settle(id, { confirmed: false });
    }
  }

  cancelRequester(requesterId: number): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.requesterId === requesterId) this.settle(requestId, { confirmed: false });
    }
  }

  cancelAll(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, { confirmed: false });
  }

  private settle(requestId: string, decision: PluginPublisherConfirmDecision): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    pending.resolve(decision);
    pending.mobile?.dismiss();
  }
}

export const publisherConfirmBridge = new PluginPublisherConfirmBridge();
