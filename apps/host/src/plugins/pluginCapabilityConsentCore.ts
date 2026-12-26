import {
  ensurePluginTaskApproval,
  pluginCapabilityApproval,
  type PluginTaskApprovalGate,
  type PluginTaskCapability,
} from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { GhostInstallConsentFacts } from '../../../desktop/src/shared/ghostInstallConsent.js';
import { pluginTaskApprovalIdentity } from './pluginTaskApprovalGates.js';

export type HostPluginCapabilityAnswer = 'granted' | 'declined' | 'withdrawn';

export interface HostPluginCapabilityConsentOwner {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export interface HostPluginCapabilityConsentPorts {
  getGhost(id: string): InstalledGhost | null;
  owner(): HostPluginCapabilityConsentOwner;
  gate(): PluginTaskApprovalGate;
  canPrompt(id: string): boolean;
  prompt(id: string, facts: GhostInstallConsentFacts, isCurrent: () => boolean): Promise<HostPluginCapabilityAnswer>;
  approve(id: string, revision: string, isCurrent: () => boolean, capability: PluginTaskCapability): Promise<boolean>;
  approved(id: string): void;
}

export interface HostPluginCapabilityConsent {
  ensure(id: string, capability: PluginTaskCapability, isCurrent: () => boolean, signal: AbortSignal): Promise<boolean>;
}

export function createHostPluginCapabilityConsent(ports: HostPluginCapabilityConsentPorts): HostPluginCapabilityConsent {
  const turns = new Map<string, Promise<void>>();

  async function attempt(id: string, capability: PluginTaskCapability, isCurrent: () => boolean): Promise<boolean> {
    const approved = pluginCapabilityApproval(capability);
    const ghost = ports.getGhost(id);
    if (!isCurrent()) return false;
    if (approved(ghost)) return true;
    const owner = ports.owner();
    if (!ghost || !owner.dataOwnerId || !ports.canPrompt(id)) return false;
    const revision = ghostInstallApprovalToken(ghost.approval);
    const active = () => {
      const current = ports.owner();
      return isCurrent() && current.dataOwnerId === owner.dataOwnerId && current.ownerGeneration === owner.ownerGeneration &&
        ghostInstallApprovalToken(ports.getGhost(id)?.approval) === revision;
    };
    const consent = { granted: false, declined: false };
    await ports.gate().request(
      `${capability}:${id}`,
      pluginTaskApprovalIdentity(owner, ghost.approval),
      false,
      async () => {
        try {
          consent.granted = await ensurePluginTaskApproval(id, {
            getGhost: pluginId => ports.getGhost(pluginId),
            isCurrent: active,
            confirm: async facts => {
              const answer = await ports.prompt(id, facts, active);
              consent.declined = answer === 'declined';
              return answer === 'granted';
            },
            approve: (pluginId, expected, current) => ports.approve(pluginId, expected, current, capability),
          }, capability);
        } catch {
          consent.granted = false;
        }
        return !consent.declined;
      },
    );
    if (!consent.granted) return false;
    ports.approved(id);
    return active() && approved(ports.getGhost(id));
  }

  function inTurn(id: string, run: () => Promise<boolean>): Promise<boolean> {
    const result = (turns.get(id) ?? Promise.resolve()).then(run);
    const turn = result.then(() => {}, () => {});
    turns.set(id, turn);
    void turn.then(() => {
      if (turns.get(id) === turn) turns.delete(id);
    });
    return result;
  }

  return {
    async ensure(id, capability, isCurrent, signal) {
      if (!isCurrent() || signal.aborted) return false;
      if (pluginCapabilityApproval(capability)(ports.getGhost(id))) return true;
      const released = new Promise<false>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
      try {
        return await Promise.race([inTurn(id, () => attempt(id, capability, isCurrent)), released]);
      } catch {
        return false;
      }
    },
  };
}
