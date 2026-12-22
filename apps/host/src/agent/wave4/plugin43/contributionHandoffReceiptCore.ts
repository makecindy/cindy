import { randomBytes } from 'node:crypto';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import {
  CONTRIBUTION_HANDOFF_REQUIRED,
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

interface Issued {
  document: ContributionHandoffDocument;
  dataOwnerId: string;
  ownerGeneration: number;
  holdGeneration: number;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', CONTRIBUTION_HANDOFF_REQUIRED);
}

export function createContributionHandoffReceipts(ports: ContributionHandoffReceiptPorts) {
  let held: Held | null = null;
  const returned = new Set<string>();
  const issued = new Map<string, Issued>();
  const watched = new WeakSet<AbortSignal>();

  function sameDocument(left: ContributionHandoffDocument, right: ContributionHandoffDocument): boolean {
    return left.signal === right.signal && left.documentId === right.documentId && left.streamId === right.streamId &&
      left.connectionGeneration === right.connectionGeneration && left.windowRole === right.windowRole;
  }

  function forget(signal: AbortSignal): void {
    for (const [challenge, grant] of issued) if (grant.document.signal === signal) issued.delete(challenge);
  }

  function issue(document: ContributionHandoffDocument): { version: 1; instance: string; challenge: string } | null {
    const owner = ports.current();
    if (!owner || document.signal.aborted) return null;
    forget(document.signal);
    const challenge = randomBytes(32).toString('base64url');
    issued.set(challenge, { document, dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration,
      holdGeneration: owner.holdGeneration });
    if (!watched.has(document.signal)) {
      watched.add(document.signal);
      const { signal } = document;
      signal.addEventListener('abort', () => forget(signal), { once: true });
    }
    return { version: 1, instance: ports.instance, challenge };
  }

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
    const grant = issued.get(receipt.challenge);
    issued.delete(receipt.challenge);
    if (!grant || !sameDocument(grant.document, document)) return false;
    if (returned.has(receipt.handoffId) || (held && held.receipt.handoffId !== receipt.handoffId)) return false;
    const owner = ports.current();
    if (!owner || owner.holdGeneration !== grant.holdGeneration || owner.ownerGeneration !== grant.ownerGeneration ||
        owner.dataOwnerId !== grant.dataOwnerId || !bound(receipt, document, owner)) return false;
    const { proof, ...unsigned } = receipt;
    if (!ports.verify(contributionHandoffMessage(unsigned), proof)) return false;
    if (ports.journalDigest() !== receipt.journalDigest) return false;
    const entry: Held = { receipt, document, holdGeneration: grant.holdGeneration };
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
    issue,
    accept,
    assertDesktopDrained,
    handback,
    held: () => held?.receipt.handoffId ?? null,
  };
}
