import { afterEach, expect, it, vi } from 'vitest';
import { PluginUsageOperations, type PluginEnabledDayMarks } from '../operations.js';
import { collectEnabledPluginUsageSample } from '../identity.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import type { PluginUsageIdentity } from '../../../shared/pluginUsage.js';
import * as installedManifest from '../../installedGhostManifest.js';
import type { PluginMarketAuthorizationLookup, PluginMarketInstallationRecord } from '../../plugin-market/ledger.js';

type Deps = ConstructorParameters<typeof PluginUsageOperations>[0];
const dayStart = Date.parse('2026-12-04T00:00:00.000Z');
const target = { pluginId: `c${'a'.repeat(24)}`, scope: 'public' as const, organizationId: null,
  ownerId: 'owner', serverRoot: 'https://plugins.example' };

afterEach(() => vi.useRealTimers());

function harness(dayMarks?: PluginEnabledDayMarks) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.setSystemTime(dayStart);
  let scope: string | null = 'global';
  let installPermission: ReturnType<Deps['installationPermission']> = 'attributed';
  const checkInstallationPermission = vi.fn(() => installPermission);
  const supports = vi.fn<Deps['supports']>(async () => 'attributed');
  const send = vi.fn<Deps['send']>(async (_target, rows) => ({
    format: 'usage-operations-v1', accepted: rows.map(row => row.eventId), duplicate: [], rejected: [],
  }));
  const queue = new PluginUsageOperations({
    scope: () => scope ? { key: scope, organizationId: null } : null,
    allowed: () => true, now: Date.now, dayMarks, supports, send,
    installationPermission: checkInstallationPermission,
    target: identity => identity.pluginId ? { ...target, pluginId: identity.pluginId } : null,
  });
  return { queue, send, supports, checkInstallationPermission, setScope: (next: typeof scope) => { scope = next; },
    setInstallationAllowed: (next: boolean) => { installPermission = next ? 'attributed' : null; },
    setInstallationPermission: (next: typeof installPermission) => { installPermission = next; } };
}

