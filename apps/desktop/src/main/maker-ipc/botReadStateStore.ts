/**
 * botReadStateStore — the desktop binding of the owner-scoped companion read ledger.
 *
 * The ledger itself (file layout, forward-only merge, pruning, bounded size) lives in
 * `botReadStateStoreCore.ts` so the Host can share the exact same file and rules without
 * Electron. This module only binds it to the active data owner's directory and keeps the
 * in-process change listeners the windows and device-link invalidation already use.
 * See `docs/product-rules/cindy-bots-runtime.md`「导航未读与系统角标」.
 */

import { ownerScopedUserDataPath } from '../appSessionState.js';
import {
  applyBotReadPositions,
  createBotReadStateLedger,
  isBotReadStateKey,
  normalizeBotReadState,
  pruneBotReadPositions,
  type BotReadStateMap,
} from './botReadStateStoreCore.js';

export type { BotReadStateMap } from './botReadStateStoreCore.js';
export {
  applyBotReadPositions,
  isBotReadStateKey,
  normalizeBotReadState,
  pruneBotReadPositions,
};

const ledger = createBotReadStateLedger(() => ownerScopedUserDataPath());

export const loadBotReadState = (): BotReadStateMap => ledger.load();
export const readBotReadPosition = (key: string): number | null => ledger.readPosition(key);
/** Old scalar positions are retained as legacy acknowledgements, never discarded. */
export const loadAcknowledgedBotReadState = (): BotReadStateMap => ledger.loadAcknowledged();
/** Advance positions (never backwards). Returns the changed keys. */
export const markBotReadPositions = (positions: unknown): string[] => ledger.mark(positions);
/** Give conversations without a position one; existing positions stay. */
export const seedBotReadPositions = (positions: unknown): string[] => ledger.seed(positions);
export const pruneBotReadState = (alive: { botIds?: readonly string[]; groupIds?: readonly string[] }): string[] =>
  ledger.prune(alive);
/** Apply one window report ({ mark?, seed?, prune? }); returns the keys that changed. */
export const applyBotReadStateUpdate = (raw: unknown): string[] => ledger.update(raw);
export const onBotReadStateChanged = (listener: (changedKeys: readonly string[]) => void): (() => void) =>
  ledger.onChanged(listener);
