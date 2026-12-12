import type { BotImPluginPairingCandidate } from '../../../shared/botImConnection.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';

const entries = new Map<string, BotImPluginPairingCandidate[]>();
let owner: string | undefined;

export function clearPluginImPairingCandidates(pluginId?: string): void {
  if (pluginId === undefined) entries.clear();
  else entries.delete(pluginId);
}

function currentEntries() {
  const current = activeOwnerScopeKey();
  if (current !== owner || isAppSessionBoundaryPending()) entries.clear();
  owner = current;
  return entries;
}

export function replacePluginImCandidates(pluginId: string, candidates: BotImPluginPairingCandidate[]): void {
  if (candidates.length) currentEntries().set(pluginId, candidates);
  else currentEntries().delete(pluginId);
}

export function pluginImCandidateViews(enabled: (pluginId: string) => boolean): Record<string, BotImPluginPairingCandidate[]> {
  const current = currentEntries();
  for (const pluginId of current.keys()) {
    if (!enabled(pluginId)) current.delete(pluginId);
  }
  return Object.fromEntries(Array.from(current, ([id, candidates]) => [id, candidates.map(candidate => ({ ...candidate }))]));
}
