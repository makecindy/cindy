import type { Maker } from '@cindy/maker-core';

type OrcaRole = 'lead' | 'worker';

interface OrcaRoleCreateOpts {
  orcaRole?: OrcaRole | null;
  vendorOptions?: Record<string, unknown>;
}

export const knownNonOrcaSessionIds = new Set<string>();
const orcaMcpSessions = new Map<string, { role: OrcaRole | null; hydrated: boolean }>();

export function readOrcaRoleFromVendorOptions(
  vendorOptions: Record<string, unknown> | undefined,
): OrcaRole | null {
  const role = vendorOptions?.orcaRole;
  return role === 'lead' || role === 'worker' ? role : null;
}

export function markKnownNonOrcaIfApplicable(sessionId: string, o: OrcaRoleCreateOpts): void {
  if (o.vendorOptions?.orcaRemoteWorker === true) return;
  const role = readOrcaRoleFromVendorOptions(o.vendorOptions);
  if (role === 'lead' || role === 'worker') return;
  if (o.orcaRole === 'lead' || o.orcaRole === 'worker') return;
  knownNonOrcaSessionIds.add(sessionId);
}

export function markOrcaMcpHydratedIfNeeded(sessionId: string, o: OrcaRoleCreateOpts): void {
  const role = readOrcaRoleFromVendorOptions(o.vendorOptions);
  if (role !== 'lead' && role !== 'worker' && o.vendorOptions?.orcaRemoteWorker !== true) return;
  orcaMcpSessions.set(sessionId, { role: role ?? 'worker', hydrated: true });
  knownNonOrcaSessionIds.delete(sessionId);
}

export function isOrcaMcpHydrated(sessionId: string): boolean {
  return orcaMcpSessions.get(sessionId)?.hydrated === true;
}

export function readKnownOrcaSessionRole(sessionId: string): OrcaRole | null {
  return orcaMcpSessions.get(sessionId)?.role ?? null;
}

export function rememberOrcaSessionRole(sessionId: string, role: OrcaRole | null): void {
  const hydrated = isOrcaMcpHydrated(sessionId);
  if (role || hydrated) orcaMcpSessions.set(sessionId, { role, hydrated });
  else orcaMcpSessions.delete(sessionId);
}

export function clearOrcaMcpHydrated(sessionId: string): void {
  orcaMcpSessions.delete(sessionId);
}

export async function releaseOrcaWorkerRuntime(
  maker: Pick<Maker, 'getSession'> | undefined,
  sessionId: string,
  assertCurrent: () => void,
): Promise<void> {
  assertCurrent();
  const session = maker?.getSession(sessionId);
  if (!session?.isRemoteOrcaWorker() || session.getStatus() === 'closed' || session.getStatus() === 'error') return;
  await session.setVendorOptions({ orcaRemoteWorker: false, orcaRemoteLead: null });
  assertCurrent();
  const current = maker?.getSession(sessionId);
  if (current !== session) {
    if (current?.isRemoteOrcaWorker()) throw new Error('Orca Worker runtime changed during release');
    return;
  }
  clearOrcaMcpHydrated(sessionId);
  knownNonOrcaSessionIds.delete(sessionId);
}
