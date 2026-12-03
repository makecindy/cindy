/** A host-owned budget scope. Store implementations must serialize updates and
 * durably commit before returning. Callers cannot mint scopes or attest costs. */
export interface OrcaBudgetScope {
  limitMicrousd: number;
  allowance?: { windowId: string; limitMicrousd: number };
  receipts: OrcaSpendReceipt[];
}

export interface OrcaBudgetStore {
  update<T>(scopeId: string, apply: (scope: OrcaBudgetScope) => T): Promise<T>;
}

export interface OrcaSpendReceipt {
  requestId: string;
  workerId: string;
  route: string;
  ceilingMicrousd: number;
  allowanceReservation?: { windowId: string; ceilingMicrousd: number };
  state: 'in_flight' | 'unknown' | 'settled' | 'cap_breached';
  startedAt: number;
  finishedAt?: number;
  actualMicrousd?: number;
  providerReceiptId?: string;
  allowanceMicrousd?: number | null;
}

export interface OrcaBoundedModelRequest {
  scopeId: string;
  requestId: string;
  workerId: string;
  route: string;
  ceilingMicrousd: number;
  allowanceReservation?: { windowId: string; ceilingMicrousd: number };
}

/** Trust only adapters registered in the main process that can enforce the
 * cap before sending, including any provider-side model work. */
export interface OrcaBoundedModelAdapter {
  requestWithinCap(
    request: OrcaBoundedModelRequest,
  ): Promise<OrcaObservedUsage>;
}

export type OrcaBudgetedRequestResult =
  | { status: 'blocked'; reason: 'unsupported_route' | 'over_budget' | 'over_allowance' | 'allowance_unverified' | 'unreconciled_scope' }
  | { status: 'existing' | 'settled' | 'unknown' | 'cap_breached'; receipt: OrcaSpendReceipt };

function validateAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid micro-USD amount');
}

export interface OrcaObservedUsage {
  actualMicrousd: number;
  providerReceiptId: string;
  allowanceMicrousd?: number | null;
}

/** Recovery supplies only request IDs whose original executor it has verified
 * is gone. No reservation is released until trusted usage is reconciled. */
export function markInterruptedOrcaSpend(
  store: OrcaBudgetStore,
  scopeId: string,
  interruptedRequestIds: ReadonlySet<string>,
): Promise<OrcaSpendReceipt[]> {
  return store.update(scopeId, (scope) => {
    const interrupted = scope.receipts.filter((receipt) =>
      receipt.state === 'in_flight' && interruptedRequestIds.has(receipt.requestId),
    );
    for (const receipt of interrupted) receipt.state = 'unknown';
    return interrupted.map((receipt) => ({ ...receipt }));
  });
}

function recordUsage(scope: OrcaBudgetScope, receipt: OrcaSpendReceipt, usage: OrcaObservedUsage) {
  validateAmount(usage.actualMicrousd);
  if (usage.allowanceMicrousd != null) validateAmount(usage.allowanceMicrousd);
  if (receipt.allowanceReservation && usage.allowanceMicrousd == null) throw new Error('Missing allowance receipt');
  if (!usage.providerReceiptId.trim()) throw new Error('Missing provider receipt');
  if (scope.receipts.some((entry) => entry !== receipt && entry.route === receipt.route &&
    entry.providerReceiptId === usage.providerReceiptId)) {
    throw new Error('Provider receipt already belongs to a different request');
  }
  receipt.actualMicrousd = usage.actualMicrousd;
  receipt.providerReceiptId = usage.providerReceiptId;
  if (usage.allowanceMicrousd !== undefined) receipt.allowanceMicrousd = usage.allowanceMicrousd;
  const allowanceOverrun = receipt.allowanceReservation && usage.allowanceMicrousd != null &&
    usage.allowanceMicrousd > receipt.allowanceReservation.ceilingMicrousd;
  const state = usage.actualMicrousd > receipt.ceilingMicrousd || allowanceOverrun ? 'cap_breached' : 'settled';
  receipt.state = state;
  return state;
}

/** Main-process reconciliation only. The caller must verify provider evidence
 * for this exact request before passing it here. This never calls a provider. */
export function reconcileOrcaSpend(
  store: OrcaBudgetStore,
  identity: Pick<OrcaBoundedModelRequest, 'scopeId' | 'requestId' | 'workerId' | 'route'>,
  usage: OrcaObservedUsage,
  clock: () => number = Date.now,
): Promise<OrcaSpendReceipt> {
  return store.update(identity.scopeId, (scope) => {
    const receipt = scope.receipts.find(({ requestId }) => requestId === identity.requestId);
    if (!receipt || receipt.workerId !== identity.workerId || receipt.route !== identity.route) {
      throw new Error('Receipt does not match the budgeted request');
    }
    if (receipt.state === 'settled' || receipt.state === 'cap_breached') {
      if (receipt.actualMicrousd !== usage.actualMicrousd || receipt.providerReceiptId !== usage.providerReceiptId ||
          receipt.allowanceMicrousd !== usage.allowanceMicrousd) {
        throw new Error('Conflicting settled receipt');
      }
      return { ...receipt };
    }
    if (receipt.state !== 'unknown') throw new Error('Request has not entered reconciliation');
    recordUsage(scope, receipt, usage);
    receipt.finishedAt = clock();
    return { ...receipt };
  });
}

