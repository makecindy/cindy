import { verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import {
  contributionAccountDigest,
  contributionJournalDigest,
  contributionProfileDigest,
} from '../../../../../desktop/src/main/plugin-contributions/contributionHandoffProofCore.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { requireHostWindowDocument } from '../../../ipc/document-lifetime.js';
import type { ContributionExecutionSource } from './contributionExecutionCore.js';
import { createContributionHandoffReceipts, type ContributionHandoffDocument } from './contributionHandoffReceiptCore.js';

export const CONTRIBUTION_HANDOFF_CHANNELS = [
  'plugin-contributions:handoff-issue',
  'plugin-contributions:handoff-accept',
  'plugin-contributions:handoff-return',
] as const;

const HANDOFF_CHANNEL_SET = new Set<string>(CONTRIBUTION_HANDOFF_CHANNELS);

export function isContributionHandoffChannel(name: string): boolean {
  return HANDOFF_CHANNEL_SET.has(name);
}

export interface ContributionHandoffRuntime {
  accountKey(): string;
  ownerDataDir(): string;
  journalFile(): string;
  drain(): Promise<void>;
}

export interface ContributionHandoffSourcePorts {
  instance: string;
  windowKey(): KeyObject | undefined;
  owner(): { dataOwnerId: string | null; ownerGeneration: number } | null;
  holdGeneration(): number;
  runtime(): ContributionHandoffRuntime | null;
  onTransfers?: ContributionExecutionSource['onTransfers'];
}

const handoffId = z.string().min(1).max(128);

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Contribution handoff unavailable');
}

export function createContributionHandoffSource(ports: ContributionHandoffSourcePorts) {
  function current() {
    const owner = ports.owner();
    const runtime = ports.runtime();
    if (!owner?.dataOwnerId || !runtime) return null;
    try {
      return {
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.ownerGeneration,
        accountDigest: contributionAccountDigest(runtime.accountKey()),
        profile: contributionProfileDigest(runtime.ownerDataDir()),
        holdGeneration: ports.holdGeneration(),
      };
    } catch {
      return null;
    }
  }

  const receipts = createContributionHandoffReceipts({
    instance: ports.instance,
    current,
    verify(message, proof) {
      const key = ports.windowKey();
      if (!key) return false;
      const signature = Buffer.from(proof, 'base64url');
      return signature.toString('base64url') === proof && verify(null, Buffer.from(message), key, signature);
    },
    journalDigest() {
      const runtime = ports.runtime() ?? unavailable();
      return contributionJournalDigest(runtime.journalFile());
    },
  });

  function document(req: HostIpcHandlerContext): ContributionHandoffDocument {
    if (getDeviceLinkInvokeContext() || req.caller !== 'local' || req.nativeHostInstance !== ports.instance ||
        !req.callerDocument) unavailable();
    const window = requireHostWindowDocument(req);
    if (window.documentId !== req.callerDocument) unavailable();
    return { signal: window.signal, documentId: window.documentId, streamId: window.streamId,
      connectionGeneration: window.connectionGeneration, windowRole: window.windowRole };
  }

  const source: ContributionExecutionSource = {
    assertDesktopDrained: () => receipts.assertDesktopDrained(),
    ...(ports.onTransfers ? { onTransfers: ports.onTransfers } : {}),
  };

  return {
    source,
    held: receipts.held,
    bind(name: string, req: HostIpcHandlerContext): ((payload?: unknown) => Promise<unknown>) | null {
      switch (name) {
        case 'plugin-contributions:handoff-issue':
          return async () => receipts.issue(document(req)) ?? unavailable();
        case 'plugin-contributions:handoff-accept':
          return async receipt => ({ accepted: receipts.accept(receipt, document(req)) });
        case 'plugin-contributions:handoff-return':
          return async raw => {
            document(req);
            const id = handoffId.parse(raw);
            return receipts.handback(id, async () => { await ports.runtime()?.drain(); });
          };
        default:
          return null;
      }
    },
  };
}
