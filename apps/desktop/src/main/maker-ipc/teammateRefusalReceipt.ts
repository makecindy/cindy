import { createHash } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import { buildSessionDeepLink } from '../sessionDeepLink.js';
import type { BotAuthorizationInputGuard } from './botAuthorizationService.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { runTaskActionRequest } from './taskActionAuthorization.js';
import { readTaskResponsibilities } from './botTaskResponsibility.js';

const pendingCreations = new Map<string, Promise<void>>();

export function beginTeammateTaskCreation(childId: string): () => void {
  let settle!: () => void;
  const completion = new Promise<void>(resolve => { settle = resolve; });
  pendingCreations.set(childId, completion);
  return () => {
    pendingCreations.delete(childId);
    settle();
  };
}

export function waitForPendingTeammateTaskCreation(childId: string): Promise<void> | undefined {
  return pendingCreations.get(childId);
}

async function refusalReceiptRecipient(
  db: Pick<DbClient, 'queryOne'>, root: string, childId: string,
): Promise<string | null> {
  const child = await db.queryOne<{ origin: string }>(`
    SELECT created_by_session AS origin FROM sessions
    WHERE id = ? AND source = 'desktop' AND status = 'active' AND hidden_at IS NULL
      AND orca_role IS NULL AND orca_remote_lead IS NULL AND remote_host_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = sessions.id)
  `, [childId]);
  const origin = parseSessionCreatedBy(child?.origin);
  if (!origin || origin.deviceId || origin.sessionId === childId) return null;
  const recipient = await db.queryOne<{ id: string; botId: string }>(`
    SELECT target.id, b.id AS botId FROM bot_profiles b
    JOIN bot_session_links opener ON opener.bot_id = b.id AND opener.session_id = ?
    JOIN sessions source ON source.id = opener.session_id
    JOIN bot_session_links canonical ON canonical.bot_id = b.id AND canonical.session_id = b.canonical_session_id
    JOIN sessions target ON target.id = canonical.session_id
    WHERE b.status = 'active' AND canonical.role = 'canonical' AND canonical.archived_at IS NULL
      AND opener.role IN ('canonical', 'thread', 'group', 'channel', 'routine') AND opener.archived_at IS NULL
      AND source.source = 'bot' AND source.status = 'active' AND source.remote_host_id IS NULL
      AND target.source = 'bot' AND target.status = 'active' AND target.remote_host_id IS NULL
  `, [origin.sessionId]);
  if (!recipient || (origin.botId && origin.botId !== recipient.botId)) return null;
  const creation = pendingCreations.get(childId);
  const isRecorded = async () => (await readTaskResponsibilities(root, recipient.botId))[childId]?.created === true;
  if (await isRecorded()) return recipient.id;
  if (!creation) return null;
  await creation;
  return await isRecorded() ? recipient.id : null;
}

function refusalReceiptClientId(child: string, instance: string, generation: number): string {
  return 'teammate-refusal:' + createHash('sha256').update(JSON.stringify([child, instance, generation])).digest('hex');
}

type ReceiptInput = {
  targetSessionId: string;
  clientId: string;
  message: string;
  authorizationGuard: BotAuthorizationInputGuard;
};

export async function deliverTeammateRefusalReceipt(
  owner: { sessionId: string; instanceId: string; generation: number },
  deps: {
    db: Pick<DbClient, 'queryOne'>;
    root: string;
    deviceId: string;
    assertCurrent(): void;
    send(input: ReceiptInput): Promise<{ ok: boolean }>;
  },
): Promise<void> {
  deps.assertCurrent();
  const recipient = () => refusalReceiptRecipient(deps.db, deps.root, owner.sessionId);
  const targetSessionId = await recipient();
  deps.assertCurrent();
  if (!targetSessionId) return;
  const validate = async () => {
    deps.assertCurrent();
    if (await recipient() !== targetSessionId) throw new Error('CREATOR_CHANGED');
    deps.assertCurrent();
  };
  const link = buildSessionDeepLink(owner.sessionId, { deviceId: deps.deviceId });
  const result = await runTaskActionRequest(() => deps.send({
    targetSessionId,
    clientId: refusalReceiptClientId(owner.sessionId, owner.instanceId, owner.generation),
    message: `你创建的任务已停止。模型供应商的安全策略拦截了本次回复。此回执仅供知悉。\n${link}`,
    authorizationGuard: { validate, assertCurrent: deps.assertCurrent },
  }));
  if (!result.ok) throw new Error('RECEIPT_UNAVAILABLE');
}
