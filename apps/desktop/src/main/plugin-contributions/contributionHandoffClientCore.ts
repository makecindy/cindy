import { z } from 'zod';
import { throwIpcError } from '../utils/ipcValidate.js';
import { CONTRIBUTION_HANDOFF_REQUIRED, contributionHandoffChallengeSchema } from './contributionHandoffProofCore.js';
import type { ContributionHandoffWindow, ContributionWriterHandoff } from './contributionWriterHandoffCore.js';

export const CONTRIBUTION_EXECUTION_CHANNELS = new Set([
  'plugin-contributions:prepare',
  'plugin-contributions:submit',
  'plugin-contributions:discard',
]);

export type ContributionHandoffCall = (channel: string, arg?: unknown) => Promise<unknown>;

const issued = z.object({ version: z.literal(1), instance: z.string().min(1), challenge: contributionHandoffChallengeSchema }).strict();
const accepted = z.object({ accepted: z.boolean() }).strict();

export interface ContributionHandoffClientPorts {
  writers: Pick<ContributionWriterHandoff, 'seal' | 'handback' | 'current' | 'hostExited'>;
  account(): { accountDigest: string; profile: string };
}

function windowUnavailable(): never {
  throwIpcError('PERMISSION_DENIED', 'Original Host window unavailable');
}

export function createContributionHandoffClient(ports: ContributionHandoffClientPorts) {
  let queue: Promise<unknown> = Promise.resolve();

  function holds(window: ContributionHandoffWindow): boolean {
    const { state, receipt } = ports.writers.current();
    if (state !== 'sealed' || !receipt) return false;
    const binding = window.binding();
    return receipt.instance === binding.instance && receipt.streamId === binding.streamId &&
      receipt.connectionGeneration === binding.connectionGeneration && receipt.documentId === binding.documentId &&
      receipt.windowRole === binding.windowRole && receipt.dataOwnerId === binding.dataOwnerId &&
      receipt.ownerGeneration === binding.ownerGeneration;
  }

  async function reclaim(call: ContributionHandoffCall): Promise<boolean> {
    const { state, receipt } = ports.writers.current();
    if (state === 'open') return true;
    if (state !== 'sealed' || !receipt) return false;
    return ports.writers.handback(await call('plugin-contributions:handoff-return', receipt.handoffId));
  }

  async function release(window: ContributionHandoffWindow, call: ContributionHandoffCall): Promise<boolean> {
    const { state, receipt } = ports.writers.current();
    if (state === 'sealed' && receipt && receipt.instance !== window.binding().instance) {
      return ports.writers.hostExited(receipt.instance);
    }
    return reclaim(call);
  }

  async function handoff(window: ContributionHandoffWindow, call: ContributionHandoffCall): Promise<void> {
    window.assertCurrent();
    if (holds(window)) return;
    if (!await release(window, call)) throwIpcError('PRECONDITION_FAILED', 'Contribution writes are still held by another Host');
    const challenge = await call('plugin-contributions:handoff-issue');
    if (challenge === undefined) windowUnavailable();
    const grant = issued.parse(challenge);
    if (grant.instance !== window.binding().instance) throwIpcError('PRECONDITION_FAILED', 'Contribution Host changed');
    const receipt = await ports.writers.seal(window, ports.account(), grant.challenge);
    const decision = await call('plugin-contributions:handoff-accept', receipt);
    if (decision !== undefined && accepted.parse(decision).accepted) return;
    await reclaim(call).catch(() => false);
    if (decision === undefined) windowUnavailable();
    throwIpcError('PRECONDITION_FAILED', 'Contribution Host refused the writer handoff');
  }

  return {
    ensure(window: ContributionHandoffWindow, call: ContributionHandoffCall): Promise<void> {
      const work = queue.catch(() => undefined).then(() => handoff(window, call));
      queue = work;
      return work;
    },
    reclaim(call: ContributionHandoffCall): Promise<boolean> {
      const work = queue.catch(() => undefined).then(() => reclaim(call));
      queue = work;
      return work;
    },
    async recover(error: unknown, call: ContributionHandoffCall): Promise<void> {
      const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
      if (code !== 'PRECONDITION_FAILED' || (message !== CONTRIBUTION_HANDOFF_REQUIRED && message !== `[${code}] ${CONTRIBUTION_HANDOFF_REQUIRED}`)) return;
      await this.reclaim(call).catch(() => false);
    },
  };
}

export type ContributionHandoffClient = ReturnType<typeof createContributionHandoffClient>;
