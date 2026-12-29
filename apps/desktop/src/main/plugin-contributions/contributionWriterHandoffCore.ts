import { throwIpcError } from '../utils/ipcValidate.js';
import {
  clearHandoffMarker,
  contributionHandoffChallengeSchema,
  contributionHandbackAckSchema,
  contributionHandoffBindingSchema,
  contributionHandoffMarkerSchema,
  contributionHandoffReceiptSchema,
  contributionJournalDigest,
  flushContributionJournal,
  readHandoffMarker,
  writeHandoffMarker,
  type ContributionHandoffBinding,
  type ContributionHandoffReceipt,
  type ContributionHostWitness,
} from './contributionHandoffProofCore.js';
import type { ContributionHostExit } from './contributionHostExitCore.js';

export interface ContributionWriterHandoffPorts {
  markerFile(): string;
  journalFile(): string;
  now(): number;
  randomId(): string;
  host?: ContributionHostExit;
}

export type ContributionHandoffWindowBinding = Omit<ContributionHandoffBinding, 'accountDigest' | 'profile'>;

export interface ContributionHandoffWindow {
  assertCurrent(): void;
  binding(): ContributionHandoffWindowBinding;
  signContributionHandoff(unsigned: Omit<ContributionHandoffReceipt, 'proof'>): string;
}

export type ContributionWriterState = 'open' | 'sealing' | 'sealed';

export interface ContributionWriterGate {
  enter(): () => void;
}

export function createContributionWriterHandoff(ports: ContributionWriterHandoffPorts) {
  let state: ContributionWriterState | undefined;
  let receipt: ContributionHandoffReceipt | null = null;
  let witness: ContributionHostWitness | null = null;
  let sealing: { instance: string; exited: boolean } | null = null;
  const active = new Set<Promise<void>>();

  function restore(): ContributionWriterState {
    if (state) return state;
    const text = readHandoffMarker(ports.markerFile());
    if (text === null) return state = 'open';
    try {
      const marker = contributionHandoffMarkerSchema.parse(JSON.parse(text));
      receipt = marker.receipt;
      witness = marker.host;
    } catch {
      receipt = null;
      witness = null;
    }
    return state = 'sealed';
  }

  function recover(instance?: string): boolean {
    if (restore() !== 'sealed' || !receipt || (instance !== undefined && receipt.instance !== instance)) return false;
    if (!ports.host?.exited(receipt, witness)) return false;
    release();
    return true;
  }

  function enter(): () => void {
    if (restore() === 'sealed') recover();
    if (state !== 'open') throwIpcError('PRECONDITION_FAILED', 'Contribution writes moved to the execution Host');
    const { promise, resolve } = Promise.withResolvers<void>();
    active.add(promise);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      active.delete(promise);
      resolve();
    };
  }

  function persist(next: ContributionHandoffReceipt, host: ContributionHostWitness | null): void {
    try {
      writeHandoffMarker(ports.markerFile(), JSON.stringify({ version: 2, receipt: next, host }));
    } catch (error) {
      try { clearHandoffMarker(ports.markerFile()); }
      catch {
        receipt = next;
        witness = host;
        state = 'sealed';
        throw error;
      }
      throw error;
    }
  }

  async function seal(window: ContributionHandoffWindow, account: { accountDigest: string; profile: string },
    hostChallenge: string): Promise<ContributionHandoffReceipt> {
    if (restore() !== 'open') throwIpcError('PRECONDITION_FAILED', 'Contribution writer handoff already in progress');
    const challenge = contributionHandoffChallengeSchema.parse(hostChallenge);
    window.assertCurrent();
    const bound = contributionHandoffBindingSchema.parse({ ...window.binding(), ...account });
    state = 'sealing';
    const attempt = { instance: bound.instance, exited: false };
    sealing = attempt;
    try {
      while (active.size > 0) await Promise.all([...active]);
      if (attempt.exited) throwIpcError('PRECONDITION_FAILED', 'The execution Host exited before the writer handoff');
      window.assertCurrent();
      const host = ports.host ? ports.host.witness(bound.instance) : null;
      if (ports.host && !host) throwIpcError('PRECONDITION_FAILED', 'The execution Host identity could not be verified');
      const journal = ports.journalFile();
      flushContributionJournal(journal);
      const unsigned = { version: 1 as const, ...bound, challenge, handoffId: ports.randomId(),
        journalDigest: contributionJournalDigest(journal), sealedAt: ports.now() };
      const next = contributionHandoffReceiptSchema.parse({ ...unsigned, proof: window.signContributionHandoff(unsigned) });
      window.assertCurrent();
      persist(next, host);
      receipt = next;
      witness = host;
      state = 'sealed';
      return next;
    } catch (error) {
      if (state === 'sealing') state = 'open';
      throw error;
    } finally {
      if (sealing === attempt) sealing = null;
    }
  }

  function release(): void {
    clearHandoffMarker(ports.markerFile());
    receipt = null;
    witness = null;
    state = 'open';
  }

  function handback(raw: unknown): boolean {
    const parsed = contributionHandbackAckSchema.safeParse(raw);
    if (!parsed.success || restore() !== 'sealed' || !receipt) return false;
    if (parsed.data.handoffId !== receipt.handoffId || parsed.data.instance !== receipt.instance) return false;
    release();
    return true;
  }

  function hostExited(instance?: string): boolean {
    if (restore() === 'sealing') {
      if (!sealing || (instance !== undefined && instance !== sealing.instance)) return false;
      sealing.exited = true;
      return true;
    }
    return recover(instance);
  }

  return {
    enter,
    seal,
    handback,
    hostExited,
    current: () => ({ state: restore(), receipt }),
  };
}

export type ContributionWriterHandoff = ReturnType<typeof createContributionWriterHandoff>;
