import { ghostInstallApprovalToken, type ConfirmedGhostUninstall, type GhostInstallApproval, type InstalledGhost } from '../../shared/ghost.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { findInstalledGhostByInstanceId, installedGhostPhysicalRelId, parsePluginInstanceId } from '../../shared/pluginIdentity.js';

export interface GhostUninstallOptions {
  skipMarketLedger?: boolean;
  assertCurrent?: () => void;
  onNodeStopSettledLate?: () => void;
  confirmed?: ConfirmedGhostUninstall;
}

export type GhostUninstallLedgerCompletion = (remove: (commit: () => void) => Promise<void>) => Promise<void>;

interface ConfirmationPorts {
  assertOwner: (confirmed: ConfirmedGhostUninstall) => void;
  reject: (code: IpcErrorCode, message: string) => never;
}

export function matchesGhostUninstallApproval(current: GhostInstallApproval, approval: string, fingerprint?: string): boolean {
  return ghostInstallApprovalToken(current) === approval &&
    (approval !== 'invalid' || (fingerprint !== undefined && current.state === 'invalid' && current.fingerprint === fingerprint));
}

function matchesConfirmedGhost(current: InstalledGhost | undefined, confirmed: ConfirmedGhostUninstall): boolean {
  return current !== undefined && installedGhostPhysicalRelId(current) === confirmed.physicalId &&
    current.manifest.version === confirmed.version && matchesGhostUninstallApproval(current.approval, confirmed.approval, confirmed.fingerprint);
}

export async function runGhostUninstall(
  id: string, options: GhostUninstallOptions | undefined, withMarketRemoval: GhostUninstallLedgerCompletion | undefined,
  ports: ConfirmationPorts & {
    withInstallLock: (id: string, run: () => Promise<void>) => Promise<void>;
    readMarketRoster: () => InstalledGhost[] | null;
    availableFromRoster: (roster: InstalledGhost[]) => InstalledGhost[];
    findGhost: (id: string) => InstalledGhost | null | undefined;
    beginMutation: () => () => void;
    uninstallLocked: (id: string, options?: GhostUninstallOptions, withMarketRemoval?: GhostUninstallLedgerCompletion, marketTarget?: InstalledGhost) => Promise<void>;
  },
): Promise<void> {
  const identity = parsePluginInstanceId(id);
  if (!identity) return ports.reject('INVALID_PARAMS', 'id must be a valid Ghost id');
  return ports.withInstallLock(identity.ghostId, async () => {
    options?.assertCurrent?.();
    const { confirmed } = options ?? {};
    if (confirmed) ports.assertOwner(confirmed);
    const roster = withMarketRemoval ? ports.readMarketRoster() : undefined;
    if (roster === null) return ports.reject('PRECONDITION_FAILED', 'Plugin installation roster is unavailable');
    const ghost = roster ? findInstalledGhostByInstanceId(ports.availableFromRoster(roster), id) : ports.findGhost(id);
    if (!ghost) return ports.reject('NOT_FOUND', '目标插件实例已不存在');
    if (confirmed && !matchesConfirmedGhost(ghost, confirmed))
      return ports.reject('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
    const release = ports.beginMutation();
    try {
      await ports.uninstallLocked(id, options, withMarketRemoval, roster ? ghost : undefined);
    } finally { release(); }
  });
}

export async function runGhostUninstallInApprovalLock(
  id: string, relId: string, options: GhostUninstallOptions | undefined, withLedger: GhostUninstallLedgerCompletion | null | undefined,
  remove: (commitMarketRemoval?: () => void) => Promise<void>,
  ports: ConfirmationPorts & { readUninstallRoster: () => InstalledGhost[] | null },
): Promise<void> {
  options?.assertCurrent?.();
  if (options?.confirmed) {
    ports.assertOwner(options.confirmed);
    const current = findInstalledGhostByInstanceId(ports.readUninstallRoster() ?? [], id);
    if (relId !== options.confirmed.physicalId || !matchesConfirmedGhost(current, options.confirmed))
      return ports.reject('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
  }
  return withLedger ? withLedger(remove) : remove();
}

export function ghostUninstallPackageOptions(options: GhostUninstallOptions | undefined, assertOwner: ConfirmationPorts['assertOwner']) {
  options?.assertCurrent?.();
  if (!options?.confirmed) return {};
  const confirmed = options.confirmed;
  return {
    confirmedPackage: { approval: confirmed.approval, fingerprint: confirmed.fingerprint, assertCurrent: () => {
      assertOwner(options.confirmed!);
      options.assertCurrent?.();
    } },
  };
}
