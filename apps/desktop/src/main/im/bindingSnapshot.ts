import type { IdentityKey } from '@cindy/im';
import type { ImBindingSnapshotRow } from '../../shared/imClientControl.js';

export function bindingIdentityKey(id: IdentityKey): string {
  // NUL 分隔(渠道 id 不可能含 \0, 无碰撞);scopeKey 是 thread 能力渠道的
  // 会话维度(slack thread root ts), 无 thread 渠道(feishu)恒缺省 = ''。
  return [id.channel, id.botContextId, id.userId, id.scopeKey ?? ''].join('\u0000');
}

// Resolve duplicates in a snapshot before publishing an index or projecting a read.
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
      // '' = 无 scope(feishu);非空 = slack thread root ts
      ...(row.scopeKey ? { scopeKey: row.scopeKey } : {}),
    };

    // Older builds allowed multiple identities to point at one desktop
    // session even though the session has only one interaction listener.
    // Keep the most recent takeover and identify stale rows for the caller.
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