export function createOrcaBudgetedRequest(
  store: OrcaBudgetStore,
  adapters: ReadonlyMap<string, OrcaBoundedModelAdapter>,
  clock: () => number = Date.now,
) {
  return async function execute(request: OrcaBoundedModelRequest): Promise<OrcaBudgetedRequestResult> {
    validateAmount(request.ceilingMicrousd);
    if (request.allowanceReservation) validateAmount(request.allowanceReservation.ceilingMicrousd);
    if (![request.scopeId, request.requestId, request.workerId, request.route].every((id) => id.trim())) {
      throw new Error('Missing budget request identity');
    }
    const adapter = adapters.get(request.route);
    const reservation = await store.update<OrcaBudgetedRequestResult | undefined>(request.scopeId, (scope) => {
      const existing = scope.receipts.find((receipt) => receipt.requestId === request.requestId);
      if (existing) {
        if (existing.route !== request.route || existing.workerId !== request.workerId ||
            existing.ceilingMicrousd !== request.ceilingMicrousd ||
            existing.allowanceReservation?.windowId !== request.allowanceReservation?.windowId ||
            existing.allowanceReservation?.ceilingMicrousd !== request.allowanceReservation?.ceilingMicrousd) {
          throw new Error('Request ID already belongs to a different dispatch');
        }
        return { status: 'existing', receipt: { ...existing } };
      }
      if (!adapter) return { status: 'blocked', reason: 'unsupported_route' };
      if (scope.receipts.some((receipt) => receipt.state === 'unknown' || receipt.state === 'cap_breached')) {
        return { status: 'blocked', reason: 'unreconciled_scope' };
      }

      let remaining = scope.limitMicrousd;
      for (const receipt of scope.receipts) {
        remaining -= receipt.actualMicrousd ?? receipt.ceilingMicrousd;
      }
      if (request.ceilingMicrousd > remaining) return { status: 'blocked', reason: 'over_budget' };
      const allowance = scope.allowance;
      if (allowance || request.allowanceReservation) {
        if (!allowance || !request.allowanceReservation ||
            allowance.windowId !== request.allowanceReservation.windowId) {
          return { status: 'blocked', reason: 'allowance_unverified' };
        }
        let remainingAllowance = allowance.limitMicrousd;
        for (const receipt of scope.receipts) {
          if (receipt.allowanceReservation?.windowId === allowance.windowId) {
            remainingAllowance -= receipt.allowanceMicrousd ?? receipt.allowanceReservation.ceilingMicrousd;
          }
        }
        if (request.allowanceReservation.ceilingMicrousd > remainingAllowance) {
          return { status: 'blocked', reason: 'over_allowance' };
        }
      }
      scope.receipts.push({
        requestId: request.requestId,
        workerId: request.workerId,
        route: request.route,
        ceilingMicrousd: request.ceilingMicrousd,
        ...(request.allowanceReservation ? { allowanceReservation: { ...request.allowanceReservation } } : {}),
        state: 'in_flight',
        startedAt: clock(),
      });
    });
    if (reservation) return reservation;
    // Only the transaction that inserted the receipt can reach the adapter.
    // An uncertain request retains its reservation, including across restarts.
    let usage: Awaited<ReturnType<OrcaBoundedModelAdapter['requestWithinCap']>> | undefined;
    try {
      usage = await adapter!.requestWithinCap(request);
      validateAmount(usage.actualMicrousd);
      if (!usage.providerReceiptId.trim()) throw new Error('Missing provider receipt');
    } catch {
      usage = undefined;
    }

    return store.update(request.scopeId, (scope) => {
      const receipt = scope.receipts.find(({ requestId }) => requestId === request.requestId);
      if (!receipt || receipt.state !== 'in_flight') {
        throw new Error('Budget reservation is unavailable');
      }
      receipt.finishedAt = clock();
      let state: 'settled' | 'cap_breached';
      try {
        if (!usage) throw new Error('Missing provider receipt');
        state = recordUsage(scope, receipt, usage);
      } catch {
        receipt.state = 'unknown';
        return { status: 'unknown', receipt: { ...receipt } };
      }
      return { status: state, receipt: { ...receipt } };
    });
  };
}
