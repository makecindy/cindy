import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { PluginMarketItem } from '../../shared/pluginMarket.js';

export type PendingUpdate = { pluginId: string; releaseId: string; version: string };
type Reader = (runtimeId: string, approval: string) => { update: PendingUpdate; busy: boolean } | undefined;
const readers = new Set<Reader>();

export function registerPendingUpdateReader(reader: Reader) {
  readers.add(reader);
  return () => readers.delete(reader);
}

function preparedUpdateForGhost(ghost: InstalledGhost) {
  if (ghost.approval?.state !== 'approved') return;
  const id = installedGhostStoragePart(ghost);
  const approval = ghostInstallApprovalToken(ghost.approval);
  for (const read of readers) {
    const pending = read(id, approval);
    if (pending) return pending;
  }
}

export function pendingUpdateForGhost(ghost: InstalledGhost) {
  const prepared = preparedUpdateForGhost(ghost);
  return prepared?.busy ? prepared.update : undefined;
}

export function pendingUpdateFields(ghost: InstalledGhost | null | undefined, pluginId: string, releaseId: string, desktop: boolean) {
  const prepared = ghost && preparedUpdateForGhost(ghost);
  if (!prepared || prepared.update.pluginId !== pluginId || prepared.update.releaseId !== releaseId) return {};
  return desktop && prepared.busy ? { pendingUpdateVersion: prepared.update.version } : { updateScheduled: true as const };
}

export function marketUpdateCandidates(channel: string, result: unknown): PluginMarketItem[] {
  let items: PluginMarketItem[];
  switch (channel) {
    case 'plugin-market:detail':
      items = [result as PluginMarketItem];
      break;
    case 'plugin-market:recommendations':
      items = result as PluginMarketItem[];
      break;
    case 'plugin-market:snapshot':
    case 'plugin-market:lookup':
    case 'plugin-market:query':
      items = (result as { items: PluginMarketItem[] }).items;
      break;
    default:
      return [];
  }
  return items.filter(item => item.installState === 'update-available' && !item.updateRequiresConsent);
}
