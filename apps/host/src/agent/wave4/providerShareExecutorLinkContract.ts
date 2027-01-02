import type {
  ShareOutboundAccess,
  ShareOutboundReply,
  ShareOutboundSendOptions,
} from './providerShareGuestOutboundCore.js';

export type ShareLinkAccess = ShareOutboundAccess;

export type ShareExecutorGrantPhase = 'pending' | 'granted';

export interface ShareExecutorGrant {
  readonly shareId: string;
  readonly sessionId: string;
  readonly memberKey: string;
  readonly hostDeviceId: string;
  readonly executorDeviceId: string;
  readonly executorPeer: string;
  readonly generation: string;
  readonly expiresAt: number;
  readonly phase: ShareExecutorGrantPhase;
  readonly historyChecked?: true;
  readonly runsOnOwner?: true;
  assertCurrent(): void;
}

export interface ShareOwnerLinkTarget {
  readonly role: 'owner';
  readonly shareId: string;
  readonly wirePeer: string;
  readonly access: ShareLinkAccess;
}

export interface ShareExecutorLinkTarget {
  readonly role: 'executor';
  readonly shareId: string;
  readonly wirePeer: string;
  readonly grant: ShareExecutorGrant;
}

export type ShareLinkTarget = ShareOwnerLinkTarget | ShareExecutorLinkTarget;

export type ShareOwnerLinkOp = 'caps' | 'direct-locate' | 'allocate' | 'direct-release';

export type SharePendingExecutorLinkOp = 'caps';

export type ShareGrantedExecutorLinkOp = 'caps' | 'open' | 'call' | 'poll' | 'push' | 'reply' | 'close' | 'upload';

export type SharePeerClosedListener = (wirePeer: string | null) => void;

export interface HostShareExecutorLink {
  connectionStamp(wirePeer: string): string | null;
  connect(target: ShareLinkTarget, signal: AbortSignal): Promise<string>;
  send(target: ShareLinkTarget, args: unknown[], options: ShareOutboundSendOptions): Promise<ShareOutboundReply>;
  onPeerClosed(listener: SharePeerClosedListener): () => void;
}
