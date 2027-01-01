import { effectiveAuthenticationFingerprint, type ConnectionPool, type HostConfig } from '@cindy/maker-remote-ssh';

export function remoteConnectionFieldsChanged(left: HostConfig, right: HostConfig): boolean {
  return left.hostname !== right.hostname
    || left.port !== right.port
    || left.user !== right.user
    || left.hostKeyAlias !== right.hostKeyAlias
    || left.strictHostKeyChecking !== right.strictHostKeyChecking
    || effectiveAuthenticationFingerprint(left) !== effectiveAuthenticationFingerprint(right);
}

export class SshHostOwnershipConflictError extends Error {
  constructor(readonly aliases: readonly string[]) {
    super(`SSH host ownership changed while adding: ${aliases.join(', ')}`);
    this.name = 'SshHostOwnershipConflictError';
  }
}

export async function reconcileSshDirectory(
  hosts: HostConfig[],
  pool: Pick<ConnectionPool, 'list' | 'hydrate'>,
  invalidate: (id: string, check: () => void) => Promise<void>,
  check: () => void,
  options?: { requiredManagedAliases: ReadonlySet<string>; alreadyInvalidated: ReadonlySet<string>; preserveExistingEndpoints: boolean },
) {
  const nextById = new Map(hosts.map((host) => [host.id, host]));
  const ownershipConflicts = Array.from(options?.requiredManagedAliases ?? []).filter(
    (alias) => nextById.get(alias)?.managedByCindy !== true,
  );
  if (ownershipConflicts.length > 0) {
    throw new SshHostOwnershipConflictError(ownershipConflicts);
  }
  const changedOrRemoved: string[] = [];
  for (const current of pool.list()) {
    const next = nextById.get(current.config.id);
    if ((!next || remoteConnectionFieldsChanged(current.config, next))
      && !options?.alreadyInvalidated.has(current.config.id)) {
      changedOrRemoved.push(current.config.id);
    }
  }
  if (options?.preserveExistingEndpoints && changedOrRemoved.length > 0) {
    throw new Error(
      `SSH config changed for existing aliases during add: ${changedOrRemoved.join(', ')}`,
    );
  }
  check();
  await Promise.all(changedOrRemoved.map(id => invalidate(id, check)));
  check();
  await pool.hydrate(hosts, check);
}

export interface SshReloadPorts<T> {
  hydrate(assertCurrent: () => void): Promise<void>;
  refreshPinned(assertCurrent: () => void): Promise<void>;
  snapshot(): T;
  reportFailure(error: unknown): void;
}

export async function reloadSshDirectory<T>(ports: SshReloadPorts<T>, assertCurrent: () => void) {
  assertCurrent();
  try {
    await ports.hydrate(assertCurrent);
  } catch (error) {
    assertCurrent();
    ports.reportFailure(error);
  }
  assertCurrent();
  await ports.refreshPinned(assertCurrent);
  assertCurrent();
  return ports.snapshot();
}
