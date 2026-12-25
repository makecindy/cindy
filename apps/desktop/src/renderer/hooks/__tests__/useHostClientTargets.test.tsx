// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';

const shares = vi.hoisted(() => ({ regions: new Map<string, 'cn' | 'global'>() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../features/provider-share/providerShareStore', () => ({
  getReceivedProviderShare: (shareId: string) => {
    const region = shares.regions.get(shareId);
    return region ? { shareId, owner: { region } } : null;
  },
}));
vi.mock('../../../shared/brandRegion', () => ({ CURRENT_CINDY_REGION: 'cn' }));

import { hostDraftTargetIssue, resetHostClientTargetsForTests, useHostClientTargets } from '../useHostClientTargets';

let emit: ((state: HostConnectionState) => void) | null = null;

function clientMode(capabilities?: readonly string[]) {
  vi.stubGlobal('electronAPI', {
    hostClientMode: true,
    hostConnection: {
      client: 'desktop',
      onStateChanged: (listener: (state: HostConnectionState) => void) => {
        emit = listener;
        if (capabilities) listener({ status: 'connected', connection: 1, recovery: 0, capabilities });
        return () => { emit = null; };
      },
      retry: () => {},
    },
  });
}

afterEach(() => {
  cleanup();
  resetHostClientTargetsForTests();
  vi.unstubAllGlobals();
  shares.regions.clear();
  emit = null;
});

describe('targets a background-service desktop can pick', () => {
  it('blocks all four target types and computer groups with a reason when the Host reports none', () => {
    clientMode([]);
    shares.regions.set('far', 'global');
    const { result } = renderHook(() => useHostClientTargets());
    expect(result.current.agentDeviceUnavailable('desk-2')).toBe('hostClient.remoteTarget.device');
    expect(result.current.agentDeviceUnavailable('share:near')).toBe('hostClient.remoteTarget.share');
    expect(result.current.agentDeviceUnavailable('share:far')).toBe('hostClient.remoteTarget.shareCrossRegion');
    expect(result.current.targetUnavailable('ssh')).toBe('hostClient.remoteTarget.ssh');
    expect(result.current.providerGroupsUnavailable).toBe('hostClient.providerGroup');
    expect(result.current.agentDeviceUnavailable(null)).toBeNull();
  });

  it('treats a Host that has not answered yet as not supporting any of them', () => {
    clientMode();
    const { result } = renderHook(() => useHostClientTargets());
    expect(result.current.targetUnavailable('device')).toBe('hostClient.remoteTarget.device');
    expect(result.current.targetUnavailable('ssh')).toBe('hostClient.remoteTarget.ssh');
  });

  it('opens only the type matching the one extra capability the Host reports', () => {
    clientMode([]);
    shares.regions.set('far', 'global');
    const { result } = renderHook(() => useHostClientTargets());
    act(() => emit?.({ status: 'connected', connection: 2, recovery: 0, capabilities: ['remote-target:share-cross-region'] }));
    expect(result.current.agentDeviceUnavailable('share:far')).toBeNull();
    expect(result.current.agentDeviceUnavailable('share:near')).toBe('hostClient.remoteTarget.share');
    expect(result.current.agentDeviceUnavailable('desk-2')).toBe('hostClient.remoteTarget.device');
    expect(result.current.targetUnavailable('ssh')).toBe('hostClient.remoteTarget.ssh');
    act(() => emit?.({ status: 'connected', connection: 3, recovery: 0, capabilities: ['provider-groups'] }));
    expect(result.current.providerGroupsUnavailable).toBeNull();
    expect(result.current.agentDeviceUnavailable('share:far')).toBe('hostClient.remoteTarget.shareCrossRegion');
  });

  it('changes nothing on the standalone desktop', () => {
    vi.stubGlobal('electronAPI', {});
    const { result } = renderHook(() => useHostClientTargets());
    expect(result.current.clientMode).toBe(false);
    for (const kind of ['device', 'share', 'share-cross-region', 'ssh'] as const) {
      expect(result.current.targetUnavailable(kind)).toBeNull();
    }
    expect(result.current.agentDeviceUnavailable('share:far')).toBeNull();
    expect(result.current.providerGroupsUnavailable).toBeNull();
  });
});

describe('saved draft target in background service mode', () => {
  it('keeps a saved remote or SSH choice with a reason, and leaves a task on this computer alone', () => {
    clientMode([]);
    const { result } = renderHook(() => useHostClientTargets());
    const targets = result.current;
    expect(hostDraftTargetIssue(targets, { remoteHostId: 'audit' })).toBe('hostClient.remoteTarget.ssh');
    expect(hostDraftTargetIssue(targets, { agentDeviceId: 'desk-2' })).toBe('hostClient.remoteTarget.device');
    expect(hostDraftTargetIssue(targets, { agentDeviceId: 'share:near' })).toBe('hostClient.remoteTarget.share');
    expect(hostDraftTargetIssue(targets, { providerGroupSelected: true })).toBe('hostClient.providerGroup');
    expect(hostDraftTargetIssue(targets, {})).toBeNull();
    expect(hostDraftTargetIssue(targets, {
      deviceLinkDeviceId: 'office', agentDeviceId: 'desk-2', remoteHostId: 'audit', providerGroupSelected: true,
    })).toBeNull();
  });
});
