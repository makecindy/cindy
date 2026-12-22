export type BotReadIdentity =
  | { kind: 'bot' | 'group' | 'thread'; id: string }
  | { kind: 'remote-bot'; deviceId: string; botId: string };

export interface BotReadOwner {
  dataOwnerId: string;
  generation: number;
}

export interface BotReadPosition {
  identity: BotReadIdentity;
  initialAt?: number;
  ackAt?: number;
  legacyFloor?: number;
}

export interface BotReadStateVersion {
  owner: BotReadOwner;
  instanceId: string;
  revision: number;
}

export type BotReadStateChanged = BotReadStateVersion;

export type BotReadStateRequest = { owner: BotReadOwner } & (
  | { action: 'snapshot'; cursor?: string }
  | { action: 'merge'; positions: BotReadPosition[] }
);

export type BotReadStateResult = BotReadStateVersion & {
  positions: BotReadPosition[];
  nextCursor?: string;
};

export function botReadIdentityKey(identity: BotReadIdentity): string {
  return identity.kind === 'remote-bot'
    ? JSON.stringify([identity.kind, identity.deviceId, identity.botId])
    : JSON.stringify([identity.kind, identity.id]);
}

export function effectiveBotReadAt(position: BotReadPosition): number | undefined {
  if (position.ackAt !== undefined || position.legacyFloor !== undefined) {
    return Math.max(position.ackAt ?? 0, position.legacyFloor ?? 0);
  }
  return position.initialAt;
}
