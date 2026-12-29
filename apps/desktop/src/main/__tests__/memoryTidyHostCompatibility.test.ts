import { expect, it } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { DOCUMENT_LIFETIME_CONTROL } from '../maker-ipc/writableDirectoryPickerGrant';

const channel = 'maker:memory:tidy-status';
const current = findHostIpcEntry(channel + ':v2')!;
const legacyOffer = [channel, 'b537dc2aad9a5d69'] as const;

it.each([
  { host: 'legacy', offered: [legacyOffer], expected: channel },
  { host: 'current', offered: [legacyOffer, [current.channel, hostIpcFingerprint(current)] as const], expected: current.channel },
  { host: 'newer', offered: [legacyOffer, [current.channel, 'unknown'] as const], expected: channel },
])('reads tidy status from a $host Host', async ({ offered, expected }) => {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1, canEnterApp: true };
  const controller = new AbortController();
  const stream = { id: 'stream', instance: 'host', owner, signal: controller.signal };
  const calls: string[] = [];
  const status = {
    cadence: 'weekly', isCustomCadence: false, running: false, lastRunAt: null, lastOutcome: null,
    lastSummary: '', lastTouchedBots: [], nextEligibleAt: null,
  };
  const withRuns = { ...status, recentRuns: [{ trigger: 'manual', startedAt: 1, finishedAt: 2, outcome: 'idle' }] };
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: stream.instance,
    readOwner: () => owner, applyAuthState() {}, modelConnection: () => stream,
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/control/ipc-manifest') return Response.json({ protocol: 1, instanceId: stream.instance,
        entries: offered.map(([name, fingerprint]) => ({ channel: name, fingerprint })) });
      if (path === hostIpcPath(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: 'ticket' });
      const name = decodeURIComponent(path.slice('/api/ipc/'.length));
      calls.push(name);
      return Response.json({ ok: true, result: name === current.channel ? withRuns : status });
    },
  });
  try {
    await expect(proxy.invoke(findHostIpcEntry(channel)!, [], { id: 'window', signal: controller.signal }))
      .resolves.toEqual(expected === current.channel ? withRuns : status);
    expect(calls).toEqual([expected]);
  } finally { controller.abort(); }
});
