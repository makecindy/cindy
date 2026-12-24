import type { PruneCompanionHotWindowArgs, PruneCompanionHotWindowCursor, PruneCompanionHotWindowResult } from '../localDb/worker/opHandlers/companionHotWindowPruneTx.js';
import { MIRROR_ATTACHMENT_MAX_BYTES } from './mirror.js';
import type { CompanionCloudState } from './state.js';
import { errorCode, type CompanionLog } from './types.js';

export const COMPANION_HOT_WINDOW_KEEP_MS = 30 * 24 * 60 * 60_000;
export const COMPANION_HOT_WINDOW_KEEP_MESSAGES = 300;
export const COMPANION_HOT_WINDOW_BATCH_SIZE = 100;
export const COMPANION_HOT_WINDOW_MAX_BATCHES_PER_TICK = 5;
export const COMPANION_HOT_WINDOW_PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
export const COMPANION_HOT_WINDOW_PRUNE_INITIAL_DELAY_MS = 5 * 60_000;

export interface CompanionHotWindowPruneCandidate { botId: string; actorId: string }
export interface CompanionHotWindowPruneTickResult { botId: string | null; deletedCount: number; batches: number; skippedGate6Count: number }

const EMPTY_TICK: CompanionHotWindowPruneTickResult = { botId: null, deletedCount: 0, batches: 0, skippedGate6Count: 0 };
const yieldTick = () => new Promise<void>(resolve => { setImmediate(resolve); });

export async function pruneCompanionHotWindowTick(deps: {
  live: () => boolean;
  assertCurrent: () => void;
  candidates: () => CompanionHotWindowPruneCandidate[];
  state: CompanionCloudState;
  isEligible: (botId: string, actorId: string) => boolean;
  isBotBusy?: (botId: string) => Promise<boolean>;
  canonicalSession: (botId: string) => Promise<string | null>;
  syncSince: (botId: string) => number | undefined;
  pruneBatch: (args: PruneCompanionHotWindowArgs) => Promise<PruneCompanionHotWindowResult>;
  publish: () => void;
  lastPrunedAt: Map<string, number>;
  now?: () => number;
  yieldBetweenBatches?: () => Promise<void>;
  keepMs?: number;
  keepVisibleMessages?: number;
  batchSize?: number;
  maxBatchesPerTick?: number;
  maxAttachmentBytes?: number;
  log?: CompanionLog;
}): Promise<CompanionHotWindowPruneTickResult> {
  if (!deps.live()) return EMPTY_TICK;
  const now = deps.now ?? Date.now;
  const yieldStep = deps.yieldBetweenBatches ?? yieldTick;
  const keepMs = deps.keepMs ?? COMPANION_HOT_WINDOW_KEEP_MS;
  const keepVisibleMessages = deps.keepVisibleMessages ?? COMPANION_HOT_WINDOW_KEEP_MESSAGES;
  const batchSize = Math.max(1, Math.min(COMPANION_HOT_WINDOW_BATCH_SIZE, deps.batchSize ?? COMPANION_HOT_WINDOW_BATCH_SIZE));
  const maxBatchesPerTick = Math.max(1, deps.maxBatchesPerTick ?? COMPANION_HOT_WINDOW_MAX_BATCHES_PER_TICK);
  const maxAttachmentBytes = deps.maxAttachmentBytes ?? MIRROR_ATTACHMENT_MAX_BYTES;
  const readyMirror = (botId: string, actorId: string, sessionId?: string) => {
    const entry = deps.state.bot(botId);
    if (!entry || entry.actorId !== actorId || !entry.roomId || entry.pendingRebuild || !entry.mirror || entry.mirror.createdAt <= 0 || !entry.backfill?.done) return null;
    if (sessionId && (entry.mirror.sessionId !== sessionId || entry.backfill.sessionId !== sessionId)) return null;
    return entry.mirror;
  };
  const ordered = deps.candidates()
    .filter(({ botId, actorId }) => deps.isEligible(botId, actorId))
    .sort((a, b) => (deps.lastPrunedAt.get(a.botId) ?? 0) - (deps.lastPrunedAt.get(b.botId) ?? 0));

  for (const { botId, actorId } of ordered) {
    deps.assertCurrent();
    if (!deps.isEligible(botId, actorId) || !readyMirror(botId, actorId)) continue;
    const sessionId = await deps.canonicalSession(botId);
    deps.assertCurrent();
    if (!sessionId || !readyMirror(botId, actorId, sessionId)) continue;
    if (deps.isBotBusy && await deps.isBotBusy(botId)) continue;
    deps.assertCurrent();
    if (!deps.isEligible(botId, actorId)) continue;

    const keepAfterMs = now() - keepMs;
    const minCreatedAt = deps.syncSince(botId);
    let afterCursor: PruneCompanionHotWindowCursor | undefined;
    let totalDeleted = 0;
    let totalSkipped = 0;
    let batches = 0;
    let touchedBot = false;
    for (let batchIndex = 0; batchIndex < maxBatchesPerTick; batchIndex += 1) {
      if (batchIndex > 0) {
        await yieldStep();
        deps.assertCurrent();
        if (!deps.isEligible(botId, actorId) || (deps.isBotBusy && await deps.isBotBusy(botId))) break;
        deps.assertCurrent();
      }
      const mirror = readyMirror(botId, actorId, sessionId);
      if (!mirror) break;
      const result = await deps.pruneBatch({
        sessionId, mirrorCreatedAt: mirror.createdAt, mirrorId: mirror.id,
        ...(minCreatedAt !== undefined ? { minCreatedAt } : {}),
        keepAfterMs, keepVisibleMessages, maxAttachmentBytes, batchSize,
        ...(afterCursor ? { afterCursor } : {}),
      });
      deps.assertCurrent();
      batches += 1;
      totalDeleted += result.deletedCount;
      totalSkipped += result.skippedGate6Count;
      if (result.deletedCount > 0 || result.hasMore) touchedBot = true;
      if (result.maxDeletedCreatedAt !== null) {
        const nextPrunedBefore = result.maxDeletedCreatedAt + 1;
        let updated = false;
        deps.state.update(botId, actorId, target => {
          if (target.localPrunedBefore === undefined || nextPrunedBefore > target.localPrunedBefore) {
            target.localPrunedBefore = nextPrunedBefore;
            updated = true;
          }
        });
        if (updated) deps.publish();
      }
      if (!result.hasMore || !result.nextCursor) break;
      afterCursor = result.nextCursor;
    }
    deps.lastPrunedAt.set(botId, now());
    if (touchedBot) {
      if (totalDeleted > 0) deps.log?.info?.('Companion local hot window pruned', { actorId, deletedCount: totalDeleted, batches, skippedGate6Count: totalSkipped });
      return { botId, deletedCount: totalDeleted, batches, skippedGate6Count: totalSkipped };
    }
  }
  return EMPTY_TICK;
}

export function logHotWindowPruneError(log: CompanionLog | undefined, error: unknown): void {
  log?.warn('Companion hot window prune skipped', { code: errorCode(error) });
}
