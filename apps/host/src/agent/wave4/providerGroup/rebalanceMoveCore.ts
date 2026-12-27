import type { AgentKind } from '@cindy/maker-core';
import { isDeepStrictEqual } from 'node:util';
import type { ProviderGroupPickInput, ProviderGroupRouter } from '../../../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { ProviderGroupBinding } from '../../../../../desktop/src/main/provider-group/bindings.js';
import type { ProviderGroupRebalancePlan } from './rebalanceCore.js';

type Check = () => void;
type Binding = { providerId: string; memberKey: string; groupDeviceId?: string | null };

export interface ProviderGroupRelocation {
  readonly agentKind: AgentKind;
  readonly model: string;
  readonly providerId: string;
  readonly agentDeviceId: string | null;
}

export interface ProviderGroupRebalanceMovePorts {
  readonly sessionId: string;
  readonly router: Pick<ProviderGroupRouter, 'pick' | 'releaseReservation'>;
  readonly pick: Pick<ProviderGroupPickInput, 'reservePercent' | 'localTask' | 'ownComputer'>;
  check(): void;
  readBinding(): ProviderGroupBinding | null;
  writeBinding(binding: Binding | null, check: Check, expected: ProviderGroupBinding | null): Promise<void>;
  readRow(): Promise<ProviderGroupSessionRow | null>;
  relocate(route: ProviderGroupRelocation, check: Check): Promise<void>;
  failed(providerId: string, memberKey: string): void;
}

export type ProviderGroupRebalanceMove = { moved: false } | { moved: true; route: ProviderGroupRelocation; binding: ProviderGroupBinding };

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
  const route: ProviderGroupRelocation = {
    agentKind: row.agentKind, model: row.model, providerId: pick.member.providerId, agentDeviceId: pick.member.agentDeviceId ?? null,
  };
  const before = ports.readBinding();
  if (before?.providerId !== providerId || before.memberKey !== from.key || before.groupDeviceId) refused();
  await ports.writeBinding({ providerId, memberKey: target }, ports.check, before);
  ports.check();
  const moved = ports.readBinding();
  if (moved?.providerId !== providerId || moved.memberKey !== target || moved.groupDeviceId) refused();
  try {
    await ports.relocate(route, () => {
      ports.check();
      if (!isDeepStrictEqual(ports.readBinding(), moved)) refused();
    });
    ports.check();
    return { moved: true, route, binding: moved };
  } catch {
    router.releaseReservation?.(sessionId);
    const stillCurrent = current(ports.check);
    const located = await ports.readRow();
    const key = located ? await plan.locate(located) : null;
    await ports.writeBinding(key ? { providerId, memberKey: key } : null, () => {}, moved);
    if (stillCurrent) ports.failed(providerId, target);
    return { moved: false };
  }
}
