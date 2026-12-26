import type { ContributionHandoffReceipt, ContributionHostWitness } from './contributionHandoffProofCore.js';

export type ContributionHostEndpoint =
  | { readonly state: 'absent' }
  | { readonly state: 'invalid' }
  | { readonly state: 'present'; readonly endpoint: { readonly instanceId: string; readonly pid: number } };

export interface ContributionHostExitPorts {
  profile(): string;
  scope(profile: string): string;
  endpoint(profile: string): ContributionHostEndpoint;
  pidAlive(pid: number): boolean;
  lockFree(profile: string): boolean;
}

export interface ContributionHostExit {
  witness(instance: string): ContributionHostWitness | null;
  exited(receipt: ContributionHandoffReceipt, witness: ContributionHostWitness | null): boolean;
}

export function createContributionHostExit(ports: ContributionHostExitPorts): ContributionHostExit {
  function witness(instance: string): ContributionHostWitness | null {
    try {
      const profile = ports.profile();
      const scope = ports.scope(profile);
      const current = ports.endpoint(profile);
      if (current.state !== 'present' || current.endpoint.instanceId !== instance) return null;
      const { pid } = current.endpoint;
      if (!Number.isSafeInteger(pid) || pid < 2 || !ports.pidAlive(pid)) return null;
      return ports.scope(profile) === scope ? { pid, scope } : null;
    } catch { return null; }
  }

  function exited(receipt: ContributionHandoffReceipt, held: ContributionHostWitness | null): boolean {
    if (!held) return false;
    try {
      const profile = ports.profile();
      if (ports.scope(profile) !== held.scope || ports.pidAlive(held.pid)) return false;
      const current = ports.endpoint(profile);
      if (current.state === 'invalid') return false;
      if (current.state === 'present') {
        const { instanceId, pid } = current.endpoint;
        if (instanceId === receipt.instance) {
          if (pid !== held.pid || !ports.lockFree(profile)) return false;
        } else if (!ports.pidAlive(pid) && !ports.lockFree(profile)) {
          return false;
        }
      } else if (!ports.lockFree(profile)) {
        return false;
      }
      return ports.scope(profile) === held.scope && !ports.pidAlive(held.pid);
    } catch { return false; }
  }

  return { witness, exited };
}
