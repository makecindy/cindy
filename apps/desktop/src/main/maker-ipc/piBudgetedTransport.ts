import { createOrcaBudgetedRequest } from './orcaBudgetedRequest.js';
import type { OrcaBudgetStore } from './orcaBudgetedRequest.js';

interface PiRequestIdentity {
  scopeId: string;
  requestId: string;
  workerId: string;
  route: string;
}

interface PiTokenCounts {
  inputTokens: number;
  outputTokens: number;
}

export interface PiBoundedTransport {
  // This host-owned transport must cap input and output at provider ingress,
  // include hidden output tokens, and expose each retry as a separate call.
  send(input: PiRequestIdentity & {
    limits: PiTokenCounts;
    ceilingMicrousd: number;
  }): Promise<{ usage: PiTokenCounts; providerReceiptId: string }>;
}

function isAmount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

function cost(counts: PiTokenCounts, perMillion: PiTokenCounts): number {
  if (![counts.inputTokens, counts.outputTokens, perMillion.inputTokens, perMillion.outputTokens].every(isAmount)) {
    throw new Error('Missing or invalid Pi token counts or price');
  }
  const micros = (
    BigInt(counts.inputTokens) * BigInt(perMillion.inputTokens) +
    BigInt(counts.outputTokens) * BigInt(perMillion.outputTokens) + 999999n
  ) / 1000000n;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Pi cost exceeds integer range');
  return Number(micros);
}

/** Final sender interface, not a Pi request-preparation hook. The registry must
 * only include transports whose billing and hard token bounds the host trusts. */
export function createPiBudgetedTransport(
  store: OrcaBudgetStore,
  routes: ReadonlyMap<string, { tariffMicrousdPerMillion: PiTokenCounts; transport: PiBoundedTransport }>,
) {
  return async (identity: PiRequestIdentity, limits: PiTokenCounts) => {
    const route = routes.get(identity.route);
    if (!route) return { status: 'blocked', reason: 'unsupported_route' } as const;
    const tariff = { ...route.tariffMicrousdPerMillion };
    const requestLimits = { ...limits };
    const ceilingMicrousd = cost(requestLimits, tariff);
    const execute = createOrcaBudgetedRequest(store, new Map([[identity.route, {
      requestWithinCap: async (request) => {
        const result = await route.transport.send({
          scopeId: request.scopeId,
          requestId: request.requestId,
          workerId: request.workerId,
          route: request.route,
          limits: requestLimits,
          ceilingMicrousd: request.ceilingMicrousd,
        });
        return {
          actualMicrousd: cost(result.usage, tariff),
          providerReceiptId: result.providerReceiptId,
        };
      },
    }]]));
    return execute({ ...identity, ceilingMicrousd });
  };
}
