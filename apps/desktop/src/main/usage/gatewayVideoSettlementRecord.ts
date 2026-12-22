import type { GatewayVideoBillingProjection, GatewayVideoSettlement } from './gatewayVideoSettlementHeader.js';

export interface GatewayVideoSettlementBinding {
  owner: string;
  taskId: string;
  gatewayOrigin: string;
  pollPath: string;
  model: string;
  providerName?: string;
  sessionId?: string;
  userClientId?: string;
  scheduleId?: string;
  createdAt: number;
}

export interface GatewayVideoSettlementRecord {
  binding: GatewayVideoSettlementBinding;
  settlement: GatewayVideoSettlement;
  observedAt: number;
  attempt: number;
  nextCheckAt: number | null;
}

export type GatewayVideoSettlementWrite =
  | { kind: 'ignore' }
  | { kind: 'conflict'; reason: 'owner' | 'task' | 'ref' | 'currency' | 'complete' }
  | { kind: 'insert' | 'complete'; record: GatewayVideoSettlementRecord };

export function planGatewayVideoSettlementWrite(input: {
  previous: GatewayVideoSettlementRecord | null;
  binding: GatewayVideoSettlementBinding;
  incoming: GatewayVideoBillingProjection;
  observedAt: number;
  nextCheckAt: number | null;
  allowRegistration: boolean;
}): GatewayVideoSettlementWrite {
  const { previous, binding, incoming, observedAt, nextCheckAt, allowRegistration } = input;
  if (previous && previous.binding.owner !== binding.owner) {
    return { kind: 'conflict', reason: 'owner' };
  }
  if (previous && (
    previous.binding.taskId !== binding.taskId ||
    previous.binding.gatewayOrigin !== binding.gatewayOrigin ||
    previous.binding.pollPath !== binding.pollPath
  )) return { kind: 'conflict', reason: 'task' };
  if (incoming.mode !== 'final' || !incoming.settlement) return { kind: 'ignore' };
  const settlement = incoming.settlement;
  if (!previous) {
    if (!allowRegistration) return { kind: 'ignore' };
    return {
      kind: 'insert',
      record: {
        binding,
        settlement,
        observedAt,
        attempt: 0,
        nextCheckAt: settlement.state === 'pending' ? nextCheckAt : null,
      },
    };
  }
  if (previous.settlement.ref !== settlement.ref) return { kind: 'conflict', reason: 'ref' };
  if (previous.settlement.currency !== settlement.currency) return { kind: 'conflict', reason: 'currency' };
  if (previous.settlement.state === 'complete') {
    if (settlement.state === 'complete' && (
      previous.settlement.chargedAmount !== settlement.chargedAmount ||
      previous.settlement.settlementId !== settlement.settlementId ||
      previous.settlement.outcome !== settlement.outcome
    )) return { kind: 'conflict', reason: 'complete' };
    return { kind: 'ignore' };
  }
  if (settlement.state === 'pending') return { kind: 'ignore' };
  return {
    kind: 'complete',
    record: { ...previous, settlement, observedAt, nextCheckAt: null },
  };
}