it('judges an install completed with statistics off at its first send', async () => {
  const { queue, send, supports, checkInstallationPermission, setInstallationAllowed } = harness();
  setInstallationAllowed(false);
  const admission = queue.admitInstallation();
  expect(admission).not.toBeNull();
  queue.add(admission!, target, 'late-opt-in', dayStart, { kind: 'install', installSource: 'market_search' });
  expect(supports).not.toHaveBeenCalled();
  expect(checkInstallationPermission).not.toHaveBeenCalled();

  setInstallationAllowed(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject([{ releaseId: 'late-opt-in', installSource: 'market_search' }]);
});

it('does not contact the server while disabled or revive a discarded receipt', async () => {
  const { queue, send, supports, setInstallationAllowed } = harness();
  const fact = { kind: 'install', installAttribution: {
    channel: 'agent_recommendation', behavior: 'new_install', initiator: 'unknown', agentSource: 'agent_proactive',
  } } as const;
  setInstallationAllowed(false);
  const admission = queue.admitInstallation()!;
  queue.add(admission, target, 'denied', dayStart, fact);
  await vi.advanceTimersByTimeAsync(1);
  expect(supports).not.toHaveBeenCalled();
  setInstallationAllowed(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).not.toHaveBeenCalled();
  queue.add(admission, target, 'newly-authorized', dayStart, fact);
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject([{ releaseId: 'newly-authorized', ...fact }]);
});

it('sends both installation facts as coarse receipts when only legacy consent is available', async () => {
  const { queue, send, setInstallationPermission } = harness();
  setInstallationPermission('legacy');
  const admission = queue.admitInstallation()!;
  queue.add(admission, target, 'extended', dayStart, { kind: 'install', installAttribution: {
    channel: 'market_search', behavior: 'new_install', initiator: 'mobile',
  } });
  queue.add(admission, target, 'original', dayStart, { kind: 'install', installSource: 'remote_management' });
  await vi.advanceTimersByTimeAsync(1_001);
  const wireRows = send.mock.calls.flatMap(([, rows]) => rows);
  expect(wireRows).toMatchObject([
    { releaseId: 'extended', installSource: 'market_search' },
    { releaseId: 'original', installSource: 'remote_management' },
  ]);
  for (const row of wireRows) expect(row).not.toHaveProperty('installAttribution');
});

it('uses the original receipt format when an authorized installation reaches an older server', async () => {
  const { queue, send, supports } = harness();
  supports.mockResolvedValueOnce('legacy');
  queue.add(queue.admitInstallation()!, target, 'old-report-format', dayStart, { kind: 'install', installAttribution: {
    channel: 'agent_recommendation', behavior: 'reinstall', initiator: 'unknown', agentSource: 'agent_proactive',
  } });
  queue.add(queue.admitInstallation()!, target, 'remote', dayStart, { kind: 'install', installAttribution: {
    channel: 'unknown', behavior: 'new_install', initiator: 'mobile',
  } }, 'remote_management');
  queue.add(queue.admitInstallation()!, target, 'organization', dayStart, { kind: 'install', installAttribution: {
    channel: 'system_assignment', behavior: 'new_install', initiator: 'system',
  } }, 'organization_assignment');
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject([
    { releaseId: 'old-report-format', installSource: 'reinstall' },
    { releaseId: 'remote', installSource: 'remote_management' },
    { releaseId: 'organization', installSource: 'organization_assignment' },
  ]);
  expect(send.mock.calls[0]?.[1][0]).not.toHaveProperty('installAttribution');
});

it.each([null, 'legacy'] as const)('does not resend an attempted rich receipt after permission changes to %s', async denied => {
  const { queue, send, setInstallationPermission } = harness();
  const fact = { kind: 'install', installAttribution: {
    channel: 'market_search', behavior: 'new_install', initiator: 'mobile',
  } } as const;
  const admission = queue.admitInstallation()!;
  send.mockRejectedValueOnce(new Error('response lost'));
  queue.add(admission, target, 'attempted', dayStart, fact);
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject([{ releaseId: 'attempted', ...fact }]);

  setInstallationPermission(denied);
  queue.add(admission, target, 'fresh', dayStart, { kind: 'install', installSource: 'market_search' });
  await vi.advanceTimersByTimeAsync(61_001);
  if (denied === null) expect(send).toHaveBeenCalledOnce();
  else expect(send.mock.calls[1]?.[1]).toMatchObject([{ releaseId: 'fresh', installSource: 'market_search' }]);
  setInstallationPermission('attributed');
  await vi.advanceTimersByTimeAsync(61_001);
  expect(send.mock.calls.flatMap(([, rows]) => rows).filter(row => row.releaseId === 'attempted')).toHaveLength(1);
});

it('clears pending installations on withdrawal and rechecks consent after capability negotiation', async () => {
  const { queue, send, supports, setInstallationAllowed } = harness();
  const admission = queue.admitInstallation()!;
  const fact = { kind: 'install', installSource: 'market_search' } as const;
  queue.add(admission, target, 'withdrawn', dayStart, fact);
  queue.revokePermission();
  await vi.advanceTimersByTimeAsync(1);
  expect(supports).not.toHaveBeenCalled();

  let finishNegotiation!: () => void;
  supports.mockImplementationOnce(() => new Promise(resolve => {
    finishNegotiation = () => resolve('attributed');
  }));
  queue.add(admission, target, 'negotiating', dayStart, fact);
  await vi.advanceTimersByTimeAsync(1);
  expect(supports).toHaveBeenCalledOnce();
  setInstallationAllowed(false);
  finishNegotiation();
  await vi.advanceTimersByTimeAsync(1);
  setInstallationAllowed(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).not.toHaveBeenCalled();
});

it('samples only real input on each UTC day and adds new eligible plugins without recounting upgrades', async () => {
  const { queue, send } = harness();
  const first: PluginUsageIdentity = {
    ghostId: 'first', displayName: 'First', pluginId: target.pluginId,
    revision: 'first-revision', sourceKind: 'server', stableKey: 'verified',
    organizationId: null, sourceKey: null, serverRoot: target.serverRoot, version: '1', releaseId: 'release',
  };
  const second = { ...first, ghostId: 'second', pluginId: `c${'b'.repeat(24)}` };
  const read = vi.fn(async () => ({ identities: [first], complete: true }));
  vi.setSystemTime(Date.parse('2026-12-04T23:00:00Z'));
  queue.observeForegroundInput(read);
  queue.observeForegroundInput(read);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(read).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![1]).toMatchObject([{ pluginId: first.pluginId, day: '2026-12-04', kind: 'enabled' }]);

  queue.invalidateEnabledSample();
  read.mockResolvedValue({ identities: [{ ...first, releaseId: 'new-release' }, second], complete: true });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledOnce();
  queue.observeForegroundInput(read);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.calls[1]![1]).toMatchObject([{ pluginId: second.pluginId, day: '2026-12-04', kind: 'enabled' }]);
  vi.setSystemTime(Date.parse('2026-12-05T00:00:00Z'));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledTimes(2);
  queue.observeForegroundInput(read);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.calls[2]![1]).toMatchObject([
    { pluginId: first.pluginId, releaseId: 'new-release', day: '2026-12-05', kind: 'enabled' },
    { pluginId: second.pluginId, day: '2026-12-05', kind: 'enabled' },
  ]);
});

