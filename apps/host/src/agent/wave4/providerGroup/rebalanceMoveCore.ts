import type { AgentKind } from '@cindy/maker-core';
import { isDeepStrictEqual } from 'node:util';
import type { ProviderGroupPickInput, ProviderGroupRouter } from '../../../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { ProviderGroupBinding } from '../../../../../desktop/src/main/provider-group/bindings.js';
import type { ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupRebalancePlan } from './rebalanceCore.js';

type Check = () => void;
type Binding = { providerId: string; memberKey: string; groupDeviceId?: string | null };

export interface ProviderGroupRelocation {
  readonly agentKind: AgentKind;
  readonly model: string;
  readonly providerId: string;
  readonly agentDeviceId: string | null;
}

export interface ProviderGroupMemberMovePorts {
  check(): void;
  readBinding(): ProviderGroupBinding | null;
  writeBinding(binding: Binding | null, check: Check, expected: ProviderGroupBinding | null, at?: number): Promise<void>;
  readRow(): Promise<ProviderGroupSessionRow | null>;
  relocate(route: ProviderGroupRelocation, check: Check): Promise<void>;
}

export interface ProviderGroupRebalanceMovePorts extends ProviderGroupMemberMovePorts {
  readonly sessionId: string;
  readonly router: Pick<ProviderGroupRouter, 'pick' | 'releaseReservation'>;
  readonly pick: Pick<ProviderGroupPickInput, 'reservePercent' | 'localTask' | 'ownComputer'>;
  failed(providerId: string, memberKey: string): void;
}

export interface ProviderGroupMemberMoveInput {
  readonly providerId: string;
  readonly from: string;
  readonly to: Pick<ProviderGroupMember, 'key' | 'providerId' | 'agentDeviceId'>;
  readonly row: Pick<ProviderGroupSessionRow, 'agentKind'> & { readonly model: string };
  locate(row: ProviderGroupSessionRow): Promise<string | null>;
  restorable(memberKey: string): boolean;
}

export type ProviderGroupRebalanceMove = { moved: false } | { moved: true; route: ProviderGroupRelocation; binding: ProviderGroupBinding };
export type ProviderGroupMemberMove = { moved: true; route: ProviderGroupRelocation; binding: ProviderGroupBinding }
  | { moved: false; error: unknown; current: boolean };

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
}

function current(check: Check): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

export async function moveToMember(ports: ProviderGroupMemberMovePorts, input: ProviderGroupMemberMoveInput): Promise<ProviderGroupMemberMove> {
  const { providerId, from, to } = input;
  const route: ProviderGroupRelocation = {
    agentKind: input.row.agentKind, model: input.row.model, providerId: to.providerId, agentDeviceId: to.agentDeviceId ?? null,
  };
  const before = ports.readBinding();
  if (before?.providerId !== providerId || before.memberKey !== from || before.groupDeviceId) refused();
  let moved: ProviderGroupBinding | null = null;
  try {
    const at = Date.now();
    try {
      await ports.writeBinding({ providerId, memberKey: to.key }, ports.check, before, at);
    } finally {
      const landed = ports.readBinding();
      if (landed?.providerId === providerId && landed.memberKey === to.key && !landed.groupDeviceId && landed.at === at) moved = landed;
    }
    ports.check();
    const written = moved ?? refused();
    await ports.relocate(route, () => {
      ports.check();
      if (!isDeepStrictEqual(ports.readBinding(), written)) refused();
    });
    ports.check();
    return { moved: true, route, binding: written };
  } catch (error) {
    if (!moved) throw error;
    const stillCurrent = current(ports.check);
    const located = await ports.readRow();
    const key = located ? await input.locate(located) : null;
    await ports.writeBinding(key !== null && input.restorable(key) ? { providerId, memberKey: key } : null, () => {}, moved);
    return { moved: false, error, current: stillCurrent };
  }
}

export async function moveForRebalance(ports: ProviderGroupRebalanceMovePorts, plan: ProviderGroupRebalancePlan): Promise<ProviderGroupRebalanceMove> {
  const { sessionId, router } = ports;
  const { providerId, config, current: from, target, row } = plan;
  ports.check();
  const pick = await router.pick({
    providerId, agentKind: row.agentKind, model: row.model, ...ports.pick,
    exclude: new Set(config.members.map(member => member.key).filter(key => key !== target)),
    quotaRebalance: from.key, fresh: true, reserveFor: sessionId,
  } as ProviderGroupPickInput);
  ports.check();
  if (pick.kind !== 'member' || pick.member.key !== target || pick.member.kind === 'share') {
    router.releaseReservation?.(sessionId);
    ports.failed(providerId, target);
    return { moved: false };
  }
  const move = await moveToMember(ports, {
    providerId, from: from.key, to: pick.member, row, locate: plan.locate,
    restorable: key => config.members.some(member => member.key === key),
  });
  if (move.moved) return move;
  router.releaseReservation?.(sessionId);
  if (move.current) ports.failed(providerId, target);
  return { moved: false };
}
