import type { AgentEvent, Session } from '@cindy/maker-core';

import { PROVIDER_GROUP_LOCAL_MEMBER_KEY } from '../../shared/providerGroup.js';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../shared/providerShare.js';
import type { ProviderGroupBinding } from '../provider-group/bindings.desktop.js';
import { createGuestUsageMeter, type GuestUsageSample } from '../remote-agent/host/guestUsage.js';

export interface SessionProviderPartyUsageDeps {
  providerOf(sessionId: string): string | null;
  bindingOf(sessionId: string): ProviderGroupBinding | null;
  selfDeviceId?(): string | null;
  record(usage: { kind: string; providerId: string; memberKey: string; samples: GuestUsageSample[] }): void;
  recordForGroup?(usage: {
    groupDeviceId: string;
    kind: string;
    providerId: string;
    memberKey: string;
    samples: GuestUsageSample[];
  }): void;
}

export interface SessionUsageLocation {
  agentDeviceId: string | null;
  providerId: string | null;
  selfDeviceId?: string | null;
}

export function bindingMatchesLocation(binding: ProviderGroupBinding, location: SessionUsageLocation): boolean {
  const remote = binding.groupDeviceId ?? null;
  const here = location.agentDeviceId ?? (remote ? (location.selfDeviceId ?? null) : null);
  const providerMatches = (providerId: string) => location.providerId === null || location.providerId === providerId;
  const key = binding.memberKey;
  if (key === PROVIDER_GROUP_LOCAL_MEMBER_KEY) return here === remote && providerMatches(binding.providerId);
  for (const prefix of ['device:', 'share:'] as const) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const split = rest.indexOf(':');
    if (split <= 0) return false;
    const id = rest.slice(0, split);
    const at = prefix === 'device:' ? id : `${PROVIDER_SHARE_AGENT_DEVICE_PREFIX}${id}`;
    return here === at && providerMatches(rest.slice(split + 1));
  }
  return false;
}

export function groupUsageReportOf(input: {
  binding: ProviderGroupBinding | null;
  remoteHostId: string | null;
} & SessionUsageLocation): { groupDeviceId: string; providerId: string; memberKey: string } | null {
  const binding = input.binding;
  if (input.remoteHostId || !binding?.groupDeviceId) return null;
  if (binding.memberKey === PROVIDER_GROUP_LOCAL_MEMBER_KEY) return null;
  if (!bindingMatchesLocation(binding, input)) return null;
  return { groupDeviceId: binding.groupDeviceId, providerId: binding.providerId, memberKey: binding.memberKey };
}

export function localUsageProviderOf(input: {
  binding: ProviderGroupBinding | null;
  remoteHostId: string | null;
} & SessionUsageLocation): { providerId: string; memberKey: string } | null {
  if (input.remoteHostId) return null;
  if (input.binding && !input.binding.groupDeviceId && bindingMatchesLocation(input.binding, input)) {
    return { providerId: input.binding.providerId, memberKey: input.binding.memberKey };
  }
  if (input.agentDeviceId || !input.providerId) return null;
  return { providerId: input.providerId, memberKey: PROVIDER_GROUP_LOCAL_MEMBER_KEY };
}

const meters = new WeakMap<Session, ReturnType<typeof createGuestUsageMeter>>();

function observeUsage(session: Session, event: AgentEvent): GuestUsageSample[] {
  if (event.type !== 'done' && event.type !== 'status') return [];
  let meter = meters.get(session);
  if (!meter) {
    meter = createGuestUsageMeter(session.agentKind);
    meters.set(session, meter);
  }
  return meter.observe(event, session.model);
}

export function observeUnbilledProviderPartyUsage(session: Session, event: AgentEvent): void {
  observeUsage(session, event);
}

export function recordSessionProviderPartyUsage(
  deps: SessionProviderPartyUsageDeps,
  session: Session,
  event: AgentEvent,
): void {
  const samples = observeUsage(session, event);
  if (samples.length === 0) return;
  const binding = deps.bindingOf(session.id);
  const location: SessionUsageLocation = {
    agentDeviceId: session.agentDeviceId,
    providerId: deps.providerOf(session.id),
    selfDeviceId: deps.selfDeviceId?.() ?? null,
  };
  const target = localUsageProviderOf({ binding, remoteHostId: session.remoteHostId, ...location });
  if (target) deps.record({ kind: session.agentKind, ...target, samples });
  const report = groupUsageReportOf({ binding, remoteHostId: session.remoteHostId, ...location });
  if (report) deps.recordForGroup?.({ kind: session.agentKind, ...report, samples });
}
