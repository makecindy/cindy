import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import {
  contributionHandoffMessage,
  contributionHandoffReceiptSchema,
  type ContributionHandbackAck,
  type ContributionHandoffReceipt,
} from '../../../../../desktop/src/main/plugin-contributions/contributionHandoffProofCore.js';
import type { ContributionWriterGate } from '../../../../../desktop/src/main/plugin-contributions/contributionWriterHandoffCore.js';

export const HOST_EXECUTOR_CONTRIBUTION_WRITERS: ContributionWriterGate = Object.freeze({ enter: () => () => {} });

export interface ContributionHandoffOwner {
  dataOwnerId: string;
  ownerGeneration: number;
  accountDigest: string;
  profile: string;
  holdGeneration: number;
}

export interface ContributionHandoffDocument {
  signal: AbortSignal;
  documentId: string;
  streamId: string;
  connectionGeneration: number;
  windowRole: 'main' | 'secondary';
}

export interface ContributionHandoffReceiptPorts {
  instance: string;
  verify(message: string, proof: string): boolean;
  current(): ContributionHandoffOwner | null;
  journalDigest(): string;
}

interface Held {
  receipt: ContributionHandoffReceipt;
  document: ContributionHandoffDocument;
  holdGeneration: number;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Desktop contribution writers have not been handed off');
}

export function createContributionHandoffReceipts(ports: ContributionHandoffReceiptPorts) {
  let held: Held | null = null;
  const returned = new Set<string>();

  function bound(receipt: ContributionHandoffReceipt, document: ContributionHandoffDocument, owner: ContributionHandoffOwner): boolean {
    return receipt.instance === ports.instance && receipt.streamId === document.streamId &&
      receipt.connectionGeneration === document.connectionGeneration && receipt.documentId === document.documentId &&
      receipt.windowRole === document.windowRole && receipt.dataOwnerId === owner.dataOwnerId &&
      receipt.ownerGeneration === owner.ownerGeneration && receipt.accountDigest === owner.accountDigest &&
      receipt.profile === owner.profile;
  }

  function accept(raw: unknown, document: ContributionHandoffDocument): boolean {
    const parsed = contributionHandoffReceiptSchema.safeParse(raw);
    if (!parsed.success || document.signal.aborted) return false;
    const receipt = parsed.data;
    if (returned.has(receipt.handoffId) || (held && held.receipt.handoffId !== receipt.handoffId)) return false;
    const owner = ports.current();
    if (!owner || !bound(receipt, document, owner)) return false;
    const { proof, ...unsigned } = receipt;
    if (!ports.verify(contributionHandoffMessage(unsigned), proof)) return false;
    if (ports.journalDigest() !== receipt.journalDigest) return false;
    const entry: Held = { receipt, document, holdGeneration: owner.holdGeneration };
    held = entry;
    document.signal.addEventListener('abort', () => {
      if (held === entry) held = null;
    }, { once: true });
    return true;
  }

  function assertDesktopDrained(): void {
    const entry = held;
    if (!entry || entry.document.signal.aborted) unavailable();
    const owner = ports.current();
    if (!owner || owner.holdGeneration !== entry.holdGeneration || !bound(entry.receipt, entry.document, owner)) unavailable();
  }

  async function handback(handoffId: string, drain: () => Promise<void>): Promise<ContributionHandbackAck | null> {
    if (held && held.receipt.handoffId !== handoffId) return null;
    returned.add(handoffId);
    held = null;
    await drain();
    return { version: 1, handoffId, instance: ports.instance, drained: true };
  }

  return {
    accept,
    assertDesktopDrained,
    handback,
    held: () => held?.receipt.handoffId ?? null,
  };
}
