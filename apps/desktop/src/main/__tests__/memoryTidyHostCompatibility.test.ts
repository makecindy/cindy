import { expect, it } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { DOCUMENT_LIFETIME_CONTROL } from '../maker-ipc/writableDirectoryPickerGrant';

const channel = 'maker:memory:tidy-status';
const v2 = findHostIpcEntry(channel + ':v2')!;
const v3 = findHostIpcEntry(channel + ':v3')!;
const legacyOffer = [channel, 'b537dc2aad9a5d69'] as const;
const v2Offer = [v2.channel, hostIpcFingerprint(v2)] as const;
const v3Offer = [v3.channel, hostIpcFingerprint(v3)] as const;

it.each([
  { host: 'legacy', offered: [legacyOffer], expected: channel },
  { host: 'v2', offered: [legacyOffer, v2Offer], expected: v2.channel },
  { host: 'current', offered: [legacyOffer, v2Offer, v3Offer], expected: v3.channel },
  { host: 'newer-v3', offered: [legacyOffer, v2Offer, [v3.channel, 'unknown'] as const], expected: v2.channel },
  { host: 'newer-all', offered: [legacyOffer, [v2.channel, 'unknown'] as const, [v3.channel, 'unknown'] as const], expected: channel },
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
  const withChanges = {
    ...status,
    recentRuns: [{
      id: 'tidy-1-abc', trigger: 'manual', startedAt: 1, finishedAt: 2, outcome: 'updated',
      changeStatus: 'recorded', changedFileCount: 1, undoableFileCount: 1,
    }],
  };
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
      const body = name === v3.channel ? withChanges : name === v2.channel ? withRuns : status;
      return Response.json({ ok: true, result: body });
    },
  });
  try {
    const expectedBody = expected === v3.channel ? withChanges : expected === v2.channel ? withRuns : status;
    await expect(proxy.invoke(findHostIpcEntry(channel)!, [], { id: 'window', signal: controller.signal }))
      .resolves.toEqual(expectedBody);
    expect(calls).toEqual([expected]);
  } finally { controller.abort(); }
});
