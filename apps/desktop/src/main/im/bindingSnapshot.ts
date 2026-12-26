import type { IdentityKey } from '@cindy/im';
import type { ImBindingSnapshotRow } from '../../shared/imClientControl.js';

// 飞书私聊接管属于整个私聊。根消息只区分原生会话和回复位置。
export function taskBindingIdentity(
  channel: IdentityKey['channel'],
  botContextId: string,
  userId: string,
  scopeKey?: string,
): IdentityKey {
  const privateRoot = channel === 'feishu' && userId.startsWith('ou_') && scopeKey?.startsWith('feishu-root:');
  return { channel, botContextId, userId, ...(scopeKey && !privateRoot ? { scopeKey } : {}) };
}

export function bindingIdentityKey(id: IdentityKey): string {
  return [id.channel, id.botContextId, id.userId, id.scopeKey ?? ''].join('\u0000');
}

export function selectBindingWinners(rows: readonly ImBindingSnapshotRow[]) {
  const winnersByTarget = new Map<
    string,
    { identity: IdentityKey; attachedAt: number; cardMessageId: string | null }
  >();
  const staleIdentities: IdentityKey[] = [];

  for (const row of rows) {
    const id: IdentityKey = {
      channel: row.channel,
      botContextId: row.botContextId,
      userId: row.userId,
      ...(row.scopeKey ? { scopeKey: row.scopeKey } : {}),
    };

    const existing = winnersByTarget.get(row.targetSessionId);
    const candidateWins =
      !existing ||
      row.attachedAt > existing.attachedAt ||
      (row.attachedAt === existing.attachedAt && bindingIdentityKey(id) > bindingIdentityKey(existing.identity));
    if (candidateWins) {
      if (existing) staleIdentities.push(existing.identity);
      winnersByTarget.set(row.targetSessionId, {
        identity: id,
        attachedAt: row.attachedAt,
        cardMessageId: row.attachedViaCardMessageId,
      });
    } else {
      staleIdentities.push(id);
    }
  }
  return { winnersByTarget, staleIdentities };
}
