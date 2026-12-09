import { isDeepStrictEqual } from 'node:util';
import type { chatMigrationReceipts } from './chatMigrationReceipts.js';
import type { ServerPlan } from './chatExecutionCore.js';
import type { BotGroupPlanView } from '../../shared/botGroupChat.js';

type ReceiptStore = Pick<ReturnType<typeof chatMigrationReceipts>, 'inspect'>;
type LocalPlan = Pick<BotGroupPlanView, 'id' | 'status' | 'currentStep' | 'steps'>;
type ImportedPlan = Pick<ServerPlan, 'id' | 'source_message_id' | 'status' | 'current_step' | 'steps'>;

export interface GroupHistorySources {
  receipts: ReceiptStore;
  current(): boolean;
  source(groupId: string): Promise<{ sequence: number; plans: LocalPlan[] } | null>;
  snapshot(roomId: string): Promise<{ id: string; joined: boolean; archived: boolean } | null>;
  cursor(roomId: string, sourceId: string): Promise<string | null>;
  plans(roomId: string): Promise<ImportedPlan[]>;
  planMessage(roomId: string, sourceId: string, planId: string): Promise<string | null>;
  actorId(localBotId: string): string | undefined;
}

function completeCursor(sourceId: string, sequence: number, cursor: string | null): boolean {
  if (!cursor || !Number.isSafeInteger(sequence) || sequence < 1) return false;
  const prefix = `desktop:${sourceId}:${String(sequence).padStart(20, '0')}`;
  return cursor === prefix || (cursor.startsWith(prefix) && /^:\d{6}:done$/.test(cursor.slice(prefix.length)));
}

function samePlan(source: LocalPlan, target: ImportedPlan, actor: GroupHistorySources['actorId']) {
  return source.status === target.status && source.currentStep === target.current_step &&
    source.steps.length === target.steps.length && source.steps.every((step, index) => {
      const other = target.steps[index];
      const expectedActor = actor(step.botId);
      return !!expectedActor && other && other.position === step.position && other.task === step.task &&
        other.status === step.status && other.botId === expectedActor;
    });
}

export async function inspectImportedGroup(groupId: string, ports: GroupHistorySources) {
  const unavailable = { status: 'unverified' } as const;
  if (!ports.current()) return unavailable;
  try {
    const receipt = ports.receipts.inspect(groupId);
    if (receipt.source !== 'primary' || receipt.value.version !== 2) return unavailable;
    const { roomId, sequence } = receipt.value;
    const source = await ports.source(groupId);
    if (!ports.current() || !source || source.sequence !== sequence) return unavailable;
    if (roomId !== groupId && (await ports.snapshot(groupId) || !ports.current())) return unavailable;
    const room = await ports.snapshot(roomId);
    if (!ports.current() || !room || room.id !== roomId || !room.joined || room.archived) return unavailable;
    const cursor = await ports.cursor(roomId, groupId);
    if (!ports.current() || !completeCursor(groupId, sequence, cursor)) return unavailable;
    const targets = source.plans.length ? await ports.plans(roomId) : [];
    const planIds = new Map<string, string>();
    for (const plan of source.plans) {
      if (!ports.current()) return unavailable;
      const messageId = await ports.planMessage(roomId, groupId, plan.id);
      const matches = targets.filter(row => row.source_message_id === messageId);
      const match = matches[0];
      if (!messageId || matches.length !== 1 || !match || !samePlan(plan, match, ports.actorId) ||
          [...planIds.values()].includes(match.id)) return unavailable;
      planIds.set(plan.id, match.id);
    }
    if (!ports.current()) return unavailable;
    if (!isDeepStrictEqual(source, await ports.source(groupId)) || !ports.current()) return unavailable;
    const latest = ports.receipts.inspect(groupId);
    if (latest.source !== 'primary' || latest.value.version !== 2 ||
        latest.value.roomId !== roomId || latest.value.sequence !== sequence || !ports.current()) return unavailable;
    return { status: 'matched', roomId, planIds } as const;
  } catch {
    return unavailable;
  }
}