it.each(['ledger', 'manifest'] as const)('retries an unreadable %s on the next input without recounting other plugins', async failing => {
  const { queue, send } = harness();
  const ghost: InstalledGhost = {
    dir: '/installed/sample', enabled: true, approval: { state: 'approved', revision: 'installed' },
    manifest: { id: 'sample', name: 'Sample', schemaVersion: 2, kind: 'chip', entry: 'main.js', version: '1.0.0' },
  };
  const other = { ...ghost, dir: '/installed/other', manifest: { ...ghost.manifest, id: 'other' } };
  const ownCopy = { ...ghost, dir: '/installed/absent', manifest: { ...ghost.manifest, id: 'absent' } };
  const record: PluginMarketInstallationRecord = {
    pluginId: target.pluginId, ghostId: ghost.manifest.id, serverRoot: target.serverRoot, installed: true,
    scope: 'public', organizationId: null, source: 'market', releaseId: 'sample-release',
    version: '1.0.0', sha256: 'package-digest', rawManifestSha256: 'manifest-digest', updatedAt: '2026-12-04',
  };
  const otherRecord = { ...record, pluginId: `c${'b'.repeat(24)}`, ghostId: other.manifest.id, releaseId: 'other-release' };
  let unavailable = true;
  const lookup = ({ ghostId }: { ghostId: string }): PluginMarketAuthorizationLookup => {
    if (ghostId === other.manifest.id) return { kind: 'found', record: otherRecord };
    if (ghostId === ownCopy.manifest.id) return { kind: 'absent' };
    if (unavailable && failing === 'ledger') return { kind: 'invalid' };
    return { kind: 'found', record };
  };
  const readManifest = vi.spyOn(installedManifest, 'readInstalledGhostManifestSnapshot').mockImplementation(dir => {
    if (dir === ghost.dir && unavailable && failing === 'manifest') return { ok: false, reason: 'manifest could not be read' };
    const manifest = dir === other.dir ? other.manifest : ghost.manifest;
    return { ok: true, snapshot: {
      manifest, legacyManualIgnored: false, rawManifestSha256: record.rawManifestSha256!,
      releasedLegacyDigestFormat: manifest, legacyDigestFormats: [],
    } };
  });
  try {
    const read = async () => collectEnabledPluginUsageSample([ghost, other, ownCopy], lookup, target.serverRoot);
    queue.observeForegroundInput(read);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(send.mock.calls[0]?.[1]).toMatchObject([{ releaseId: 'other-release', kind: 'enabled' }]);
    expect(queue.needsEnabledSample()).toBe(true);

    unavailable = false;
    queue.observeForegroundInput(read);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(send.mock.calls[1]?.[1]).toMatchObject([{ releaseId: 'sample-release', kind: 'enabled' }]);
    expect(queue.needsEnabledSample()).toBe(false);
    expect(readManifest).not.toHaveBeenCalledWith(ownCopy.dir, expect.any(Number));
  } finally {
    readManifest.mockRestore();
  }
});

it('negotiates before sending and freezes a retry without mixing newly committed facts into it', async () => {
  const { queue, supports, send } = harness();
  supports.mockResolvedValueOnce(false);
  const admission = queue.admitInstallation()!;
  queue.add(admission, target, 'old-server', dayStart, { kind: 'install', installSource: 'market_search' });
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send).not.toHaveBeenCalled();

  send.mockRejectedValueOnce(Object.assign(new Error('limited'), { statusCode: 429, retryAt: dayStart + 90_000 }));
  queue.add(admission, target, 'release', dayStart, { kind: 'install', installSource: 'market_detail_related' });
  await vi.advanceTimersByTimeAsync(5_001);
  const rows = send.mock.calls[0]![1];
  expect(rows).toEqual([{
    eventId: expect.any(String), pluginId: target.pluginId, releaseId: 'release',
    day: '2026-12-04', kind: 'install', installSource: 'market_detail_related',
  }]);
  queue.add(queue.admit()!, target, 'release', dayStart, { kind: 'uninstall' });
  await vi.advanceTimersByTimeAsync(85_000);
  expect(send.mock.calls[1]![1]).toEqual(rows);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.calls[2]![1]).toMatchObject([{ kind: 'uninstall' }]);
});

