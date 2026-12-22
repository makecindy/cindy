import { getAppCapabilities } from '../appCapabilities.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { ghostRequiresCindyAccount, type GhostManifest, type InstalledGhost } from '../../shared/ghost.js';
import type { SupportedLocale } from '../../shared/locale.js';
import {
  findInstalledGhostByInstanceId,
  installedGhostStoragePart,
  parsePluginInstallRelId,
  parsePluginStoragePart,
  resolvePluginInstanceQuery,
} from '../../shared/pluginIdentity.js';
import type { GhostOwnerScope } from './ghostOwnerScope.js';
import type { InstalledGhostTargetFacts } from './GhostManager.js';

export interface GhostAvailabilityManager {
  findInstalledInstance(id: string): InstalledGhost | null | undefined;
  readInstalledInstanceTarget?(id: string): InstalledGhostTargetFacts | null | undefined;
  readInstalledInstanceApproval?(id: string): { revision: string; manifest: GhostManifest } | undefined;
  list(): InstalledGhost[];
  listReadOnly?(locale?: SupportedLocale): InstalledGhost[];
  listAsync(): Promise<InstalledGhost[]>;
}

export interface GhostInstanceLookup {
  getGhostManager(): Pick<GhostAvailabilityManager, 'findInstalledInstance'>;
  isGhostAvailableForActiveSession(id: string): boolean;
  availableGhosts(): InstalledGhost[];
}

export interface GhostTargetLookup {
  getGhostManager(): Pick<GhostAvailabilityManager, 'readInstalledInstanceTarget'>;
  findGhostForInstanceId(id: string): InstalledGhost | null;
}

export function isGhostAvailableForSessionIn(
  managerSingleton: GhostAvailabilityManager | null | undefined,
  id: string,
  options: { readOnly?: boolean; roster?: readonly InstalledGhost[] } = {},
): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const identity = parsePluginStoragePart(id) ?? parsePluginInstallRelId(id);
  const ghostId = identity?.ghostId ?? id;
  if (getAppCapabilities().canUseCindyAccountServices) return true;
  if (!options.readOnly && !options.roster) {
    const approved = managerSingleton?.readInstalledInstanceApproval?.(id);
    if (approved) return !ghostRequiresCindyAccount(approved.manifest);
    const exact = managerSingleton?.findInstalledInstance(id);
    if (exact) return !ghostRequiresCindyAccount(exact.manifest);
  }
  const ghosts = options.roster ?? (options.readOnly
    ? (managerSingleton?.listReadOnly?.() ?? managerSingleton?.list() ?? [])
    : (managerSingleton?.list() ?? []));
  const target = findInstalledGhostByInstanceId(ghosts, id);
  return target ? !ghostRequiresCindyAccount(target.manifest)
    : !ghosts.some(ghost => ghost.manifest.id === ghostId && ghostRequiresCindyAccount(ghost.manifest));
}

export function availableGhostsIn(
  getGhostManager: () => GhostAvailabilityManager,
  options: { readOnly?: boolean; roster?: readonly InstalledGhost[]; locale?: SupportedLocale } = {},
): InstalledGhost[] {
  if (isAppSessionBoundaryPending()) return [];
  const accountServices = getAppCapabilities().canUseCindyAccountServices;
  const ghosts = options.roster ?? (() => {
    const manager = getGhostManager();
    return options.readOnly ? (manager.listReadOnly?.(options.locale) ?? manager.list()) : manager.list();
  })();
  return ghosts.filter(ghost => accountServices || !ghostRequiresCindyAccount(ghost.manifest));
}

export function findGhostForInstanceIdIn(
  lookup: GhostInstanceLookup,
  id: string,
  namespace?: string | null,
): InstalledGhost | null {
  if (namespace === undefined) {
    if (isAppSessionBoundaryPending()) return null;
    const ghost = lookup.getGhostManager().findInstalledInstance(id);
    if (ghost) return lookup.isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) ? ghost : null;
  }
  const resolved = resolvePluginInstanceQuery(lookup.availableGhosts(), id, namespace);
  return resolved.status === 'unique' ? resolved.ghost : null;
}

export function findGhostTargetForInstanceIdIn(
  lookup: GhostTargetLookup,
  id: string,
): InstalledGhostTargetFacts | InstalledGhost | null {
  if (isAppSessionBoundaryPending()) return null;
  const target = lookup.getGhostManager().readInstalledInstanceTarget?.(id);
  if (target === null) return null;
  if (target) {
    if (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(target.manifest)) {
      return null;
    }
    return target;
  }
  return lookup.findGhostForInstanceId(id);
}

export async function listInstalledGhostsForOwner(
  ghostOwnerScope: Pick<GhostOwnerScope, 'capture' | 'isCurrent' | 'isStable'>,
  getGhostManager: () => Pick<GhostAvailabilityManager, 'listAsync'>,
): Promise<InstalledGhost[]> {
  const owner = ghostOwnerScope.capture();
  if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return [];
  const ghosts = await getGhostManager().listAsync();
  if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return [];
  return ghosts;
}

export async function listAvailableGhostsFrom(
  listInstalledGhostsAsync: () => Promise<InstalledGhost[]>,
): Promise<InstalledGhost[]> {
  const ghosts = await listInstalledGhostsAsync();
  if (isAppSessionBoundaryPending()) return [];
  const accountServices = getAppCapabilities().canUseCindyAccountServices;
  return ghosts.filter(ghost => accountServices || !ghostRequiresCindyAccount(ghost.manifest));
}
