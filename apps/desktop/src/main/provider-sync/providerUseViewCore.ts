import {
  checkProviderUseChange,
  effectiveProviderUse,
  liveProviderEntryKeys,
  type ProviderListEntry,
  type ProviderUseChoice,
  type ProviderUseFacts,
} from '@cindy/model-providers/provider-use';
import type {
  ProviderUseSetCellInput,
  ProviderUseSetCellResult,
  ProviderUseView,
  ProviderUseViewCell,
  ProviderUseViewEntry,
} from '../../shared/providerUseView.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { ProviderKeySync } from '../provider-keys/keySyncAccount.js';
import { providerIdDigest } from './localProviderFacts.js';
import type { ProviderSync, ProviderSyncSnapshot } from './providerSyncCore.js';
import type { ProviderSyncSwitch } from './providerSyncSwitchCore.js';
import type { ProviderUse } from './providerUseCore.js';
import type { ProviderUseRecorder } from './providerUseRecorderCore.js';

export interface ProviderUseViewPorts {
  sync: Pick<ProviderSync, 'snapshot' | 'submit'>;
  recorder: Pick<ProviderUseRecorder, 'local' | 'schedule'>;
  switch: Pick<ProviderSyncSwitch, 'state'>;
  use: Pick<ProviderUse, 'running'>;
  keys?: Pick<ProviderKeySync, 'view' | 'canReceive'>;
  deviceId(): string | null;
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function factsOf(snapshot: ProviderSyncSnapshot): ProviderUseFacts {
  return { index: snapshot.index, table: snapshot.table, statuses: snapshot.statuses };
}

export function providerCanBeDirect(facts: ProviderUseFacts, entry: ProviderListEntry, entryKey: string, deviceId: string): boolean {
  if (entry.kind === 'builtin') return true;
  if (entry.kind === 'local-model') return entry.homeDeviceId === deviceId;
  const code = own(own(facts.statuses, deviceId)?.entries, entryKey);
  return code !== undefined && code !== 'not-installed';
}

export function buildProviderUseView(ports: ProviderUseViewPorts): ProviderUseView {
  const state = ports.switch.state();
  const selfDeviceId = ports.deviceId();
  const base: ProviderUseView = {
    enabled: state.on,
    known: state.known,
    signedIn: state.signedIn,
    forced: state.forced,
    ready: false,
    selfDeviceId,
    devices: [],
    entries: [],
  };
  if (!ports.use.running()) return base;
  const snapshot = ports.sync.snapshot();
  if (snapshot.phase !== 'ready' || snapshot.unsupported) return base;
  const facts = factsOf(snapshot);
  const deviceIds = Object.keys(snapshot.table.devices);
  const devices = deviceIds.map((deviceId) => {
    const device = snapshot.table.devices[deviceId]!;
    const status = own(snapshot.statuses, deviceId);
    return {
      deviceId,
      name: device.name,
      platform: device.platform,
      self: deviceId === selfDeviceId,
      addedAt: device.addedAt,
      ...(status?.appVersion ? { appVersion: status.appVersion } : {}),
      ...(status ? { statusAt: status.updatedAt } : {}),
    };
  }).sort((a, b) => a.addedAt - b.addedAt || (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  const local = ports.recorder.local();
  const entries: ProviderUseViewEntry[] = [];
  for (const key of liveProviderEntryKeys(snapshot.index)) {
    const entry = snapshot.index.entries[key]!;
    const cells: Record<string, ProviderUseViewCell> = {};
    for (const deviceId of deviceIds) {
      const effective = effectiveProviderUse(facts, key, deviceId);
      const status = own(own(snapshot.statuses, deviceId)?.entries, key);
      cells[deviceId] = {
        mode: effective.mode,
        via: effective.via,
        source: effective.source,
        ...(effective.issue ? { issue: effective.issue } : {}),
        ...(status ? { status } : {}),
        canDirect: providerCanBeDirect(facts, entry, key, deviceId) || ports.keys?.canReceive(key, deviceId) === true,
      };
    }
    const mine = local.get(key);
    entries.push({
      key,
      kind: entry.kind,
      name: entry.name,
      ...(entry.family ? { family: entry.family } : {}),
      ...(entry.homeDeviceId ? { homeDeviceId: entry.homeDeviceId } : {}),
      ...(mine ? { localProviderId: mine.localId } : {}),
      ...(mine?.autoOpened ? { autoOpened: true as const } : {}),
      cells,
    });
  }
  return { ...base, ready: true, devices, entries, ...(ports.keys ? { keys: ports.keys.view() } : {}) };
}

export async function setProviderUseCell(
  ports: ProviderUseViewPorts,
  input: ProviderUseSetCellInput,
  assertCurrent?: () => void,
): Promise<ProviderUseSetCellResult> {
  if (!ports.use.running()) return { status: 'refused', reason: 'unavailable' };
  const snapshot = ports.sync.snapshot();
  if (snapshot.phase !== 'ready' || snapshot.unsupported || !snapshot.fresh) return { status: 'refused', reason: 'unavailable' };
  const facts = factsOf(snapshot);
  const entry = own(snapshot.index.entries, input.entryKey);
  if (!entry || entry.deleted) return { status: 'refused', reason: 'removed' };
  if (!own(snapshot.table.devices, input.deviceId)) return { status: 'refused', reason: 'unavailable' };
  const choice: ProviderUseChoice = input.choice.mode === 'via'
    ? { mode: 'via', via: [input.choice.via] }
    : { mode: input.choice.mode };
  if (choice.mode === 'direct' && !providerCanBeDirect(facts, entry, input.entryKey, input.deviceId)
    && !ports.keys?.canReceive(input.entryKey, input.deviceId)) {
    return { status: 'refused', reason: 'cannot-direct' };
  }
  const problems = checkProviderUseChange(facts, { entryKey: input.entryKey, deviceId: input.deviceId, choice });
  const alsoOff = new Set(input.alsoOff ?? []);
  for (const problem of problems) {
    if (problem.code === 'removed') return { status: 'refused', reason: 'removed' };
    if (problem.code === 'via-self') return { status: 'refused', reason: 'self' };
    if (problem.code === 'has-dependents') {
      if (!problem.deviceIds.every((deviceId) => alsoOff.has(deviceId))) {
        return { status: 'confirm', dependents: problem.deviceIds };
      }
      continue;
    }
    return { status: 'refused', reason: problem.code === 'local-model-elsewhere' ? 'cannot-direct' : 'not-direct' };
  }
  const writes = [
    ...[...alsoOff].filter((deviceId) => deviceId !== input.deviceId && own(snapshot.table.devices, deviceId))
      .map((deviceId) => ({ deviceId, choice: { mode: 'off' } as ProviderUseChoice })),
    { deviceId: input.deviceId, choice },
  ];
  for (const write of writes) {
    assertCurrent?.();
    const result = await ports.sync.submit({ type: 'cell.set', entryKey: input.entryKey, deviceId: write.deviceId, choice: write.choice });
    if (result.status === 'rejected') return { status: 'refused', reason: 'rejected' };
  }
  if (writes.some((write) => write.deviceId === ports.deviceId())) ports.recorder.schedule();
  return { status: 'saved' };
}

export function providerListingAllowed(
  ports: Pick<ProviderUseViewPorts, 'sync' | 'recorder' | 'use' | 'deviceId'>,
  requesterDeviceId: string,
  localProviderId: string,
): boolean {
  if (!ports.use.running()) return true;
  const self = ports.deviceId();
  if (!self || requesterDeviceId === self) return true;
  const snapshot = ports.sync.snapshot();
  if (snapshot.phase !== 'ready' || snapshot.unsupported) return true;
  if (!own(snapshot.table.devices, requesterDeviceId)) return true;
  let key: string | undefined;
  for (const [entryKey, item] of ports.recorder.local()) {
    if (item.localId === localProviderId) {
      key = entryKey;
      break;
    }
  }
  if (!key) return true;
  const effective = effectiveProviderUse(factsOf(snapshot), key, requesterDeviceId);
  if (effective.source !== 'cell') return true;
  return effective.mode === 'via' && effective.via.includes(self);
}

export type ProviderUseRoutingDecision =
  | { mode: 'direct' }
  | { mode: 'via'; via: string }
  | { mode: 'off' };

function lookupEntryKeyForProvider(
  snapshot: ProviderSyncSnapshot,
  local: ReadonlyMap<string, { localId: string }>,
  providerId: string,
  agentDeviceId?: string | null,
  self?: string | null,
): string | null {
  const pinnedElsewhere = Boolean(agentDeviceId) && agentDeviceId !== self;
  const live = (key: string) => {
    const entry = own(snapshot.index.entries, key);
    return entry && !entry.deleted ? key : null;
  };
  if (!agentDeviceId) {
    for (const [entryKey, item] of local) {
      if (item.localId === providerId) return live(entryKey);
    }
  }
  const pluginKey = pinnedElsewhere ? null : pluginEngineKeyFromProviderId(providerId);
  if (pluginKey) {
    const split = pluginKey.indexOf(':');
    if (split > 0) {
      const ghostId = pluginKey.slice(0, split);
      const harnessId = pluginKey.slice(split + 1);
      const key = `plugin:${providerIdDigest('plugin', ghostId)}:${providerIdDigest('engine', harnessId)}`;
      const found = live(key);
      if (found) return found;
    }
  }
  const digest = providerIdDigest('provider', providerId);
  if (agentDeviceId) {
    const candidates = [
      `${digest}~${agentDeviceId}`,
      `${digest}@${agentDeviceId}`,
      `sub:${agentDeviceId}:${digest}`,
      digest,
    ];
    for (const candidate of pinnedElsewhere ? candidates.slice(0, 3) : candidates) {
      const found = live(candidate);
      if (found) return found;
    }
  } else {
    const found = live(digest);
    if (found) return found;
  }
  if (agentDeviceId && !pinnedElsewhere) {
    for (const [entryKey, item] of local) {
      if (item.localId === providerId) return live(entryKey);
    }
  }
  return null;
}

export function providerUseDecisionFor(
  ports: Pick<ProviderUseViewPorts, 'sync' | 'recorder' | 'use' | 'deviceId'>,
  providerId: string,
  agentDeviceId?: string | null,
): ProviderUseRoutingDecision | null {
  if (!ports.use.running()) return null;
  if (agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)) return null;
  const self = ports.deviceId();
  if (!self) return null;
  const snapshot = ports.sync.snapshot();
  if (snapshot.phase !== 'ready' || snapshot.unsupported) return null;
  const entryKey = lookupEntryKeyForProvider(snapshot, ports.recorder.local(), providerId, agentDeviceId, self);
  if (!entryKey) return null;
  const effective = effectiveProviderUse(factsOf(snapshot), entryKey, self);
  if (effective.mode === 'direct') return { mode: 'direct' };
  if (effective.mode === 'via' && effective.via[0]) return { mode: 'via', via: effective.via[0] };
  return { mode: 'off' };
}