it('discards pending operations if the first send observes a different signed-in realm', async () => {
  const { queue, send, supports, setScope } = harness();
  queue.add(queue.admitInstallation()!, target, 'old', dayStart, { kind: 'install', installSource: 'market_search' });
  setScope('cn');
  await vi.advanceTimersByTimeAsync(5_001);
  expect(supports).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  queue.add(queue.admitInstallation()!, target, 'new', dayStart, { kind: 'install', installSource: 'market_search' });
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.calls.map(([, rows]) => rows.map(row => row.releaseId))).toEqual([['new']]);
});

it('cancels an active batch and discards consent- and realm-stale events', async () => {
  const { queue, send, setScope } = harness();
  const admission = queue.admit()!;
  send.mockImplementationOnce(async (_target, _rows, signal, guard) => {
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    guard();
    throw new Error('unreachable');
  });
  queue.add(admission, target, 'old', dayStart, { kind: 'disable' });
  await vi.advanceTimersByTimeAsync(5_001);
  queue.add(admission, target, 'queued', dayStart, { kind: 'uninstall' });
  queue.invalidate();
  expect(send.mock.calls[0]?.[2].aborted).toBe(true);
  queue.add(admission, target, 'old-generation', dayStart, { kind: 'enabled' });
  setScope('cn');
  const nextAdmission = queue.admit()!;
  queue.add(nextAdmission, target, 'current', dayStart, { kind: 'enabled' });
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.calls.map(([, rows]) => rows.map(row => row.releaseId))).toEqual([['old'], ['current']]);
});

it('remembers a same-day acknowledgment across owner service recreation and expires previous-day retries', async () => {
  const marks = new Map<string, readonly string[]>();
  const dayMarks = {
    read: (day: string) => marks.get(day) ?? [],
    remember: async (day: string, keys: readonly string[], guard: () => void) => { guard(); marks.set(day, keys); },
  };
  const original = harness(dayMarks);
  original.queue.add(original.queue.admit()!, target, 'version-1', dayStart, { kind: 'enabled' });
  await vi.advanceTimersByTimeAsync(1);
  const reopened = harness(dayMarks);
  reopened.queue.add(reopened.queue.admit()!, target, 'version-2', dayStart, { kind: 'enabled' });
  await vi.advanceTimersByTimeAsync(1);
  expect(original.send).toHaveBeenCalledOnce();
  expect(reopened.send).not.toHaveBeenCalled();
  reopened.send.mockRejectedValueOnce(new Error('offline'));
  reopened.queue.add(reopened.queue.admit()!, target, 'retry-then-expire', dayStart, { kind: 'disable' });
  await vi.advanceTimersByTimeAsync(1);
  expect(reopened.send).toHaveBeenCalledOnce();
  vi.setSystemTime(dayStart + 2 * 86_400_000);
  const admission = reopened.queue.admit()!;
  reopened.queue.add(admission, target, 'stale', dayStart, { kind: 'uninstall' });
  reopened.queue.add(admission, target, 'new-day', Date.now(), { kind: 'enabled' });
  await vi.advanceTimersByTimeAsync(60_001);
  expect(reopened.send.mock.calls[1]![1]).toMatchObject([{ day: '2026-12-06', releaseId: 'new-day' }]);
  expect(reopened.send).toHaveBeenCalledTimes(2);
});

it('fits the exact serialized event envelope within the shared item and byte limits', async () => {
  const { queue, send } = harness();
  const admission = queue.admitInstallation()!;
  for (let index = 0; index < 205; index++) {
    queue.add(admission, target, String(index).padEnd(128, '\u0001'), dayStart, { kind: 'install', installSource: 'market_list' });
  }
  await vi.advanceTimersByTimeAsync(20_000);
  expect(send.mock.calls.flatMap(([, rows]) => rows)).toHaveLength(205);
  for (const [, rows] of send.mock.calls) {
    expect(rows.length).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(JSON.stringify({ format: 'usage-operations-v1', events: rows }))).toBeLessThanOrEqual(65_536);
  }
});
