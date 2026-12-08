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
export const readAcknowledgedBotReadPosition = (key: string): number | null => ledger.readAcknowledgedPosition(key);
export const loadAcknowledgedBotReadState = (): BotReadStateMap => ledger.loadAcknowledged();
export const markBotReadPositions = (positions: unknown): string[] => ledger.mark(positions);
export const seedBotReadPositions = (positions: unknown): string[] => ledger.seed(positions);
export const pruneBotReadState = (alive: { botIds?: readonly string[]; groupIds?: readonly string[] }): string[] =>
  ledger.prune(alive);
export const applyBotReadStateUpdate = (raw: unknown): string[] => ledger.update(raw);
export const onBotReadStateChanged = (listener: (changedKeys: readonly string[]) => void): (() => void) =>
  ledger.onChanged(listener);
