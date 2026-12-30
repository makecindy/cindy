import { DeviceLinkError, type ProviderShareReceived } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';

import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../shared/providerShareInsights.js';
import type { ProviderShareReceivedSnapshot } from '../../../shared/providerShare.js';
import { providerShareAgentDeviceId } from '../providerShareGuestCore.js';
import {
  createProviderShareGuestReads,
  isProviderShareGuestReadAction,
  parseProviderShareGuestReadCommand,
  providerShareInsightsFailureCode,
  type ProviderShareGuestReadSources,
} from '../providerShareGuestReadCore.js';

const owner = { dataOwnerId: 'user-1', ownerGeneration: 3 };
const agentDeviceId = providerShareAgentDeviceId('share-1');
const share = (patch: Partial<ProviderShareReceived> = {}) =>
  ({ shareId: 'share-1', memberId: 'member-1', status: 'active', owner: { region: 'cn' }, ...patch }) as unknown as ProviderShareReceived;
const insights = (usage: boolean) => ({
  version: 1,
  capabilities: { quota: false, usage: true },
  status: { quota: 'disabled', usage: usage ? 'ready' : 'not-requested' },
  quota: null,
  usage: usage ? { todayKey: '2026-12-22', coverageStart: null, parties: [] } : null,
});

function harness(overrides: Partial<ProviderShareGuestReadSources> = {}) {
  const log: string[] = [];
  let current = share();
  let epoch = 1, sequence = 5;
  const sources: ProviderShareGuestReadSources = {
    running: () => true,
    findReceivedShare: () => current,
    accessEpoch: () => epoch,
    invoke: () => async (peer, channel, args, options) => {
      log.push(`invoke:${peer}:${channel}:${JSON.stringify(args)}`);
      options?.preSend?.();
      return { ok: true, result: insights((args[0] as { includeUsage: boolean }).includeUsage) } as never;
    },
    received: () => { log.push('received'); return [current]; },
    refresh: reason => { log.push(`refresh:${reason}`); },
    snapshot: recovery => { log.push(`snapshot:${JSON.stringify(recovery ?? null)}`); return { ownerStamp: owner } as unknown as ProviderShareReceivedSnapshot; },
    changeSequence: () => sequence,
    resolveWhenReady: async (id, options) => { log.push(`resolve:${id}:${options.retryDirectory}`); },
    ...overrides,
  };
  return {
    log, sources, reads: createProviderShareGuestReads(sources),
    setShare: (next: ProviderShareReceived | null) => { current = next as ProviderShareReceived; },
    bumpEpoch: () => { epoch++; },
    bumpSequence: () => { sequence++; },
  };
}

