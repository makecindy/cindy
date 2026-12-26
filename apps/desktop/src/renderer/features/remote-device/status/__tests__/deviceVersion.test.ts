import { describe, expect, it } from 'vitest';
import type { PeerUpdateEntry } from '@/features/remote-connection-v2/peerAppUpdate';
import type { UpdatePlan, UpdateRow, UpdateRowState } from '@/features/remote-connection-v2/updateAll/updatePlan';
import type { CloudHostUpdateStatusResult } from '../../../../../shared/cloudComputer';
import { deviceVersionState, type DeviceVersionSources, type DeviceVersionState } from '../deviceVersion';
import type { StatusDevice } from '../statusModel';
import { LATEST, statusDevice } from './statusFixtures';

const OLD = '0.1.186';
const row = (state: UpdateRowState): UpdateRow => ({ id: 'mini', from: OLD, to: LATEST, state, hasBackgroundWork: false });
const plan = (overrides: Partial<UpdatePlan> = {}): UpdatePlan =>
  ({ on: false, rows: [], away: [], blocked: [], skipped: [], ...overrides }) as UpdatePlan;
const available = (overrides: Partial<Extract<PeerUpdateEntry, { kind: 'available' }>> = {}): PeerUpdateEntry => ({
  kind: 'available', currentVersion: OLD, targetVersion: LATEST, busy: false, ready: false, ...overrides,
});
const TARGET = { id: 'mini', from: OLD, to: LATEST };

function versionOf(
  device: Partial<StatusDevice>,
  sources: { plan?: UpdatePlan; entry?: PeerUpdateEntry; cloud?: CloudHostUpdateStatusResult | null; cloudId?: string } = {},
): DeviceVersionState {
  const known: DeviceVersionSources = {
    plan: sources.plan ?? plan(),
    entries: new Map(sources.entry ? [['mini', sources.entry]] : []),
    cloud: new Map(sources.cloud === undefined ? [] : [['c1', sources.cloud]]),
  };
  return deviceVersionState(statusDevice({ version: OLD, ...device }), known, sources.cloudId ?? null);
}

describe('version line of a device', () => {
  it.each([
    ['is offered', plan({ rows: [row({ kind: 'idle' })] }), available(), { kind: 'available', target: TARGET, note: null }],
    ['was scheduled there', plan({ rows: [row({ kind: 'waiting', waitingFor: 'person', tasks: 0 })] }),
      available({ idleInstall: { targetVersion: LATEST, waitingFor: 'person' } }),
      { kind: 'available', target: TARGET, note: 'scheduled' }],
    ['waits in the queue', plan({ on: true, rows: [row({ kind: 'waiting', waitingFor: 'person', tasks: 0 })] }), available(), { kind: 'queued' }],
    ['is under way', plan({ on: true, rows: [row({ kind: 'moving', step: 'relaunching' })] }), undefined,
      { kind: 'moving', step: 'relaunching', to: LATEST }],
    ['failed', plan({ on: true, rows: [row({ kind: 'failed', reason: 'download' })] }), available(), { kind: 'failed' }],
    ['was skipped', plan({ on: true, skipped: [row({ kind: 'skipped' })] }), available(), { kind: 'available', target: TARGET }],
    ['needs a password there', plan({ blocked: [{ id: 'mini', from: OLD, block: 'password' }] }), available(),
      { kind: 'available', target: TARGET, note: 'password' }],
    ['has to be installed there', plan({ blocked: [{ id: 'mini', from: OLD, block: 'service' }] }),
      { kind: 'unsupported', policy: { runtimeKind: 'host' } }, { kind: 'service' }],
    ['cannot be read', plan(), { kind: 'unavailable' }, { kind: 'unknown' }],
    ['is being looked up', plan(), undefined, { kind: 'checking' }],
  ] as [string, UpdatePlan, PeerUpdateEntry | undefined, Partial<DeviceVersionState>][])(
    'when its update %s',
    (_name, current, entry, state) => {
      expect(versionOf({}, { plan: current, entry })).toMatchObject(state);
    },
  );

  it.each([
    ['is on the latest version', { version: LATEST }, 'latest'],
    ['is a development build', { development: true, version: '0.0.0' }, 'development'],
    ['does not allow control', { peerAllows: false }, 'plain'],
    ['took access back', { peerRevoked: true }, 'plain'],
    ['does not answer', { problem: 'unresponsive' }, 'plain'],
    ['is a phone', { controllable: false }, 'plain'],
    ['is offline', { online: false }, 'plain'],
    ['is a cloud computer updated by its own service', { managedCloud: true }, 'plain'],
  ] as [string, Partial<StatusDevice>, DeviceVersionState['kind']][])('when it %s', (_name, device, kind) => {
    expect(versionOf(device, { entry: { kind: 'up-to-date', currentVersion: LATEST } }).kind).toBe(kind);
  });

  it('promises an offline computer its update only while everything is being updated', () => {
    const away = [row({ kind: 'queued' })];
    expect(versionOf({ online: false }, { plan: plan({ on: true, away }) }).kind).toBe('later');
    expect(versionOf({ online: false }, { plan: plan({ away }) }).kind).toBe('plain');
    expect(versionOf({}, { plan: plan({ away }) }).kind).toBe('unknown');
  });

  it.each([
    ['is current', LATEST, { latest: { version: LATEST } }, 'latest'],
    ['has a service that is too old', OLD, { reason: 'host_outdated' }, 'cloud-outdated'],
    ['has no release to compare with', OLD, { latest: null }, 'plain'],
    ['could not be read', OLD, null, 'unknown'],
    ['has not answered yet', OLD, undefined, 'checking'],
  ] as [string, string, Partial<CloudHostUpdateStatusResult> | null | undefined, DeviceVersionState['kind']][])(
    'when the cloud host %s',
    (_name, version, status, kind) => {
      const cloud = status && {
        supported: true, available: false, reason: null, latest: { version: LATEST }, operation: null, ...status,
      };
      expect(versionOf({ version, managedCloud: true }, { cloud, cloudId: 'c1' }).kind).toBe(kind);
    },
  );
});
