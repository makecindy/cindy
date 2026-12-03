import { createOrcaBudgetedRequest } from '../maker-ipc/orcaBudgetedRequest.js';
import type { OrcaBoundedModelRequest, OrcaBudgetStore } from '../maker-ipc/orcaBudgetedRequest.js';
import type { OpenCodeGoSpendReceipt } from './opencodeGoSpendReceipt.js';

type RequestIdentity = Omit<OrcaBoundedModelRequest, 'ceilingMicrousd' | 'allowanceReservation'>;

type PreparedRequest = {
  ceilingMicrousd: number;
  allowanceReservation?: OrcaBoundedModelRequest['allowanceReservation'];
  // A trusted transport returns the receipt from this invocation's own response.
  // It must not retry, redirect to a different source, or exceed the prepared cap.
  send: () => Promise<OpenCodeGoSpendReceipt | null>;
};

/** Preparation cannot send traffic. A missing bound is never replaced with an
 * observed average or an allowance snapshot. */
export function createOpenCodeGoBudgetedSender(
  store: OrcaBudgetStore,
  prepare: (identity: RequestIdentity) => PreparedRequest | null,
) {
  return async (identity: RequestIdentity) => {
    const prepared = prepare(identity);
    if (!prepared) return { status: 'blocked', reason: 'unsupported_route' } as const;
    const execute = createOrcaBudgetedRequest(store, new Map([[identity.route, {
      requestWithinCap: async () => {
        const receipt = await prepared.send();
        if (!receipt) throw new Error('Missing final OpenCode Go usage');
        return {
          actualMicrousd: receipt.balanceMicrousd,
          allowanceMicrousd: receipt.allowanceMicrousd,
          providerReceiptId: receipt.providerReceiptId,
        };
      },
    }]]));
    return execute({
      ...identity,
      ceilingMicrousd: prepared.ceilingMicrousd,
      allowanceReservation: prepared.allowanceReservation,
    });
  };
}