describe('provider share guest read commands', () => {
  it('sends a quota-only reshare request and never retries legacy hosts as direct guests', async () => {
    const h = harness();
    const key = 'a'.repeat(32);
    await h.reads.reshareQuota('share-1', key, () => {});
    expect(h.log).toEqual([`invoke:share:share-1:${PROVIDER_SHARE_INSIGHTS_CHANNEL}:[{"version":1,"includeUsage":false,"reshareKey":"${key}"}]`]);
    let calls = 0;
    const legacy = harness({ invoke: () => async () => {
      calls++;
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Not supported' } } as never;
    } });
    await expect(legacy.reads.reshareQuota('share-1', key, () => {})).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(calls).toBe(1);
  });
  it('recognises exactly the four guest read actions', () => {
    expect(['insights', 'retry-model-catalog', 'received', 'received-snapshot'].every(isProviderShareGuestReadAction)).toBe(true);
    expect(['leave', 'send-request', 'list', undefined].some(isProviderShareGuestReadAction)).toBe(false);
  });

  it('parses the same shapes the desktop runtime accepted', () => {
    expect(parseProviderShareGuestReadCommand({ action: 'insights', shareId: 'share-1', includeUsage: false }))
      .toEqual({ action: 'insights', shareId: 'share-1', includeUsage: false });
    expect(() => parseProviderShareGuestReadCommand({ action: 'insights', shareId: 'share-1', includeUsage: 'true' })).toThrow('INVALID_PARAMS');
    expect(() => parseProviderShareGuestReadCommand({ action: 'insights', shareId: 'x'.repeat(129), includeUsage: true })).toThrow('INVALID_PARAMS');
    expect(parseProviderShareGuestReadCommand({ action: 'retry-model-catalog', agentDeviceId })).toEqual({ action: 'retry-model-catalog', agentDeviceId });
    expect(() => parseProviderShareGuestReadCommand({ action: 'retry-model-catalog', agentDeviceId: 'desk-1' })).toThrow('INVALID_PARAMS');
    expect(parseProviderShareGuestReadCommand({ action: 'received', extra: 1 })).toEqual({ action: 'received' });
    expect(parseProviderShareGuestReadCommand({ action: 'received-snapshot' })).toEqual({ action: 'received-snapshot' });
    expect(parseProviderShareGuestReadCommand({ action: 'received-snapshot', favoriteRecovery: { ownerStamp: owner, regions: ['cn'], cleanedLeftMemberRevision: 2, stray: true } }))
      .toEqual({ action: 'received-snapshot', favoriteRecovery: { ownerStamp: owner, regions: ['cn'], cleanedLeftMemberRevision: 2 } });
    for (const favoriteRecovery of [null, { ownerStamp: owner, regions: ['cn', 'global', 'cn'] }, { ownerStamp: owner, regions: ['eu'] },
      { ownerStamp: { dataOwnerId: 'user-1' }, regions: [] }]) {
      expect(() => parseProviderShareGuestReadCommand({ action: 'received-snapshot', favoriteRecovery })).toThrow('Invalid favorite recovery');
    }
    for (const cleanedLeftMemberRevision of [0, 1.5, '2']) {
      expect(() => parseProviderShareGuestReadCommand({ action: 'received-snapshot', favoriteRecovery: { ownerStamp: owner, regions: [], cleanedLeftMemberRevision } }))
        .toThrow('Invalid favorite cleanup receipt');
    }
    expect(() => parseProviderShareGuestReadCommand({ action: 'leave' })).toThrow('Unknown command');
  });

  it('reads insights over the share link and checks the scope and share before and after the call', async () => {
    const h = harness();
    let checks = 0;
    await expect(h.reads.execute({ action: 'insights', shareId: 'share-1', includeUsage: true }, () => { checks++; }))
      .resolves.toMatchObject({ status: { usage: 'ready' } });
    expect(h.log).toEqual([`invoke:share:share-1:${PROVIDER_SHARE_INSIGHTS_CHANNEL}:[{"version":1,"includeUsage":true}]`]);
    expect(checks).toBe(2);
  });

  it('refuses insights for a missing or paused share and without a link', async () => {
    const command = { action: 'insights' as const, shareId: 'share-1', includeUsage: false };
    const missing = harness();
    missing.setShare(null);
    await expect(missing.reads.execute(command, () => {})).rejects.toThrow('PERMISSION_DENIED');
    const paused = harness();
    paused.setShare(share({ status: 'paused' } as Partial<ProviderShareReceived>));
    await expect(paused.reads.execute(command, () => {})).rejects.toThrow('Provider share is not available');
    expect(paused.log).toEqual([]);
    await expect(harness({ invoke: () => null }).reads.execute(command, () => {})).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
  });

  it('refuses insights when access, membership or the caller scope changes while the call is in flight', async () => {
    const command = { action: 'insights' as const, shareId: 'share-1', includeUsage: false };
    for (const change of ['epoch', 'member', 'scope'] as const) {
      let stale = false;
      const h = harness({
        invoke: () => async () => {
          if (change === 'epoch') h.bumpEpoch();
          else if (change === 'member') h.setShare(share({ memberId: 'member-2' }));
          else stale = true;
          return { ok: true, result: insights(false) } as never;
        },
      });
      await expect(h.reads.execute(command, () => { if (stale) throw new Error('SCOPE_CHANGED'); }))
        .rejects.toThrow(change === 'scope' ? 'SCOPE_CHANGED' : 'Provider share changed');
    }
  });

  it('maps link failures to the same IPC codes and rechecks the share first', async () => {
    const command = { action: 'insights' as const, shareId: 'share-1', includeUsage: false };
    const offline = harness({ invoke: () => async () => { throw new DeviceLinkError('DEVICE_OFFLINE' as never, 'offline'); } });
    await expect(offline.reads.execute(command, () => {})).rejects.toThrow('DEVICE_LINK_DEVICE_OFFLINE');
    const raced = harness({ invoke: () => async () => { raced.bumpEpoch(); throw new DeviceLinkError('DEVICE_OFFLINE' as never, 'offline'); } });
    await expect(raced.reads.execute(command, () => {})).rejects.toThrow('Provider share changed');
    const other = harness({ invoke: () => async () => { throw new TypeError('boom'); } });
    await expect(other.reads.execute(command, () => {})).rejects.toThrow('boom');
    const refused = harness({ invoke: () => async () => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } }) as never });
    await expect(refused.reads.execute(command, () => {})).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(providerShareInsightsFailureCode({ code: 'BACKPRESSURE' })).toBe('DEVICE_LINK_BUSY');
    expect(providerShareInsightsFailureCode({ code: 'PEER_RESET' })).toBe('DEVICE_LINK_NOT_CONNECTED');
    expect(providerShareInsightsFailureCode({ code: 'INVOKE_TIMEOUT' })).toBe('DEVICE_LINK_TIMEOUT');
    expect(providerShareInsightsFailureCode({ code: 'REMOTE_DISABLED' })).toBe('PERMISSION_DENIED');
    expect(providerShareInsightsFailureCode({ code: 42 })).toBe('DEVICE_LINK_UNAVAILABLE');
  });

  it('rejects insights that do not match the requested usage scope', async () => {
    const answer = (result: unknown) => harness({ invoke: () => async () => ({ ok: true, result }) as never });
    await expect(answer(insights(false)).reads.execute({ action: 'insights', shareId: 'share-1', includeUsage: true }, () => {}))
      .rejects.toThrow('UNSUPPORTED_CAPABILITY');
    await expect(answer(insights(true)).reads.execute({ action: 'insights', shareId: 'share-1', includeUsage: false }, () => {}))
      .rejects.toThrow('UNSUPPORTED_CAPABILITY');
    await expect(answer({ nope: true }).reads.execute({ action: 'insights', shareId: 'share-1', includeUsage: false }, () => {}))
      .rejects.toThrow('UNSUPPORTED_CAPABILITY');
  });

  it('retries the model catalog and reports the received sequence only when it moved', async () => {
    const still = harness();
    await expect(still.reads.execute({ action: 'retry-model-catalog', agentDeviceId }, () => {})).resolves.toEqual({ ok: true });
    expect(still.log).toEqual([`resolve:${agentDeviceId}:true`]);
    const moved = harness({ resolveWhenReady: async () => { moved.bumpSequence(); } });
    await expect(moved.reads.execute({ action: 'retry-model-catalog', agentDeviceId }, () => {})).resolves.toEqual({ ok: true, receivedChangeSequence: 6 });
  });

  it('lists received shares, refreshing only while running, and passes favourite recovery to the snapshot', async () => {
    const live = harness();
    await expect(live.reads.execute({ action: 'received' }, () => {})).resolves.toHaveLength(1);
    expect(live.log).toEqual(['refresh:ui', 'received']);
    const idle = harness({ running: () => false });
    await idle.reads.execute({ action: 'received' }, () => {});
    expect(idle.log).toEqual(['received']);
    const recovery = { ownerStamp: owner, regions: ['global' as const], cleanedLeftMemberRevision: 1 };
    await expect(live.reads.execute({ action: 'received-snapshot', favoriteRecovery: recovery }, () => {})).resolves.toEqual({ ownerStamp: owner });
    await live.reads.execute({ action: 'received-snapshot' }, () => {});
    expect(live.log.slice(2)).toEqual([`snapshot:${JSON.stringify(recovery)}`, 'snapshot:null']);
  });
});
