import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createModelRequestIdentity, MODEL_REQUEST_USAGE } from '@cindy/maker-core/tool-lifecycle';

import {
  GhostSubscriptionGateway,
  GhostActivityTracker,
  GhostTapPendingQueue,
  GhostTurnOriginTracker,
  GhostTurnTranslator,
  createGhostPrimarySessionFocusTracker,
  createGhostSessionFocusTracker,
  ghostActivityId,
  isGhostEligibleSessionRow,
  isGhostSessionSwitchEligibleRow,
  normalizeTurnUsage,
  readStatusIsRunning,
  resolveGhostPrimarySessionId,
  resolveGhostUserHookModel,
  withGhostAssistantHookModel,
  withGhostUserHookModel,
  type GhostSubscriptionGatewayDeps,
} from '../subscriptionGateway';
import {
  GHOST_ASSISTANT_HOOK_TIMEOUT_MS,
  GHOST_HOOK_TIMEOUT_MS,
  GHOST_SUB_QUEUE_MAX,
  type GhostPipeEventPush,
  type InstalledGhost,
} from '../../../shared/ghost';
import { createModelRequestPayloadRunner } from '../../maker-ipc/runtimeModelRequestCore.js';
import { createToolResultRetention } from '../toolResultRetention.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { createSubscriptionGatewayReader, createRuntimePluginHost } from '../runtimePluginHostCore.js';
import {
  findBestRemoteSessionSwitchRow,
  findRemoteSessionSwitchRow,
  readRemoteSessionSwitchSnapshot,
  resolveGhostFocusPrimarySessionId,
  resolveGhostFocusPrimaryTarget,
} from '../remoteSessionSwitchCore.js';
import { sharedTaskHostPeer, providerShareHostPeer } from '@cindy/device-link';
import { GhostNotificationIndex } from '../ghostNotificationIndex.js';
import { GhostTaskEventIndex } from '../taskEventIndex.js';
import { decodeCursor } from '@cindy/mcps/history-cursor';
import { GHOST_COMPOSER_STATE_TOPIC, GHOST_COMPOSER_STATE_EVENT, type GhostComposerState } from '@cindy/plugin-protocol';
import type { Message } from '../../../renderer/lib/ccAgent.types.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { messageCreateToRow, messageToCamel } from '../../localDb/mapper.js';
import { createRuntimePluginControl } from '../runtimeControl.js';
import { createPluginToolLifecycle } from '../toolLifecycleControl.js';
import { createRuntimeContextProviders } from '../runtimeContext.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';

const createSessionNotification = createGhostProductionCallbacks<{
  notifyGhostSessionEvent(
    kind: 'created' | 'archived' | 'switched' | 'updated',
    data: { sessionId: string; changes?: { title?: string | null } },
    claim: () => Promise<boolean>,
    releaseRaw: (resetPrimary?: boolean) => void,
  ): Promise<void>;
}>({ functions: ['notifyGhostSessionEvent'] });


describe('did-session-switched primary session resolution', () => {
  it('allows ordinary sessions and Orca leads, but never workers or background sessions', () => {
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: null })).toBe(true);
    expect(isGhostSessionSwitchEligibleRow({ source: 'shared', orcaRole: 'lead' })).toBe(true);
    expect(isGhostSessionSwitchEligibleRow({ source: 'plugin', orcaRole: 'lead' })).toBe(true);
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: 'worker' })).toBe(false);
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: 'unknown' })).toBe(false);
    expect(isGhostSessionSwitchEligibleRow({ source: 'scheduler', orcaRole: null })).toBe(false);
  });

  it('keeps ordinary and lead ids, and maps a worker to its lead', async () => {
    const roles = new Map<string, string | null>([
      ['ordinary', null],
      ['lead', 'lead'],
      ['worker', 'worker'],
    ]);
    const readSession = vi.fn(async (sessionId: string) =>
      roles.has(sessionId) ? { orcaRole: roles.get(sessionId) } : null,
    );
    const resolveWorkerLead = vi.fn(async () => 'lead');

    await expect(
      resolveGhostPrimarySessionId('ordinary', readSession, resolveWorkerLead),
    ).resolves.toBe('ordinary');
    await expect(resolveGhostPrimarySessionId('lead', readSession, resolveWorkerLead)).resolves.toBe(
      'lead',
    );
    await expect(
      resolveGhostPrimarySessionId('worker', readSession, resolveWorkerLead),
    ).resolves.toBe('lead');
    expect(resolveWorkerLead).toHaveBeenCalledTimes(1);
    expect(resolveWorkerLead).toHaveBeenCalledWith('worker');
  });

  it('fails closed for missing rows, unknown roles, missing teams, and lookup failures', async () => {
    const noTeam = vi.fn(async () => null);
    await expect(
      resolveGhostPrimarySessionId('missing', async () => null, noTeam),
    ).resolves.toBeNull();
    await expect(
      resolveGhostPrimarySessionId('unknown', async () => ({ orcaRole: 'unknown' }), noTeam),
    ).resolves.toBeNull();
    await expect(
      resolveGhostPrimarySessionId('worker', async () => ({ orcaRole: 'worker' }), noTeam),
    ).resolves.toBeNull();
    await expect(
      resolveGhostPrimarySessionId(
        'worker',
        async () => {
          throw new Error('db unavailable');
        },
        noTeam,
      ),
    ).resolves.toBeNull();
  });

  it('resolves same-account remote sessions and remote workers while rejecting scoped peers and unknown leads', async () => {
    const devices = [
      {
        deviceId: 'dev-old',
        deviceName: 'Old Mac',
        sessions: [
          {
            id: 'remote-dup',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      {
        deviceId: 'dev-new',
        deviceName: 'New Mac',
        sessions: [
          {
            id: 'remote-dup',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            agentKind: 'codex',
            updatedAt: '2026-06-01T00:00:00.000Z',
          },
          {
            id: 'remote-lead',
            status: 'active',
            source: 'desktop',
            orcaRole: 'lead',
          },
          {
            id: 'remote-worker-same',
            status: 'active',
            source: 'desktop',
            orcaRole: 'worker',
            orcaLeadSessionId: 'remote-lead',
          },
          {
            id: 'remote-worker-cross',
            status: 'active',
            source: 'desktop',
            orcaRole: 'worker',
            orcaRemoteLead: {
              leadDeviceId: 'dev-local',
              leadDeviceName: 'Local Mac',
              leadSessionId: 'local-lead',
              leadTitle: 'Lead Task',
              workerLabel: 'worker-1',
            },
          },
          {
            id: 'remote-worker-orphan',
            status: 'active',
            source: 'desktop',
            orcaRole: 'worker',
          },
          {
            id: 'remote-bot',
            status: 'active',
            source: 'bot',
            orcaRole: null,
          },
        ],
      },
      {
        deviceId: sharedTaskHostPeer('task-1', 'peer-host-1'),
        deviceName: 'Shared Peer',
        sessions: [
          {
            id: 'shared-guest-session',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
          },
        ],
      },
      {
        deviceId: providerShareHostPeer('share-1', 'peer-host-2'),
        deviceName: 'Provider Share Peer',
        sessions: [
          {
            id: 'provider-share-session',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
          },
        ],
      },
    ];

    expect(findRemoteSessionSwitchRow(devices, 'remote-dup')).toBeNull();
    expect(findRemoteSessionSwitchRow(devices, 'shared-guest-session')).toBeNull();
    expect(findRemoteSessionSwitchRow(devices, 'provider-share-session')).toBeNull();

    const readRemoteSession = async (id: string) => findRemoteSessionSwitchRow(devices, id);
    const localRows = new Map<string, { orcaRole: string | null }>([
      ['local-only', { orcaRole: null }],
      ['local-worker', { orcaRole: 'worker' }],
    ]);
    const readLocalSession = async (id: string) => localRows.get(id) ?? null;
    const resolveLocalWorkerLead = vi.fn(async (id: string) => (id === 'local-worker' ? 'local-lead' : null));

    await expect(
      resolveGhostFocusPrimarySessionId('local-only', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBe('local-only');
    await expect(
      resolveGhostFocusPrimarySessionId('local-worker', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBe('local-lead');
    await expect(
      resolveGhostFocusPrimarySessionId('remote-dup', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBeNull();
    await expect(
      resolveGhostFocusPrimarySessionId('remote-lead', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBe('remote-lead');
    await expect(
      resolveGhostFocusPrimarySessionId('remote-worker-same', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBe('remote-lead');
    await expect(
      resolveGhostFocusPrimarySessionId('remote-worker-cross', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBe('local-lead');
    await expect(
      resolveGhostFocusPrimarySessionId('remote-worker-orphan', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBeNull();
    await expect(
      resolveGhostFocusPrimarySessionId('shared-guest-session', {
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBeNull();
    expect(resolveLocalWorkerLead).toHaveBeenCalledTimes(1);
    expect(resolveLocalWorkerLead).toHaveBeenCalledWith('local-worker');

    const targetLocalRows = new Map<string, { orcaRole: string | null }>([
      ['local-only', { orcaRole: null }],
      ['local-lead', { orcaRole: 'lead' }],
      ['local-worker', { orcaRole: 'worker' }],
    ]);
    const readTargetLocalSession = async (id: string) => targetLocalRows.get(id) ?? null;
    await expect(
      resolveGhostFocusPrimaryTarget('local-only', {
        readLocalSession: readTargetLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toEqual({ sessionId: 'local-only' });
    await expect(
      resolveGhostFocusPrimaryTarget('local-worker', {
        readLocalSession: readTargetLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toEqual({ sessionId: 'local-lead' });
    await expect(
      resolveGhostFocusPrimaryTarget('remote-lead', {
        readLocalSession: readTargetLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toEqual({ sessionId: 'remote-lead', deviceId: 'dev-new' });
    await expect(
      resolveGhostFocusPrimaryTarget('remote-worker-same', {
        readLocalSession: readTargetLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toEqual({ sessionId: 'remote-lead', deviceId: 'dev-new' });
    await expect(
      resolveGhostFocusPrimaryTarget('remote-worker-cross', {
        localDeviceId: () => 'dev-local',
        readLocalSession: readTargetLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toEqual({ sessionId: 'local-lead' });
    await expect(
      resolveGhostFocusPrimaryTarget('remote-worker-cross', {
        localDeviceId: () => 'dev-local',
        readLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBeNull();
    await expect(
      resolveGhostFocusPrimaryTarget('remote-dup', {
        readLocalSession: readTargetLocalSession,
        resolveLocalWorkerLead,
        readRemoteSession,
      }),
    ).resolves.toBeNull();
  });

  it('pins worker leads to their verified origin even when other devices have a newer focus or a local copy', async () => {
    const lead = { id: 'lead', orcaRole: 'lead', source: 'desktop', orcaLeadSessionId: null, activityAt: 1 };
    const entries = [
      { deviceId: 'b', entries: [lead] },
      { deviceId: 'c', entries: [{ ...lead, focusedAt: 99 }] },
    ];
    const devices = [{ deviceId: 'b', deviceName: 'B', sessions: [
      { id: 'same', orcaRole: 'worker', orcaLeadSessionId: 'lead' },
      { id: 'cross', orcaRole: 'worker', orcaRemoteLead: {
        leadDeviceId: 'c', leadSessionId: 'lead', workerLabel: 'w',
      } },
    ] }];
    const deps = {
      readLocalSession: async (id: string) => id === 'lead' ? { orcaRole: 'lead' } : null,
      localDeviceId: () => 'local',
      resolveLocalWorkerLead: async () => null,
      readRemoteSession: async (id: string, deviceId?: string) =>
        findBestRemoteSessionSwitchRow(entries, devices, id, deviceId),
    };
    await expect(resolveGhostFocusPrimaryTarget('same', deps)).resolves.toEqual({ sessionId: 'lead', deviceId: 'b' });
    await expect(resolveGhostFocusPrimaryTarget('cross', deps)).resolves.toEqual({ sessionId: 'lead', deviceId: 'c' });
    entries.pop();
    await expect(resolveGhostFocusPrimaryTarget('cross', deps)).resolves.toBeNull();
  });

  it('normalizes execution-side cross-device Workers whose orcaRole is null and fails closed when released', async () => {
    const activeLead = {
      leadDeviceId: 'dev-lead',
      leadDeviceName: 'Lead Mac',
      leadSessionId: 'lead-1',
      leadTitle: 'Lead Task',
      workerLabel: 'worker-1',
    };
    const sameIdLead = {
      leadDeviceId: 'dev-lead',
      leadDeviceName: 'Lead Mac',
      leadSessionId: 'shared-id',
      leadTitle: 'Same Id Lead',
      workerLabel: 'worker-same',
    };
    const localTargetLead = {
      leadDeviceId: 'dev-local',
      leadDeviceName: 'Local Mac',
      leadSessionId: 'local-lead',
      leadTitle: 'Local Lead',
      workerLabel: 'worker-local',
    };
    const releasedLead = { ...activeLead, releasedAt: 1_700_000_000_000 };

    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: null, orcaRemoteLead: activeLead })).toBe(false);
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: null, orcaRemoteLead: releasedLead })).toBe(false);
    expect(
      isGhostSessionSwitchEligibleRow({
        source: 'desktop',
        orcaRole: null,
        orcaLeadSessionId: 'lead-1',
        orcaLeadDeviceId: 'dev-lead',
      }),
    ).toBe(false);

    const switchIndex = [
      {
        deviceId: 'dev-lead',
        entries: [
          { id: 'lead-1', source: 'desktop', orcaRole: 'lead', orcaLeadSessionId: null, activityAt: 10 },
          { id: 'shared-id', source: 'desktop', orcaRole: 'lead', orcaLeadSessionId: null, activityAt: 10 },
        ],
      },
      {
        deviceId: 'dev-exec-index',
        entries: [
          {
            id: 'exec-worker-legacy-index',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: 'lead-1',
            orcaLeadDeviceId: 'dev-lead',
            activityAt: 20,
          },
        ],
      },
    ];
    const devices = [
      {
        deviceId: 'dev-exec',
        deviceName: 'Exec Mac',
        sessions: [
          {
            id: 'exec-worker-active',
            source: 'desktop',
            orcaRole: null,
            orcaRemoteLead: activeLead,
            updatedAt: '2026-06-01T00:00:00.000Z',
          },
          {
            id: 'shared-id',
            source: 'desktop',
            orcaRole: null,
            orcaRemoteLead: sameIdLead,
            updatedAt: '2026-06-01T00:01:00.000Z',
          },
          {
            id: 'exec-worker-to-local',
            source: 'desktop',
            orcaRole: null,
            orcaRemoteLead: localTargetLead,
            updatedAt: '2026-06-01T00:02:00.000Z',
          },
          {
            id: 'exec-worker-released',
            source: 'desktop',
            orcaRole: null,
            orcaRemoteLead: releasedLead,
            updatedAt: '2026-06-01T00:03:00.000Z',
          },
        ],
      },
    ];

    const activeRow = findBestRemoteSessionSwitchRow(switchIndex, devices, 'exec-worker-active');
    expect(activeRow).toMatchObject({
      deviceId: 'dev-exec',
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-1',
      orcaLeadDeviceId: 'dev-lead',
    });
    expect(isGhostSessionSwitchEligibleRow(activeRow!)).toBe(false);

    const releasedRow = findBestRemoteSessionSwitchRow(switchIndex, devices, 'exec-worker-released');
    expect(releasedRow).toMatchObject({
      deviceId: 'dev-exec',
      orcaRole: 'worker',
      orcaLeadSessionId: null,
    });
    expect(releasedRow?.orcaLeadDeviceId).toBeUndefined();
    expect(isGhostSessionSwitchEligibleRow(releasedRow!)).toBe(false);

    const localSessions = new Map<string, { orcaRole: string | null; orcaRemoteLead?: unknown }>([
      ['local-lead', { orcaRole: 'lead' }],
      ['local-exec-active', { orcaRole: null, orcaRemoteLead: JSON.stringify(activeLead) }],
      ['local-exec-released', { orcaRole: null, orcaRemoteLead: JSON.stringify(releasedLead) }],
    ]);
    const deps = {
      localDeviceId: () => 'dev-local',
      readLocalSession: async (id: string) => localSessions.get(id) ?? null,
      resolveLocalWorkerLead: async () => null,
      readRemoteSession: async (id: string, deviceId?: string) =>
        findBestRemoteSessionSwitchRow(switchIndex, devices, id, deviceId),
    };

    await expect(resolveGhostFocusPrimaryTarget('exec-worker-active', deps)).resolves.toEqual({
      sessionId: 'lead-1',
      deviceId: 'dev-lead',
    });
    await expect(resolveGhostFocusPrimaryTarget('exec-worker-legacy-index', deps)).resolves.toEqual({
      sessionId: 'lead-1',
      deviceId: 'dev-lead',
    });
    await expect(resolveGhostFocusPrimaryTarget('exec-worker-to-local', deps)).resolves.toEqual({
      sessionId: 'local-lead',
    });
    await expect(resolveGhostFocusPrimaryTarget('exec-worker-released', deps)).resolves.toBeNull();
    await expect(resolveGhostFocusPrimaryTarget('local-exec-active', deps)).resolves.toEqual({
      sessionId: 'lead-1',
      deviceId: 'dev-lead',
    });
    await expect(resolveGhostFocusPrimaryTarget('local-exec-released', deps)).resolves.toBeNull();

    const sameIdDeps = {
      ...deps,
      readRemoteSession: async (id: string, deviceId?: string) =>
        findBestRemoteSessionSwitchRow(
          switchIndex,
          devices,
          id,
          deviceId ?? (id === 'shared-id' ? 'dev-exec' : undefined),
        ),
    };
    await expect(resolveGhostFocusPrimaryTarget('shared-id', sameIdDeps)).resolves.toEqual({
      sessionId: 'shared-id',
      deviceId: 'dev-lead',
    });
  });

  it('resolves older remote sessions and workers from peer-verified switch-index outside truncated session-list', async () => {
    const switchIndex = [
      {
        deviceId: 'dev-archive',
        entries: [
          {
            id: 'archived-500',
            source: 'desktop',
            orcaRole: 'lead',
            orcaLeadSessionId: null,
            agentKind: 'codex',
            activityAt: Date.parse('2025-06-01T00:00:00.000Z'),
          },
          {
            id: 'archived-worker-501',
            source: 'desktop',
            orcaRole: 'worker',
            orcaLeadSessionId: 'archived-500',
            agentKind: 'cc',
            activityAt: Date.parse('2025-06-01T00:01:00.000Z'),
          },
          {
            id: 'tie-session',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: null,
            agentKind: 'codex',
            activityAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        ],
      },
      {
        deviceId: sharedTaskHostPeer('task-9', 'host-9'),
        entries: [
          {
            id: 'scoped-in-index',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: null,
            agentKind: 'cc',
            activityAt: Date.parse('2026-02-01T00:00:00.000Z'),
          },
        ],
      },
    ];
    const truncatedSessionList = [
      {
        deviceId: 'dev-archive',
        deviceName: 'Archive Mac',
        sessions: [
          {
            id: 'tie-session',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            agentKind: 'cc',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'list-only-recent',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            agentKind: 'pi',
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
        ],
      },
    ];

    expect(findBestRemoteSessionSwitchRow(switchIndex, truncatedSessionList, 'archived-500')).toEqual({
      deviceId: 'dev-archive',
      source: 'desktop',
      orcaRole: 'lead',
      orcaLeadSessionId: null,
      agentKind: 'codex',
    });
    expect(findBestRemoteSessionSwitchRow(switchIndex, truncatedSessionList, 'tie-session')).toEqual({
      deviceId: 'dev-archive',
      source: 'desktop',
      orcaRole: null,
      orcaLeadSessionId: null,
      agentKind: 'codex',
    });
    expect(findBestRemoteSessionSwitchRow(switchIndex, truncatedSessionList, 'list-only-recent')).toEqual({
      deviceId: 'dev-archive',
      source: 'desktop',
      orcaRole: null,
      orcaLeadSessionId: null,
      agentKind: 'pi',
    });
    expect(findBestRemoteSessionSwitchRow(switchIndex, truncatedSessionList, 'scoped-in-index')).toBeNull();

    const readRemoteSession = (id: string) =>
      readRemoteSessionSwitchSnapshot(
        id,
        undefined,
        async () => truncatedSessionList,
        async () => switchIndex,
      );
    await expect(
      resolveGhostFocusPrimarySessionId('archived-worker-501', {
        readLocalSession: async () => null,
        resolveLocalWorkerLead: async () => null,
        readRemoteSession,
      }),
    ).resolves.toBe('archived-500');
  });

  it('resolves duplicate remote IDs strictly by confirmed focused device and hydrates missing worker lead from same-device list', () => {
    const duplicateList = [
      {
        deviceId: 'dev-b',
        deviceName: 'Device B',
        sessions: [
          {
            id: 'dup-id',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            agentKind: 'cc',
            updatedAt: '2025-01-01T00:00:00.000Z',
          },
          {
            id: 'dup-ineligible-on-b',
            status: 'active',
            source: 'bot',
            orcaRole: null,
            updatedAt: '2025-01-01T00:00:00.000Z',
          },
          {
            id: 'worker-from-list',
            status: 'active',
            source: 'desktop',
            orcaRole: 'worker',
            orcaLeadSessionId: 'lead-on-b',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      {
        deviceId: 'dev-c',
        deviceName: 'Device C',
        sessions: [
          {
            id: 'dup-id',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            agentKind: 'codex',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'dup-ineligible-on-b',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
    ];

    expect(findBestRemoteSessionSwitchRow([], duplicateList, 'dup-id')).toBeNull();

    const switchIndexWithFocusedB = [
      {
        deviceId: 'dev-b',
        entries: [
          {
            id: 'dup-id',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: null,
            agentKind: 'cc',
            activityAt: Date.parse('2025-01-01T00:00:00.000Z'),
            focusedAt: 1000,
          },
          {
            id: 'dup-ineligible-on-b',
            source: 'bot',
            orcaRole: null,
            orcaLeadSessionId: null,
            activityAt: Date.parse('2025-01-01T00:00:00.000Z'),
            focusedAt: 1000,
          },
          {
            id: 'worker-from-list',
            source: 'desktop',
            orcaRole: 'worker',
            orcaLeadSessionId: null,
            activityAt: Date.parse('2026-01-01T00:00:00.000Z'),
            focusedAt: 1000,
          },
        ],
      },
      {
        deviceId: 'dev-c',
        entries: [
          {
            id: 'dup-id',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: null,
            agentKind: 'codex',
            activityAt: Date.parse('2026-12-01T00:00:00.000Z'),
          },
          {
            id: 'dup-ineligible-on-b',
            source: 'desktop',
            orcaRole: null,
            orcaLeadSessionId: null,
            activityAt: Date.parse('2026-12-01T00:00:00.000Z'),
          },
        ],
      },
    ];

    expect(findBestRemoteSessionSwitchRow(switchIndexWithFocusedB, duplicateList, 'dup-id')).toEqual({
      deviceId: 'dev-b',
      source: 'desktop',
      orcaRole: null,
      orcaLeadSessionId: null,
      agentKind: 'cc',
    });
    expect(
      findBestRemoteSessionSwitchRow(switchIndexWithFocusedB, duplicateList, 'dup-ineligible-on-b'),
    ).toEqual({
      deviceId: 'dev-b',
      source: 'bot',
      orcaRole: null,
      orcaLeadSessionId: null,
    });
    expect(
      findBestRemoteSessionSwitchRow(switchIndexWithFocusedB, duplicateList, 'worker-from-list'),
    ).toEqual({
      deviceId: 'dev-b',
      source: 'desktop',
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-on-b',
    });
  });

  it('evaluates remote session-switch eligibility with deviceId and no local workdir while keeping default scope local-only', async () => {
    const localRows = new Map<
      string,
      {
        source: string;
        orcaRole: string | null;
        orcaRemoteLead?: string | null;
        agentKind: string | null;
        workingDir: string | null;
      }
    >([
      ['local-ordinary', { source: 'desktop', orcaRole: null, orcaRemoteLead: null, agentKind: 'cc', workingDir: '/local/repo' }],
      ['local-bot', { source: 'bot', orcaRole: null, orcaRemoteLead: null, agentKind: 'cc', workingDir: '/local/bot' }],
      [
        'local-exec-worker',
        {
          source: 'desktop',
          orcaRole: null,
          orcaRemoteLead: JSON.stringify({
            leadDeviceId: 'dev-b',
            leadDeviceName: 'Dev B',
            leadSessionId: 'remote-lead',
            leadTitle: 'Lead',
            workerLabel: 'w1',
          }),
          agentKind: 'cc',
          workingDir: '/local/exec',
        },
      ],
    ]);
    let requestedSessionId = '';
    const dbClient = {
      drizzle: {
        select: () => ({
          from: () => ({
            where: (clause: { queryChunks?: Array<{ value?: unknown }> }) => {
              const param = clause?.queryChunks?.find(
                (chunk): chunk is { value: string } => typeof chunk === 'object' && chunk !== null && 'value' in chunk && typeof chunk.value === 'string',
              );
              requestedSessionId = param?.value ?? '';
              return {
                limit: async () => {
                  const row = localRows.get(requestedSessionId);
                  return row ? [row] : [];
                },
              };
            },
          }),
        }),
      },
    } as unknown as DbClient;
    setCurrentDbClient(dbClient, 'owner-remote-test');
    const remoteRows = new Map([
      ['remote-ok', { deviceId: 'dev-b', source: 'desktop', orcaRole: null, orcaLeadSessionId: null, agentKind: 'codex' }],
      ['remote-lead', { deviceId: 'dev-b', source: 'shared', orcaRole: 'lead', orcaLeadSessionId: null }],
      ['remote-bot', { deviceId: 'dev-b', source: 'bot', orcaRole: null, orcaLeadSessionId: null }],
      ['local-bot', { deviceId: 'dev-b', source: 'desktop', orcaRole: null, orcaLeadSessionId: null }],
    ]);
    const readRemoteSessionForSwitch = vi.fn(async (id: string) => remoteRows.get(id) ?? null);
    try {
      const host = createRuntimePluginHost({
        availableGhosts: () => [],
        getGhostRuntime: () => ({ stateOf: () => 'stopped', spawn: async () => ({ ok: true }) }),
        listGhostNotificationCandidates: async () => [],
        findGhostNotificationTarget: () => null,
        sendToGhostLogic: () => false,
        broadcastGhostWindowPush: () => {},
        ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
        getGhostOwnerPushStamp: () => undefined,
        isGhostOwnerStampCurrent: () => true,
        findGhostForInstanceId: () => null,
        modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
        readRemoteSessionForSwitch,
        log: { debug: () => {}, warn: () => {}, info: () => {} },
      });

      await expect(host.isGhostEligibleSession('local-ordinary', 'session-switch')).resolves.toEqual({
        outcome: 'eligible',
        agentKind: 'cc',
        workdir: '/local/repo',
      });
      await expect(host.isGhostEligibleSession('local-bot', 'session-switch')).resolves.toEqual({
        outcome: 'ineligible',
      });
      await expect(host.isGhostEligibleSession('local-exec-worker', 'session-switch')).resolves.toEqual({
        outcome: 'ineligible',
      });
      expect(readRemoteSessionForSwitch).not.toHaveBeenCalled();
      await expect(host.isGhostEligibleSession('local-bot', 'session-switch', 'dev-b')).resolves.toMatchObject({
        outcome: 'eligible', deviceId: 'dev-b',
      });
      await expect(host.isGhostEligibleSession('remote-lead', 'session-switch', 'dev-c')).resolves.toEqual({
        outcome: 'retry',
      });

      await expect(host.isGhostEligibleSession('remote-ok', 'session-switch')).resolves.toEqual({
        outcome: 'eligible',
        agentKind: 'codex',
        deviceId: 'dev-b',
      });
      await expect(host.isGhostEligibleSession('remote-lead', 'session-switch')).resolves.toEqual({
        outcome: 'eligible',
        agentKind: undefined,
        deviceId: 'dev-b',
      });
      await expect(host.isGhostEligibleSession('remote-bot', 'session-switch')).resolves.toEqual({
        outcome: 'ineligible',
      });
      await expect(host.isGhostEligibleSession('missing-remote', 'session-switch')).resolves.toEqual({
        outcome: 'retry',
      });
      await expect(host.isGhostEligibleSession('remote-ok', 'default')).resolves.toEqual({
        outcome: 'retry',
      });
    } finally {
      clearCurrentDbClient(dbClient);
    }
  });

  it('publishes deviceId without workdir for remote session switches and emits local-remote-local transitions', async () => {
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({ listGhostsAsync: async () => [subscriber] });
    running.add('a');
    const eligibility = new Map<string, { outcome: 'eligible'; workdir?: string; deviceId?: string }>([
      ['local-a', { outcome: 'eligible', workdir: '/local/a' }],
      ['remote-b', { outcome: 'eligible', deviceId: 'dev-b' }],
    ]);
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: async (sessionId: string) => eligibility.get(sessionId) ?? { outcome: 'retry' },
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (id) => (eligibility.has(id) ? id : null),
      (sessionId, claim, releaseRaw) => notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
    );

    tracker.note('local-a');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    tracker.note('remote-b');
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    tracker.note('local-a');
    await vi.waitFor(() => expect(sent).toHaveLength(3));

    expect(sent.map(({ payload }) => ('data' in payload ? payload.data : undefined))).toEqual([
      { sessionId: 'local-a', workdir: '/local/a' },
      { sessionId: 'remote-b', deviceId: 'dev-b' },
      { sessionId: 'local-a', workdir: '/local/a' },
    ]);
  });

  it('queues embedded desktop readiness retries during both lookup and eligibility checks', async () => {
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({ listGhostsAsync: async () => [subscriber] });
    running.add('a');
    let remoteOldReady = false;
    let finishFirstLookup!: (value: string | null) => void;
    let remoteOldLookupCount = 0;
    let remoteRetryEligible = false;
    let finishFirstEligibility!: (value: { outcome: 'eligible' | 'retry'; deviceId?: string }) => void;
    let remoteRetryEligibilityCalls = 0;
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: async (sessionId: string) => {
        if (sessionId === 'remote-old') {
          return remoteOldReady ? { outcome: 'eligible', deviceId: 'dev-b' } : { outcome: 'retry' };
        }
        if (sessionId === 'remote-retry') {
          remoteRetryEligibilityCalls += 1;
          if (remoteRetryEligibilityCalls === 1) {
            return new Promise((resolve) => {
              finishFirstEligibility = resolve;
            });
          }
          return remoteRetryEligible ? { outcome: 'eligible', deviceId: 'dev-b' } : { outcome: 'retry' };
        }
        return { outcome: 'retry' };
      },
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (id) => {
        if (id === 'remote-old') {
          remoteOldLookupCount += 1;
          if (remoteOldLookupCount === 1) {
            return new Promise<string | null>((resolve) => {
              finishFirstLookup = resolve;
            });
          }
          return remoteOldReady ? 'remote-old' : null;
        }
        return id === 'remote-retry' ? 'remote-retry' : null;
      },
      (sessionId, claim, releaseRaw) => notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
    );

    const firstLookup = tracker.note('remote-old');
    await vi.waitFor(() => expect(remoteOldLookupCount).toBe(1));
    remoteOldReady = true;
    const lookupRetry = tracker.note('remote-old');
    finishFirstLookup(null);
    await Promise.all([firstLookup, lookupRetry]);

    const firstEligibility = tracker.note('remote-retry');
    await vi.waitFor(() => expect(remoteRetryEligibilityCalls).toBe(1));
    remoteRetryEligible = true;
    const eligibilityRetry = tracker.note('remote-retry');
    finishFirstEligibility({ outcome: 'retry' });
    await Promise.all([firstEligibility, eligibilityRetry]);

    expect(sent.map(({ payload }) => ('data' in payload ? payload.data : undefined))).toEqual([
      { sessionId: 'remote-old', deviceId: 'dev-b' },
      { sessionId: 'remote-retry', deviceId: 'dev-b' },
    ]);
  });
});

describe('createGhostPrimarySessionFocusTracker', () => {
  it('deduplicates different workers that resolve to the same lead', async () => {
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(async () => 'lead', notify);

    tracker.note('worker-1');
    await vi.waitFor(() => expect(published).toEqual(['lead']));
    tracker.note('worker-2');
    await Promise.resolve();

    expect(published).toEqual(['lead']);
  });

  it('ignores a stale async resolution after focus changes', async () => {
    let resolveFirst!: (sessionId: string | null) => void;
    let resolveSecond!: (sessionId: string | null) => void;
    const first = new Promise<string | null>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<string | null>((resolve) => {
      resolveSecond = resolve;
    });
    const resolve = vi.fn((sessionId: string) => (sessionId === 'worker-1' ? first : second));
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);

    tracker.note('worker-1');
    tracker.note('worker-2');
    resolveSecond('lead-2');
    await vi.waitFor(() => expect(published).toEqual(['lead-2']));
    resolveFirst('lead-1');
    await Promise.resolve();

    expect(published).toEqual(['lead-2']);
  });

  it('claims publication at the final async boundary', async () => {
    const pending: Array<{ sessionId: string; claim: () => Promise<boolean>; releaseRaw: (resetPrimary?: boolean) => void }> = [];
    const tracker = createGhostPrimarySessionFocusTracker(async () => 'lead', (sessionId, claim, releaseRaw) => {
      pending.push({ sessionId, claim, releaseRaw });
    });

    tracker.note('worker-1');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    tracker.note('worker-2');
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    await expect(pending[0]?.claim()).resolves.toBe(false);
    await expect(pending[1]?.claim()).resolves.toBe(true);
    pending[0]?.releaseRaw(true);
    await expect(pending[1]?.claim()).resolves.toBe(false);
  });

  it('rejects a lead mapping that changes before publication', async () => {
    let currentLead = 'lead-1';
    const pending: Array<{ sessionId: string; claim: () => Promise<boolean> }> = [];
    const tracker = createGhostPrimarySessionFocusTracker(
      async () => currentLead,
      (sessionId, claim) => { pending.push({ sessionId, claim }); },
    );

    tracker.note('worker');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    currentLead = 'lead-2';

    expect(pending[0]?.sessionId).toBe('lead-1');
    await expect(pending[0]?.claim()).resolves.toBe(false);
  });

  it('allows the same unresolved focus to retry after the first lookup fails', async () => {
    let attempts = 0;
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(async () => {
      attempts += 1;
      return attempts === 1 ? null : 'lead';
    }, notify);

    tracker.note('worker');
    await vi.waitFor(() => expect(attempts).toBe(1));
    tracker.note('worker');
    await vi.waitFor(() => expect(published).toEqual(['lead']));

    expect(attempts).toBe(3);
  });

  it('preserves the published lead while a same-lead worker focus is unresolved', async () => {
    let workerBAttempts = 0;
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(async (sessionId) => {
      if (sessionId === 'worker-b') {
        workerBAttempts += 1;
        return workerBAttempts === 1 ? null : 'lead-a';
      }
      return 'lead-a';
    }, notify);

    tracker.note('worker-a');
    await vi.waitFor(() => expect(published).toEqual(['lead-a']));
    tracker.note('worker-b');
    await vi.waitFor(() => expect(workerBAttempts).toBe(1));
    tracker.note('worker-b');
    await vi.waitFor(() => expect(workerBAttempts).toBe(2));

    expect(published).toEqual(['lead-a']);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('allows the same focus to retry when the publication recheck fails', async () => {
    let attempts = 0;
    const pending: Array<{ sessionId: string; claim: () => Promise<boolean> }> = [];
    const tracker = createGhostPrimarySessionFocusTracker(
      async () => {
        attempts += 1;
        return attempts === 2 ? null : 'lead';
      },
      (sessionId, claim) => { pending.push({ sessionId, claim }); },
    );

    tracker.note('worker');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await expect(pending[0]?.claim()).resolves.toBe(false);

    tracker.note('worker');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await expect(pending[1]?.claim()).resolves.toBe(true);
    expect(attempts).toBe(4);
  });

  it('clears deduplication when focus explicitly leaves the session', async () => {
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (sessionId) => (sessionId === 'hidden-worker' ? null : 'lead'),
      notify,
    );

    tracker.note('worker');
    await vi.waitFor(() => expect(published).toHaveLength(1));
    tracker.note(null);
    tracker.note('lead');
    await vi.waitFor(() => expect(published).toHaveLength(2));
    tracker.note(null);
    tracker.note('lead');
    await vi.waitFor(() => expect(published).toHaveLength(3));

    expect(published).toEqual(['lead', 'lead', 'lead']);
  });

  it('supersedes an in-flight lookup on same-id retry and deduplicates by resolved primary', async () => {
    let finishFirst!: (sessionId: string | null) => void;
    let ready = false;
    const resolve = vi.fn(async (sessionId: string) => {
      if (resolve.mock.calls.length === 1) {
        return new Promise<string | null>((done) => {
          finishFirst = done;
        });
      }
      return ready ? sessionId : null;
    });
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);

    const first = tracker.note('remote-old');
    expect(resolve).toHaveBeenCalledTimes(1);
    ready = true;
    const second = tracker.note('remote-old');
    finishFirst(null);
    await Promise.all([first, second]);

    expect(published).toEqual(['remote-old']);
    expect(notify).toHaveBeenCalledTimes(1);

    await tracker.note('remote-old');
    expect(published).toEqual(['remote-old']);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('re-resolves same-id focus when verified remote metadata changes a worker primary to itself', async () => {
    let resolvedPrimary = 'former-lead';
    let finishInFlight!: (sessionId: string | null) => void;
    let holdInFlight = false;
    const resolve = vi.fn(async () => {
      if (holdInFlight) {
        holdInFlight = false;
        return new Promise<string | null>((done) => {
          finishInFlight = done;
        });
      }
      return resolvedPrimary;
    });
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);

    await tracker.note('archived-worker');
    expect(published).toEqual(['former-lead']);
    expect(notify).toHaveBeenCalledTimes(1);

    await tracker.note('archived-worker');
    expect(published).toEqual(['former-lead']);
    expect(notify).toHaveBeenCalledTimes(1);

    resolvedPrimary = 'archived-worker';
    await tracker.note('archived-worker');
    expect(published).toEqual(['former-lead', 'archived-worker']);
    expect(notify).toHaveBeenCalledTimes(2);

    await tracker.note(null);
    resolvedPrimary = 'former-lead';
    holdInFlight = true;
    const stale = tracker.note('archived-worker');
    resolvedPrimary = 'archived-worker';
    const fresh = tracker.note('archived-worker');
    finishInFlight('former-lead');
    await Promise.all([stale, fresh]);

    expect(published).toEqual(['former-lead', 'archived-worker', 'archived-worker']);
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it('supersedes an in-flight async releaseRaw and ignores a stale session after focus moves', async () => {
    let releaseFirstNotify!: () => void;
    let notifyAttempt = 0;
    let finishStaleLookup!: (sessionId: string | null) => void;
    const resolve = vi.fn(async (sessionId: string) => {
      if (sessionId === 'remote-stale') {
        return new Promise<string | null>((done) => {
          finishStaleLookup = done;
        });
      }
      return sessionId;
    });
    const published: string[] = [];
    const notify = vi.fn(async (
      sessionId: string,
      claim: () => Promise<boolean>,
      releaseRaw: (resetPrimary?: boolean) => void,
    ) => {
      if (sessionId === 'remote-retry') {
        notifyAttempt += 1;
        if (notifyAttempt === 1) {
          await new Promise<void>((done) => {
            releaseFirstNotify = () => {
              releaseRaw();
              done();
            };
          });
          return;
        }
      }
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);

    const first = tracker.note('remote-retry');
    await vi.waitFor(() => expect(notifyAttempt).toBe(1));
    const retry = tracker.note('remote-retry');
    releaseFirstNotify();
    await Promise.all([first, retry]);
    expect(published).toEqual(['remote-retry']);

    const stale = tracker.note('remote-stale');
    const other = tracker.note('other-session');
    finishStaleLookup('remote-stale');
    await Promise.all([stale, other]);
    expect(published).toEqual(['remote-retry', 'other-session']);
  });

  it('supersedes an aborted in-flight signal with a fresh same-id focus report', async () => {
    let finishFirst!: (sessionId: string | null) => void;
    const resolve = vi.fn(async (sessionId: string) => {
      if (resolve.mock.calls.length === 1) {
        return new Promise<string | null>((done) => {
          finishFirst = done;
        });
      }
      return sessionId;
    });
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);
    const firstController = new AbortController();
    const secondController = new AbortController();

    const first = tracker.note('remote-abort', firstController.signal);
    const second = tracker.note('remote-abort', secondController.signal);
    firstController.abort();
    finishFirst('remote-abort');
    await Promise.all([first, second]);

    expect(published).toEqual(['remote-abort']);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('deduplicates primary focus by (deviceId, sessionId) so duplicate-ID device switches still dispatch', async () => {
    let resolvedTarget: { sessionId: string; deviceId?: string } | null = {
      sessionId: 'dup-id',
      deviceId: 'dev-c',
    };
    const resolve = vi.fn(async () => resolvedTarget);
    const published: Array<{ sessionId: string; deviceId?: string }> = [];
    const notify = vi.fn(
      async (
        sessionId: string,
        claim: () => Promise<boolean>,
        _releaseRaw: (resetPrimary?: boolean) => void,
        _isCurrent: () => boolean,
        deviceId?: string,
      ) => {
        if (await claim()) published.push({ sessionId, ...(deviceId ? { deviceId } : {}) });
      },
    );
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);

    await tracker.note('dup-id');
    await tracker.note('dup-id');
    expect(published).toEqual([{ sessionId: 'dup-id', deviceId: 'dev-c' }]);
    expect(notify).toHaveBeenCalledTimes(1);

    resolvedTarget = { sessionId: 'dup-id', deviceId: 'dev-b' };
    await tracker.note('dup-id');
    await tracker.note('dup-id');
    expect(published).toEqual([
      { sessionId: 'dup-id', deviceId: 'dev-c' },
      { sessionId: 'dup-id', deviceId: 'dev-b' },
    ]);
    expect(notify).toHaveBeenCalledTimes(2);

    resolvedTarget = { sessionId: 'dup-id' };
    await tracker.note('dup-id');
    expect(published).toEqual([
      { sessionId: 'dup-id', deviceId: 'dev-c' },
      { sessionId: 'dup-id', deviceId: 'dev-b' },
      { sessionId: 'dup-id' },
    ]);
    expect(notify).toHaveBeenCalledTimes(3);
  });
});

function ghost(
  id: string,
  subscribe: { topics?: string[]; hooks?: string[] } | undefined,
  enabled = true,
): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id,
      name: `意识${id}`,
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(subscribe ? { subscribe } : {}),
    },
    dir: `/fake/${id}`,
    enabled,
    approval: { state: 'approved', revision: 'installed-v1' },
  } as InstalledGhost;
}

it.each([
  { legacy: undefined }, { legacy: [] }, { legacy: ['message'] },
  { legacy: 'invalid' }, { legacy: { message: true } },
])('delivers installed event declarations while ignoring old topic fields: $legacy', ({ legacy }) => {
  const g = ghost('reader', { topics: ['message'] });
  g.approval = { state: 'approved', revision: 'r1' };
  Object.assign(g, { approvedEventTopics: legacy });
  const { gw, sent, running } = makeGateway({ listGhosts: () => [g] });
  running.add('reader');
  gw.publish('message' as never, 'did-message-created' as never, { sessionId: 'task' });
  expect(sent).toHaveLength(1);
});

describe('indexed task content and state events', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const row = { id: 'message', role: 'assistant', createdAt: '2026-11-10T00:00:00.000Z', rowid: 4,
    content: { text: 'saved reply', images: [{ url: '/private/image.png', name: 'image.png' }],
      files: [{ path: '/private/file.txt', name: 'file.txt' }], reasoning: 'private thinking' } } as Message;
  const subscriber = (): InstalledGhost => ({ ...ghost('reader', { topics: ['message', 'task-state'] }),
    approval: { state: 'approved', revision: 'r1' } });

  it('requires both approved capabilities and sends only current composer snapshots after waking', async () => {
    const rosterEntry = (capabilities: string[]): InstalledGhost => {
      const g = ghost('composer', { topics: [GHOST_COMPOSER_STATE_TOPIC] });
      return { ...g, manifest: { ...g.manifest, schemaVersion: 3, mcpApps: { host: { capabilities } } } };
    };
    const data: GhostComposerState = { sessionId: 'first', draftText: 'first task', draftRevision: 1,
      attachments: [], runtimeConfig: { agentKind: 'codex', model: 'model-a', effort: null, fastMode: false, permissionMode: 'default' },
      contextTokens: 25 };
    let live = rosterEntry(['draft', 'context']);
    let finishWake!: () => void;
    const { gw, running, sent } = makeGateway({ findGhostForDelivery: () => live,
      wake: () => new Promise<void>(resolve => { finishWake = resolve; }) });
    const index = new GhostTaskEventIndex(), gateway = vi.fn(() => gw);
    for (const entry of [rosterEntry(['draft']), rosterEntry(['context']), { ...live, enabled: false }]) {
      index.replace([entry], owner);
      expect(index.wantsComposerSnapshot(owner)).toBe(false);
      index.publishComposerSnapshot(data, owner, () => true, gateway);
    }
    expect(gateway).not.toHaveBeenCalled();

    index.replace([live], owner);
    let current = true;
    index.publishComposerSnapshot(data, owner, () => current, gateway);
    current = false;
    const latest = { ...data, sessionId: 'second', draftText: 'second task', draftRevision: 2 };
    index.publishComposerSnapshot(latest, owner, () => true, gateway);
    running.add('composer');
    finishWake();
    await Promise.resolve();
    expect(sent.map(event => event.payload)).toEqual([expect.objectContaining({
      name: GHOST_COMPOSER_STATE_EVENT, topic: GHOST_COMPOSER_STATE_TOPIC, data: latest,
    })]);

    running.delete('composer');
    await Promise.resolve();
    await Promise.resolve();
    index.publishComposerSnapshot(latest, owner, () => true, gateway);
    live = rosterEntry(['draft']);
    running.add('composer');
    finishWake();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['message', 'did-message-created', false, 1], ['task-state', 'did-task-state-changed', false, 1],
    ['tool-execution', 'did-tool-execution', false, 2], ['message', 'did-message-created', true, 2],
    ['task-state', 'did-task-state-changed', true, 2], ['tool-execution', 'did-tool-execution', true, 2],
  ] as const)('reads the live install once per stage for %s / %s (cold=%s)', async (topic, name, cold, count) => {
    const g = ghost('reader', { topics: [topic] });
    let running = !cold;
    const lookup = vi.fn(() => g), send = vi.fn(() => true);
    const api = createSubscriptionGatewayReader({ availableGhosts: () => [g],
      listGhostNotificationCandidates: async () => [g], findGhostNotificationTarget: lookup,
      getGhostRuntime: () => ({ stateOf: () => running ? 'running' : 'stopped',
        spawn: async () => { running = true; return { ok: true }; } }),
      sendToGhostLogic: send, broadcastGhostWindowPush: vi.fn(), log: { info: vi.fn(), warn: vi.fn() } });
    api.getGhostSubscriptionGateway().publishIndexed([g], topic, name, { sessionId: 'task' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(send).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(count);
  });

  it('delivers native recovery only to the exact running install without reading receipts', async () => {
    const g = ghost('reader', { topics: ['native-recovery'] });
    let exactInstallRunning = false;
    const findGhostForDelivery = vi.fn(() => g);
    const wake = vi.fn(async () => {});
    const { gw, sent, running } = makeGateway({ findGhostForDelivery, wake,
      isRunningInstall: ghost => ghost === g && exactInstallRunning });
    const index = new GhostTaskEventIndex();
    const gateway = vi.fn(() => gw);
    const data = { sessionId: 'task', engine: 'pi' as const, nativeEvent: 'agent_settled', metadata: { aborted: false } };
    index.publishNativeRecovery(data, owner, gateway);
    expect(gateway).not.toHaveBeenCalled();
    index.replace([g], owner);
    index.publishNativeRecovery(data, owner, gateway);
    running.add('reader');
    exactInstallRunning = true;
    index.publishNativeRecovery(data, owner, gateway);
    expect(sent).toEqual([]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent.map(item => item.payload)).toMatchObject([{ name: 'did-native-recovery', data }]);
    index.publishNativeRecovery(data, owner, gateway);
    exactInstallRunning = false;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(1);
    expect(findGhostForDelivery).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'revoked'] as const)('rechecks the live install after queueing when %s', async change => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    let live = g;
    const lookup = vi.fn(() => live), send = vi.fn(() => true);
    const api = createSubscriptionGatewayReader({ availableGhosts: () => [g],
      listGhostNotificationCandidates: async () => [g], findGhostNotificationTarget: lookup,
      getGhostRuntime: () => ({ stateOf: () => 'running', spawn: async () => ({ ok: true as const }) }), sendToGhostLogic: send,
      broadcastGhostWindowPush: vi.fn(), log: { info: vi.fn(), warn: vi.fn() } });
    api.getGhostSubscriptionGateway().publishIndexed([g], 'tool-execution', 'did-tool-execution', { sessionId: 'task' });
    live = change === 'disabled' ? { ...g, enabled: false } : { ...g, approval: { state: 'legacy-unapproved' } };
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(send).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('does no tool payload work at zero subscribers, then delivers asynchronously in order', async () => {
    const index = new GhostTaskEventIndex();
    const read = vi.fn(() => ({ toolUseId: 'call', toolName: 'Read', input: { path: 'notes.txt' } }));
    const event = { type: 'tool_use', get data() { return read(); }, source: 'pi' };
    const gateway = vi.fn();
    index.replace([], owner);
    index.publishTool('task', event, owner, gateway);
    expect(read).not.toHaveBeenCalled(); expect(gateway).not.toHaveBeenCalled();
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running, deps } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    index.replace([g], owner);
    index.publishTool('task', event, owner, () => gw);
    index.publishTool('task', { type: 'tool_result', data: { toolUseIds: ['call'], content: 'done' } }, owner, () => gw);
    expect(sent).toHaveLength(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent.map(item => (item.payload as any).data.eventType)).toEqual(['tool_use', 'tool_result']);
    expect(sent[0]!.payload).toMatchObject({ topic: 'tool-execution', name: 'did-tool-execution', seq: 1,
      data: { sessionId: 'task', source: 'pi', payload: { toolUseId: 'call' } } });
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('bounds tool payloads and drops stale-install content before asynchronous delivery', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    let live = g;
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => live });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publishTool('task', { type: 'tool_result_full', data: { toolUseId: 'call', content: 'x'.repeat(1_000_000) } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(Buffer.byteLength(JSON.stringify(sent[0]!.payload))).toBeLessThan(65536);
    expect(sent[0]!.payload).toMatchObject({ data: { truncated: true } });
    sent.length = 0;
    index.publishTool('task', { type: 'tool_result', data: { content: 'old install' } }, owner, () => gw);
    live = { ...g, approval: { state: 'approved', revision: 'r2' } };
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(0);
  });

  it('uses the same 100-event queue and dropped count for a hot tool observer', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    for (let n = 0; n < 103; n++) index.publishTool('task', { type: 'tool_use', data: { toolUseId: `${n}` } }, owner, () => gw);
    expect(sent).toHaveLength(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(100);
    expect(sent[0]!.payload).toMatchObject({ seq: 4, dropped: 3 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('masks structured credential fields while retaining ordinary tool input', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g }); running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publishTool('task', { type: 'tool_use', data: { input: {
      headers: { Authorization: 'Basic c3ludGhldGljOnRlc3Q=', Cookie: 'unit_cookie=private' },
      apiKey: 'unit_api_secret', nested: { password: 'unit_password' }, timeout: 30,
    } } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    const body = JSON.stringify(sent[0]!.payload);
    for (const secret of ['c3ludGhldGljOnRlc3Q=', 'unit_cookie=private', 'unit_api_secret', 'unit_password']) expect(body).not.toContain(secret);
    expect(sent[0]!.payload).toMatchObject({ data: { payload: { input: { headers: { Authorization: '[REDACTED]' }, timeout: 30 } } } });
  });

  it('omits native and embedded media bytes without losing ordinary result text', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g }); running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publishTool('task', { type: 'tool_result_full', data: { fullText: 'preview ready',
      processMedia: [{ kind: 'image', mimeType: 'image/png', data: 'bmF0aXZlLW1lZGlh' }],
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW5saW5lLW1lZGlh' } },
        { type: 'resource', resource: { mimeType: 'image/png', blob: 'cmVzb3VyY2UtbWVkaWE=' } }, { type: 'text', text: 'kept' }],
      thumbnail: 'data:image/png;base64,dXJpLW1lZGlh',
    } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    const body = JSON.stringify(sent[0]!.payload);
    for (const media of ['bmF0aXZlLW1lZGlh', 'aW5saW5lLW1lZGlh', 'cmVzb3VyY2UtbWVkaWE=', 'dXJpLW1lZGlh']) expect(body).not.toContain(media);
    expect(sent[0]!.payload).toMatchObject({ data: { truncated: true, payload: { fullText: 'preview ready', content: [null, { resource: null }, { type: 'text', text: 'kept' }] } } });
  });

  it('delivers running, completed and running immediately in order without a timer', () => {
    const g = subscriber(), { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    for (const phase of ['running', 'completed', 'running'])
      index.publish({ kind: 'state', sessionId: 'task', state: { activity: { phase } } }, owner, () => gw);
    expect(sent.map(item => (item.payload as any).data.state.activity.phase)).toEqual(['running', 'completed', 'running']);
    expect(sent.map(item => (item.payload as any).seq)).toEqual([1, 2, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the existing 100-event cold queue and dropped marker without a timer', async () => {
    const g = subscriber();
    let finishWake!: () => void;
    const wake = vi.fn(() => new Promise<void>(resolve => { finishWake = resolve; }));
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g, wake });
    for (let n = 0; n < 103; n++) gw.publishIndexed([g], 'message', 'did-message-created', { sessionId: 'task', messageId: `${n}` });
    expect(sent).toHaveLength(0); expect(wake).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    running.add('reader'); finishWake();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(100); expect(sent[0]!.payload).toMatchObject({ seq: 4, dropped: 3 });
    gw.dropGhost('reader'); expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('delivers saved content with a usable history cursor and attachment positions (serialized=%s)', async serialized => {
    const g = subscriber() as InstalledGhost;
    const { gw, sent } = makeGateway({ findGhostForDelivery: () => g });
    const index = new GhostTaskEventIndex();
    index.replace([g], owner);
    index.publish({ kind: 'message', sessionId: 'task', message: { ...row,
      content: serialized ? JSON.stringify(row.content) : row.content } }, owner, () => gw);
    index.publish({ kind: 'state', sessionId: 'task', state: { status: 'archived' } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent.map(item => item.payload.name)).toEqual(['did-message-created', 'did-task-state-changed']);
    const payload = sent[0]!.payload;
    if (!('data' in payload)) throw new Error('expected content event');
    const data = payload.data as { content: unknown; historyCursor: string };
    expect(data.content).toEqual({ text: 'saved reply', attachments: [{ attachment_index: 0, name: 'image.png' }, { attachment_index: 1, name: 'file.txt' }] });
    expect(decodeCursor(data.historyCursor)).toEqual({ createdAt: Date.parse(row.createdAt), id: 'message', rowid: 4 });
  });

  it.each(['123', 'false', 'null', '"quoted"', '{ "answer": 42 }',
    '[1, true, {"answer":42}]', '[{"type":"record","answer":42}]',
    '{"text":"kept","answer":42}', '{"images":[],"answer":42}'])(
    'preserves ordinary JSON message content: %s', body => {
      const g = subscriber(), { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
      running.add('reader');
      const decoded = messageToCamel(messageCreateToRow('message', 'task', {
        clientId: 'json-message', role: 'assistant', content: body,
      }, Date.parse(row.createdAt)) as Parameters<typeof messageToCamel>[0]);
      const index = new GhostTaskEventIndex(); index.replace([g], owner);
      for (const content of [body, decoded.content])
        index.publish({ kind: 'message', sessionId: 'task', message: { ...row, content } }, owner, () => gw);
      expect(sent.map(item => (item.payload as { data: { content: unknown } }).data.content))
        .toEqual([body, decoded.content]);
    },
  );

  it('keeps native message blocks free of attachment paths and reasoning', () => {
    const g = subscriber(), { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publish({ kind: 'message', sessionId: 'task', message: { ...row, content: [
      { type: 'text', text: 'saved reply' }, { type: 'image', source: { url: '/private/image.png' } },
      { type: 'thinking', thinking: 'private reasoning' },
    ] } }, owner, () => gw);
    expect(sent[0]!.payload).toMatchObject({ data: { content: { text: 'saved reply' } } });
    expect(JSON.stringify(sent)).not.toContain('private');
  });

  it.each(['no-subscriber', 'invalid-install', 'undeclared', 'disabled', 'owner-change', 'removed'] as const)('does no discovery or projection after %s', scenario => {
    const index = new GhostTaskEventIndex();
    const g = subscriber() as InstalledGhost;
    if (scenario === 'invalid-install') g.approval = { state: 'legacy-unapproved' };
    if (scenario === 'undeclared') g.manifest.subscribe!.topics = ['task-state'];
    if (scenario === 'disabled') g.enabled = false;
    index.replace(scenario === 'no-subscriber' ? [] : [g], owner);
    if (scenario === 'removed') index.replace([], owner);
    const gateway = vi.fn();
    index.publish({ kind: 'message', sessionId: 'task', get message(): Message { throw new Error('must not project'); } },
      scenario === 'owner-change' ? { ...owner, ownerGeneration: 2 } : owner, gateway);
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(['owner', 'database', 'subscription'] as const)('drops a late cursor lookup after %s changes', async change => {
    let finish!: (row: { rowid: number }) => void;
    const queryOne = vi.fn(() => new Promise<{ rowid: number }>(resolve => { finish = resolve; }));
    const index = new GhostTaskEventIndex(), gateway = vi.fn();
    setCurrentDbClient({ queryOne } as unknown as DbClient, owner.dataOwnerId);
    index.replace([subscriber()], owner);
    try {
      index.publish({ kind: 'message', sessionId: 'task', message: { ...row, rowid: undefined } }, owner, gateway);
      expect(queryOne).toHaveBeenCalledOnce();
      if (change === 'owner') index.replace([subscriber()], { ...owner, ownerGeneration: 2 });
      else if (change === 'database') setCurrentDbClient({} as DbClient, 'next-owner');
      else index.replace([], owner);
      finish({ rowid: 4 });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(gateway).not.toHaveBeenCalled();
    } finally { clearCurrentDbClient(); }
  });

  it('keeps cursor lookup recipients bound to their original installation', async () => {
    let finish!: (row: { rowid: number }) => void;
    const queryOne = () => new Promise<{ rowid: number }>(resolve => { finish = resolve; });
    const original = subscriber();
    let live = original;
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => live });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([original], owner);
    setCurrentDbClient({ queryOne } as unknown as DbClient, owner.dataOwnerId);
    try {
      index.publish({ kind: 'message', sessionId: 'task', message: { ...row, rowid: undefined } }, owner, () => gw);
      live = { ...original, approval: { state: 'approved', revision: 'r2' } };
      index.replace([live], owner); finish({ rowid: 4 });
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { clearCurrentDbClient(); }
  });

  it('keeps state-only subscriptions free of action summaries and workflow text', async () => {
    const g = subscriber();
    g.manifest.subscribe!.topics = ['task-state'];
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publish({ kind: 'state', sessionId: 'task', state: { changedAtMs: 10, activity: {
      sessionId: 'task', phase: 'running', attention: false, currentActionSummary: 'private command arguments',
      workflow: { key: 'title:private', label: 'private task title' },
    } } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent[0]!.payload).toMatchObject({ data: { state: { changedAtMs: 10, activity: { sessionId: 'task', phase: 'running', attention: false } } } });
    expect(JSON.stringify(sent)).not.toContain('private');
  });

  it.each(['revision', 'uninstalled', 'revoked', 'undeclared', 'disabled'] as const)('drops buffered content when %s changes before wake completes', async change => {
    const g = subscriber() as InstalledGhost;
    let live: InstalledGhost | null = g;
    let wake!: () => void;
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => live,
      wake: () => new Promise<void>(resolve => { wake = resolve; }) });
    gw.publishIndexed([g], 'message', 'did-message-created', { sessionId: 'task', content: 'secret' });
    await new Promise<void>(resolve => setImmediate(resolve));
    live = change === 'uninstalled' ? null : { ...g,
      ...(change === 'revision' ? { approval: { state: 'approved', revision: 'r2' } } : {}),
      ...(change === 'revoked' ? { approval: { state: 'legacy-unapproved' } as const } : {}),
      ...(change === 'undeclared' ? { manifest: { ...g.manifest, subscribe: { topics: ['task-state'] } } as InstalledGhost['manifest'] } : {}),
      ...(change === 'disabled' ? { enabled: false } : {}),
    };
    running.add('reader'); wake();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toEqual([]);
  });
});

function makeGateway(overrides: Partial<GhostSubscriptionGatewayDeps> = {}) {
  const sent: Array<{ ghostId: string; payload: GhostPipeEventPush }> = [];
  const running = new Set<string>();
  let hookSeq = 0;
  const deps: GhostSubscriptionGatewayDeps = {
    listGhosts: () => [ghost('a', { topics: ['turn'] })],
    isRunning: (id) => running.has(id),
    wake: vi.fn(async (g: InstalledGhost) => {
      running.add(installedGhostStoragePart(g));
    }),
    sendToGhost: (ghostId, payload) => {
      sent.push({ ghostId, payload });
    },
    now: () => 1_000,
    newHookId: () => `hook-${++hookSeq}`,
    resolveMessageHookContext: () => ({}),
    ...overrides,
  };
  return { gw: new GhostSubscriptionGateway(deps), sent, running, deps };
}

describe('subscriptionGateway owner boundary', () => {
  it('drops buffered events when the owner changes during wake', async () => {
    let releaseWake!: () => void;
    let ownerValid = true;
    const onInvalidated = vi.fn();
    const wake = vi.fn(() => new Promise<void>((resolve) => { releaseWake = resolve; }));
    const { gw, sent } = makeGateway({
      listGhosts: () => [ghost('a', { topics: ['activity'] })],
      wake,
      ownerScope: {
        capture: () => ({ ownerId: 'owner-a', generation: 1 }),
        isCurrent: () => ownerValid,
        isStable: () => ownerValid,
        onInvalidated,
      },
    });

    gw.publish('activity', 'did-thinking-start', { sessionId: 's1', blockId: 'b1' });
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    ownerValid = false;
    releaseWake();

    await vi.waitFor(() => expect(onInvalidated).toHaveBeenCalledWith('a'));
    expect(sent).toHaveLength(0);
  });
});

const TURN_DATA = { sessionId: 's1', agent: 'claude-code' };

describe('asynchronous notification discovery', () => {
  it.each(['created', 'archived', 'switched', 'updated'] as const)('scans once per %s event without filesystem watchers', async (kind) => {
    const watch = vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('watch unavailable'); });
    const subscriber = ghost('a', { topics: ['session'] });
    const scan = vi.fn(async () => [subscriber]);
    const index = new GhostNotificationIndex({ roots: () => [process.cwd()], scan });
    try {
      const { gw, sent, running } = makeGateway({ listGhostsAsync: () => index.read() });
      running.add('a');
      const { notifyGhostSessionEvent } = createSessionNotification({
        ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
        getGhostSubscriptionGateway: () => gw,
        isGhostEligibleSession: async () => ({ outcome: 'eligible' }),
      });
      notifyGhostSessionEvent(kind, { sessionId: 'A' }, async () => true, () => {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(watch).toHaveBeenCalled();
      expect(sent).toHaveLength(1);
      expect(scan).toHaveBeenCalledTimes(1);
      notifyGhostSessionEvent(kind, { sessionId: 'B' }, async () => true, () => {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(2);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      index.dispose();
      watch.mockRestore();
    }
  });

  it('publishes did-session-updated with the changed fields and the resolved workdir', async () => {
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({ listGhosts: () => [subscriber] });
    running.add('a');
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: async () => ({ outcome: 'eligible', workdir: '/work' }),
    });
    notifyGhostSessionEvent('updated', { sessionId: 'A', changes: { title: 'New' } }, async () => true, () => {});
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({
      topic: 'session', name: 'did-session-updated', data: { sessionId: 'A', workdir: '/work', changes: { title: 'New' } },
    });
  });

  it.each([false, true])('recovers after discovery fails (retry same focus: %s)', async (retrySameFocus) => {
    let failDiscovery = false;
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: async () => {
        if (failDiscovery) throw new Error('receipt root temporarily unreadable');
        return [subscriber];
      },
    });
    running.add('a');
    const eligible = vi.fn(async () => ({ outcome: 'eligible' }));
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: eligible,
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (id) => id,
      (sessionId, claim, releaseRaw) => notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
    );
    tracker.note('A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    failDiscovery = true;
    tracker.note('B');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(1);
    expect(eligible).toHaveBeenCalledTimes(1);

    failDiscovery = false;
    if (retrySameFocus) {
      tracker.note('B');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(2);
    }
    tracker.note('A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent.map(({ payload }) => 'data' in payload ? payload.data : undefined)).toEqual(
      (retrySameFocus ? ['A', 'B', 'A'] : ['A', 'A']).map(sessionId => ({ sessionId })),
    );
  });

  it('advances focus without subscribers so re-enabling does not suppress a return', async () => {
    let enabled = true;
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: async () => enabled ? [subscriber] : [],
    });
    running.add('a');
    const eligible = vi.fn(async () => ({ outcome: 'eligible' }));
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: eligible,
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (id) => id,
      (sessionId, claim, releaseRaw) => notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
    );
    tracker.note('A');
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    enabled = false;
    tracker.note('B');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eligible).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);

    enabled = true;
    tracker.note('A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent.map(({ payload }) => 'data' in payload ? payload.data : undefined)).toEqual([
      { sessionId: 'A' }, { sessionId: 'A' },
    ]);
    expect(eligible).toHaveBeenCalledTimes(2);
  });

  it('preflights the requested topic without waking unrelated or disabled plugins', async () => {
    const { gw, deps } = makeGateway({ listGhostsAsync: async () => [
      ghost('idle', { topics: ['session'] }), ghost('off', { topics: ['turn'] }, false),
      ghost('hooks', { hooks: ['will-user-message'] }),
    ] });
    await expect(gw.preparePublish('session')).resolves.toEqual(expect.any(Function));
    await expect(gw.preparePublish('turn')).resolves.toBeNull();
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it.each(['approval', 'disabled', 'topic', 'owner'] as const)('rechecks %s after preparing an event', async (change) => {
    let owner = 1;
    const candidate = { ...ghost('a', { topics: ['session'] }), approval: { state: 'approved' as const, revision: 'old' } };
    let live = candidate;
    const { gw, sent, running, deps } = makeGateway({
      listGhostsAsync: async () => [candidate],
      findGhostForDelivery: () => live,
      ownerScope: { capture: () => owner, isCurrent: stamp => stamp === owner, isStable: () => true },
    });
    running.add('a');
    const publish = await gw.preparePublish('session');
    expect(publish).not.toBeNull();
    if (change === 'approval') live = { ...candidate, approval: { state: 'approved', revision: 'new' } };
    if (change === 'disabled') live = { ...candidate, enabled: false };
    if (change === 'topic') live = { ...candidate, manifest: { ...candidate.manifest, subscribe: { topics: ['turn'] } } };
    if (change === 'owner') owner++;
    publish?.('did-session-switched', { sessionId: 'A' });
    expect(sent).toHaveLength(0);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('rejects an indexed subscriber after its approval was replaced without refreshing the index', async () => {
    const candidate = { ...ghost('a', { topics: ['turn'] }), approval: { state: 'approved' as const, revision: 'old' } };
    const { gw, sent, deps } = makeGateway({
      listGhostsAsync: async () => [candidate],
      findGhostForDelivery: () => ({ ...candidate, approval: { state: 'approved', revision: 'new' } }),
    });
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([]);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('shares an in-flight scan, delivers in order and refreshes the next burst', async () => {
    let resolve!: (ghosts: InstalledGhost[]) => void;
    const pending = new Promise<InstalledGhost[]>((done) => { resolve = done; });
    const listGhosts = vi.fn(() => { throw new Error('synchronous scan'); });
    const listGhostsAsync = vi.fn(() => pending);
    const subscriber = ghost('a', { topics: ['turn'] });
    const { gw, sent, running } = makeGateway({ listGhosts, listGhostsAsync });
    running.add('a');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.publish('turn', 'did-turn-end', { ...TURN_DATA, durationMs: 5, endReason: 'completed' });
    expect(sent).toEqual([]);
    expect(listGhostsAsync).toHaveBeenCalledOnce();
    resolve([subscriber]);
    await vi.waitFor(() => expect(sent.map(({ payload }) => payload.name)).toEqual(['did-turn-start', 'did-turn-end']));
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(listGhostsAsync).toHaveBeenCalledTimes(2);
    expect(listGhosts).not.toHaveBeenCalled();
  });

  it('starts fresh discovery after owner changes while an old scan is pending', async () => {
    let owner = 1;
    const releases: Array<(ghosts: InstalledGhost[]) => void> = [];
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: () => new Promise((resolve) => { releases.push(resolve); }),
      ownerScope: { capture: () => owner, isCurrent: (stamp) => stamp === owner, isStable: () => true },
    });
    running.add('a');
    gw.publish('turn', 'did-turn-start', { ...TURN_DATA, sessionId: 'old' });
    owner++;
    gw.publish('turn', 'did-turn-start', { ...TURN_DATA, sessionId: 'new' });
    expect(releases).toHaveLength(2);
    releases[0]!([ghost('a', { topics: ['turn'] })]);
    releases[1]!([ghost('a', { topics: ['turn'] })]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.payload).toMatchObject({ data: { sessionId: 'new' } });
  });

  it('does not deliver when the subscriber was disabled during discovery', async () => {
    const subscriber = ghost('a', { topics: ['turn'] });
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: async () => [subscriber],
      findGhostForDelivery: () => ({ ...subscriber, enabled: false }),
    });
    running.add('a');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([]);
  });
});

describe('did- 旁听扇出', () => {
  it('does not deliver an old buffered event after its physical key has been reused', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { gw, sent, running } = makeGateway({ wake: () => pending });
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.dropGhost('a');
    running.add('a');
    release();
    await pending;
    await Promise.resolve();
    expect(sent).toHaveLength(0);
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    expect(sent).toHaveLength(1);
    expect((sent[0]!.payload as { seq: number }).seq).toBe(1);
  });
  it('isolates same-name subscriber queues and never sends organization events to root', () => {
    const root = ghost('helper', undefined);
    const organization = { ...ghost('helper', { topics: ['turn'] }), namespace: 'acme', dir: '/fake/_ns/acme/helper' };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [root, organization] });
    running.add('helper');
    running.add('_ns__acme__helper');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    expect(sent.map((event) => event.ghostId)).toEqual(['_ns__acme__helper']);
    root.manifest.subscribe = { topics: ['turn'] };
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    expect(sent.map((event) => [event.ghostId, (event.payload as { seq: number }).seq])).toEqual([
      ['_ns__acme__helper', 1], ['helper', 1], ['_ns__acme__helper', 2],
    ]);
  });

  it('只投声明了该 topic 的启用意识;seq 单调', async () => {
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [
        ghost('a', { topics: ['turn'] }),
        ghost('b', { topics: ['session'] }),
        ghost('c', { topics: ['turn'] }, false),
        ghost('d', undefined),
      ],
    });
    running.add('a');
    running.add('b');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.publish('turn', 'did-turn-end', { ...TURN_DATA, durationMs: 5, endReason: 'completed' });
    gw.publish('activity', 'did-thinking-start', { sessionId: 's1', blockId: 'ignored' });
    expect(sent.map((s) => s.ghostId)).toEqual(['a', 'a']);
    expect(sent.map((s) => (s.payload as { seq: number }).seq)).toEqual([1, 2]);
  });

  it('activity topic 复用同一扇出/seq/buffer/wake 管道', async () => {
    const { gw, sent, running, deps } = makeGateway({
      listGhosts: () => [ghost('a', { topics: ['activity'] })],
    });
    gw.publish('activity', 'did-thinking-start', { sessionId: 's1', blockId: 'b1' });
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(deps.wake).toHaveBeenCalledOnce();
    expect(sent[0]?.payload).toMatchObject({
      topic: 'activity',
      name: 'did-thinking-start',
      seq: 1,
      data: { sessionId: 's1', blockId: 'b1' },
    });
    running.add('a');
    gw.publish('activity', 'did-thinking-end', { sessionId: 's1', blockId: 'b1' });
    expect(sent[1]?.payload).toMatchObject({ topic: 'activity', seq: 2 });
  });

  it('熄灯缓冲:事件触发唤醒,醒后按序补投', async () => {
    const { gw, sent, deps } = makeGateway();
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.publish('turn', 'did-turn-end', { ...TURN_DATA, durationMs: 5, endReason: 'completed' });
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(sent.map((s) => (s.payload as { name: string }).name)).toEqual([
      'did-turn-start',
      'did-turn-end',
    ]);
  });

  it('补投首次唤醒 flush 期间新入队的终止事件', async () => {
    const delivered: GhostPipeEventPush[] = [];
    let gateway!: GhostSubscriptionGateway;
    const created = makeGateway({
      sendToGhost: (_ghostId, payload) => {
        delivered.push(payload);
        if ((payload as { name?: string }).name === 'did-turn-start') {
          queueMicrotask(() => {
            gateway.publish('turn', 'did-turn-end', {
              ...TURN_DATA,
              durationMs: 5,
              endReason: 'completed',
            });
          });
        }
      },
    });
    gateway = created.gw;

    gateway.publish('turn', 'did-turn-start', TURN_DATA);

    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered.map((payload) => (payload as { name: string }).name)).toEqual([
      'did-turn-start',
      'did-turn-end',
    ]);
  });

  it('缓冲溢出丢最旧,dropped 计数随补投首条带出', async () => {
    const running = new Set<string>();
    const wake = vi.fn(async () => {});
    const { gw, sent } = makeGateway({ wake, isRunning: (id) => running.has(id) });
    for (let i = 0; i < GHOST_SUB_QUEUE_MAX + 3; i++) {
      gw.publish('turn', 'did-turn-start', TURN_DATA);
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(0);
    running.add('a');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await vi.waitFor(() => expect(sent).toHaveLength(GHOST_SUB_QUEUE_MAX));
    expect((sent[0].payload as { dropped?: number }).dropped).toBe(4);
    expect((sent[1].payload as { dropped?: number }).dropped).toBeUndefined();
    const seqs = sent.map((s) => (s.payload as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });
});

describe('GhostActivityTracker', () => {
  const aid = (upstreamId: string) => ghostActivityId('s1', upstreamId);

  it('按 thinking blockId 边界只发元数据,不发正文', () => {
    const events: Array<{ name: string; data: unknown }> = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: { activity: (name, data) => events.push({ name, data }) },
    });
    tracker.beginTurn();
    tracker.handleEvent({ type: 'thinking', data: { stage: 'start', blockId: 'b1' } });
    tracker.handleEvent({ type: 'thinking', data: { stage: 'delta', blockId: 'b1', text: 'secret reasoning' } });
    tracker.handleEvent({ type: 'thinking', data: { stage: 'final', blockId: 'b1', text: 'secret reasoning' } });
    tracker.handleEvent({ type: 'thinking', data: { stage: 'final', blockId: 'b1', text: 'duplicate' } });
    expect(events).toEqual([
      { name: 'did-thinking-start', data: { sessionId: 's1', blockId: aid('b1') } },
      { name: 'did-thinking-end', data: { sessionId: 's1', blockId: aid('b1') } },
    ]);
    expect(events.some((event) => JSON.stringify(event).includes('secret reasoning'))).toBe(false);
    expect(events.some((event) => JSON.stringify(event).includes('"b1"'))).toBe(false);
  });

  it('approval 与 user-input 生命周期分别映射, finishAll 给所有在场请求兜底结束', () => {
    const names: string[] = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: { activity: (name) => names.push(name) },
    });
    tracker.beginTurn();
    tracker.startInteraction('permission', 'p1');
    tracker.startInteraction('plan_review', 'p2');
    tracker.startInteraction('ask_user_question', 'q1');
    expect(names).toEqual([
      'did-approval-start',
      'did-approval-start',
      'did-user-input-start',
    ]);
    tracker.finishTurn();
    expect(names).toHaveLength(3);
    tracker.finishAll();
    expect(names.slice(3)).toEqual([
      'did-approval-end',
      'did-approval-end',
      'did-user-input-end',
    ]);
  });

  it('codex 计划审批在回合终态之后开始也能完整配对', () => {
    const events: Array<{ name: string; requestId: unknown }> = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: {
        activity: (name, data) =>
          events.push({ name, requestId: (data as { requestId?: unknown }).requestId }),
      },
    });
    tracker.beginTurn();
    tracker.finishTurn();
    tracker.startInteraction('plan_review', 'plan-1');
    expect(events).toEqual([{ name: 'did-approval-start', requestId: aid('plan-1') }]);
    tracker.beginTurn();
    expect(events).toHaveLength(1);
    tracker.endInteraction('plan_review', 'plan-1');
    expect(events).toEqual([
      { name: 'did-approval-start', requestId: aid('plan-1') },
      { name: 'did-approval-end', requestId: aid('plan-1') },
    ]);
  });

  it('并发审批按 requestId 各自配对:先结束的不抹掉仍在等的', () => {
    const events: Array<{ name: string; requestId: unknown }> = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: {
        activity: (name, data) =>
          events.push({ name, requestId: (data as { requestId?: unknown }).requestId }),
      },
    });
    tracker.beginTurn();
    tracker.startInteraction('permission', 'a');
    tracker.startInteraction('permission', 'b');
    tracker.startInteraction('permission', 'b');
    tracker.endInteraction('permission', 'b');
    expect(events).toEqual([
      { name: 'did-approval-start', requestId: aid('a') },
      { name: 'did-approval-start', requestId: aid('b') },
      { name: 'did-approval-end', requestId: aid('b') },
    ]);
    tracker.endInteraction('permission', 'b');
    tracker.endInteraction('permission', 'a');
    expect(events).toEqual([
      { name: 'did-approval-start', requestId: aid('a') },
      { name: 'did-approval-start', requestId: aid('b') },
      { name: 'did-approval-end', requestId: aid('b') },
      { name: 'did-approval-end', requestId: aid('a') },
    ]);
    tracker.finishTurn();
    expect(events).toHaveLength(4);
  });
});

describe('will- 拦截', () => {
  it.each(['will-user-message', 'will-assistant-message'] as const)('wakes and routes %s only to its selected organization instance', async (hook) => {
    const root = ghost('helper', undefined);
    const org = { ...ghost('helper', { hooks: [hook] }), namespace: 'acme', dir: '/fake/_ns/acme/helper' };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [root, org] });
    const screening = hook === 'will-user-message'
      ? gw.screenUserMessage({ sessionId: 's', text: 'input' })
      : gw.screenAssistantMessage({ sessionId: 's', text: 'input' });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(running).toEqual(new Set(['_ns__acme__helper']));
    expect(sent[0]!.ghostId).toBe('_ns__acme__helper');
    const hookId = (sent[0]!.payload as unknown as { hookId: string }).hookId;
    gw.handleVerdict('helper', { type: 'event-verdict', hookId, action: 'rewrite', text: 'wrong instance' });
    gw.handleVerdict('_ns__acme__helper', { type: 'event-verdict', hookId, action: 'rewrite', text: 'organization' });
    expect(await screening).toMatchObject({ action: 'rewrite', ghostId: '_ns__acme__helper', text: 'organization' });
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const HOOK_GHOSTS = [
    ghost('h1', { hooks: ['will-user-message'] }),
    ghost('h2', { hooks: ['will-user-message'] }),
  ];

  it('串行短路:h1 block 即返回,h2 不被询问;reason 截断 200', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => HOOK_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: '敏感话' });
    expect(sent).toHaveLength(1);
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId,
      action: 'block',
      reason: 'x'.repeat(500),
    });
    const r = await p;
    expect(r).toMatchObject({ action: 'block', ghostId: 'h1', ghostName: '意识h1' });
    if (r.action === 'block') expect(r.reason).toHaveLength(200);
    expect(sent).toHaveLength(1);
  });

  it('allow 继续问下一个;全 allow 放行', async () => {
    const context = { model: 'gpt-5.6' };
    const { gw, sent, running } = makeGateway({
      listGhosts: () => HOOK_GHOSTS,
      resolveMessageHookContext: () => context,
    });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    expect(sent[0]?.payload).toMatchObject({ name: 'will-user-message', data: context });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const secondData = (sent[1]?.payload as { data: Record<string, unknown> }).data;
    expect(secondData).toEqual({ sessionId: 's1', text: 'hi', model: 'gpt-5.6' });
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('rewrite:改写正文放行,返回改写版 + 署名', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [HOOK_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: '原始问题' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: '优化后的问题',
    });
    expect(await p).toEqual({
      action: 'rewrite',
      ghostId: 'h1',
      ghostName: '意识h1',
      text: '优化后的问题',
    });
  });

  it('链式变换:前一个 rewrite 的输出是后一个的输入;末个署名生效', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => HOOK_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'a' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'ab',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect((sent[1].payload as { data: { text: string } }).data.text).toBe('ab');
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'abc',
    });
    expect(await p).toEqual({ action: 'rewrite', ghostId: 'h2', ghostName: '意识h2', text: 'abc' });
  });

  it('rewrite 后遇 block:block 短路,不再当改写', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => HOOK_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'x' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'x-opt',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'block',
      reason: '不行',
    });
    expect(await p).toMatchObject({ action: 'block', ghostId: 'h2' });
  });

  it('空改写 / 改写等于原文:忽略,按 allow', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [HOOK_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: '原文' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: '   ',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('超时 fail-open;连续 3 次熔断降级且不再询问', async () => {
    const fused: string[] = [];
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      onHookFused: (g) => fused.push(g.manifest.id),
    });
    running.add('h1');
    for (let i = 0; i < 3; i++) {
      const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
      await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS + 10);
      expect(await p).toEqual({ action: 'allow' });
    }
    expect(fused).toEqual(['h1']);
    expect(sent).toHaveLength(3);
    expect(await gw.screenUserMessage({ sessionId: 's1', text: 'hi' })).toEqual({
      action: 'allow',
    });
    expect(sent).toHaveLength(3);
  });

  it('无匹配钩子时不读取上下文', async () => {
    const resolveMessageHookContext = vi.fn(() => ({ model: 'gpt-5.6' }));
    const { gw } = makeGateway({ listGhosts: () => [], resolveMessageHookContext });
    expect(await gw.screenUserMessage({ sessionId: 's1', text: 'hi' })).toEqual({ action: 'allow' });
    expect(resolveMessageHookContext).not.toHaveBeenCalled();
  });

  it('同轮插话使用运行中会话的模型快照', async () => {
    const resolveMessageHookContext = vi.fn(() => ({ model: 'next-model' }));
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      resolveMessageHookContext,
    });
    running.add('h1');
    const p = withGhostUserHookModel('live-model', () =>
      gw.screenUserMessage({ sessionId: 's1', text: 'steer' }),
    );
    expect(sent[0]?.payload).toMatchObject({ data: { model: 'live-model' } });
    expect(resolveMessageHookContext).not.toHaveBeenCalled();
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('排队轮次使用入队时捕获的模型', () => {
    expect(resolveGhostUserHookModel(false, 'new-selection', 'queued-model')).toBe('queued-model');
    expect(resolveGhostUserHookModel(true, 'live-model', 'queued-model')).toBe('live-model');
  });

  it('verdict 归属校验:冒名/未知 hookId 静默丢;迟到 verdict 无副作用', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [HOOK_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('h2', { type: 'event-verdict', hookId, action: 'block' });
    gw.handleVerdict('h1', { type: 'event-verdict', hookId: 'nope', action: 'block' });
    gw.handleVerdict('h1', { type: 'event-verdict', hookId, action: 'allow' });
    expect(await p).toEqual({ action: 'allow' });
    gw.handleVerdict('h1', { type: 'event-verdict', hookId, action: 'block' });
  });

  it('wake 挂死(load 永不完成):超时后终止投递续体,不卡发送', async () => {
    const { gw, sent } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      isRunning: () => false,
      wake: vi.fn(() => new Promise<never>(() => {})),
    });
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS + 10);
    expect(await p).toEqual({ action: 'allow' });
    expect(sent).toEqual([]);
  });

  it('入口钩子的唤醒与裁决共享同一个整体超时', async () => {
    let finishWake!: () => void;
    const wake = vi.fn(() => new Promise<void>((resolve) => {
      finishWake = resolve;
    }));
    const { gw, sent } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      isRunning: () => false,
      wake,
    });
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS - 100);
    finishWake();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toEqual({ action: 'allow' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'block',
    });
  });

  it('上下文读取挂死:无上下文投递后仍受整体超时约束', async () => {
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      resolveMessageHookContext: () => new Promise<never>(() => {}),
    });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS / 2);
    expect((sent[0].payload as { data: unknown }).data).toEqual({ sessionId: 's1', text: 'hi' });
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS / 2 + 1);
    expect(await p).toEqual({ action: 'allow' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId,
      action: 'block',
    });
  });

  it('投递失败计入熔断并放行;成功裁决清零失败计数', async () => {
    let failNext = true;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      sendToGhost: (ghostId, payload) => {
        if (failNext) throw new Error('pipe down');
        sent.push({ ghostId, payload });
      },
    });
    running.add('h1');
    expect(await gw.screenUserMessage({ sessionId: 's1', text: 'hi' })).toEqual({
      action: 'allow',
    });
    failNext = false;
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });
});

describe('will-assistant-message 出口钩子拦截(screenAssistantMessage)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const OUT_GHOSTS = [
    ghost('h1', { hooks: ['will-assistant-message'] }),
    ghost('h2', { hooks: ['will-assistant-message'] }),
  ];

  it('使用本轮模型快照而不是下一轮选择', async () => {
    const resolveMessageHookContext = vi.fn(() => ({ model: 'next-model' }));
    const { gw, sent, running } = makeGateway({
      listGhosts: () => OUT_GHOSTS,
      resolveMessageHookContext,
    });
    running.add('h1').add('h2');
    const p = withGhostAssistantHookModel(Promise.resolve('claude-opus-5'), () =>
      gw.screenAssistantMessage({ sessionId: 's1', text: 'AI 回复' }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.payload).toMatchObject({ data: { model: 'claude-opus-5' } });
    expect(resolveMessageHookContext).not.toHaveBeenCalled();
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
    expect((sent[0].payload as { name: string }).name).toBe('will-assistant-message');
  });

  it('出口钩子按自身预算等待较慢的本轮模型快照', async () => {
    let resolveModel!: (model: string) => void;
    const model = new Promise<string>((resolve) => {
      resolveModel = resolve;
    });
    const { gw, sent, running } = makeGateway({ listGhosts: () => [OUT_GHOSTS[0]] });
    running.add('h1');
    const p = withGhostAssistantHookModel(model, () =>
      gw.screenAssistantMessage({ sessionId: 's1', text: 'AI 回复' }),
    );

    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS);
    expect(sent).toHaveLength(0);
    resolveModel('claude-opus-5');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.payload).toMatchObject({ data: { model: 'claude-opus-5' } });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('rewrite 链式叠加:h2 看到 h1 改写后的文本,末个署名', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => OUT_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: 'a' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'ab',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect((sent[1].payload as { data: { text: string } }).data.text).toBe('ab');
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'abc',
    });
    expect(await p).toEqual({ action: 'rewrite', ghostId: 'h2', ghostName: '意识h2', text: 'abc' });
  });

  it('render 最后一个胜出;text 带出链式 rewrite 后的权威正文', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => OUT_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: '原文' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: '润色版',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'render',
      html: '<div>卡片</div>',
      height: 180,
    });
    const r = await p;
    expect(r).toEqual({
      action: 'render',
      ghostId: 'h2',
      ghostName: '意识h2',
      html: '<div>卡片</div>',
      height: 180,
      text: '润色版',
    });
  });

  it('block 对出口钩子非法 → 略过按 allow(不短路)', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => OUT_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: 'x' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'block',
      reason: '试图拦截',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('空 render / 空 rewrite 被忽略', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [OUT_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: '原文' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'render',
      html: '   ',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('超时 fail-open 用 5 分钟窗口(入口 3s 不会误触发)', async () => {
    const { gw, running } = makeGateway({ listGhosts: () => [OUT_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS + 10);
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(GHOST_ASSISTANT_HOOK_TIMEOUT_MS);
    expect(await p).toEqual({ action: 'allow' });
  });
});

describe('isGhostEligibleSessionRow(订阅投递资格行级判定)', () => {
  it('desktop / shared 主会话放行;IM / 自动化 / orca 排除', () => {
    expect(isGhostEligibleSessionRow({ source: 'desktop', orcaRole: null })).toBe(true);
    expect(isGhostEligibleSessionRow({ source: 'shared', orcaRole: null })).toBe(true);
    expect(isGhostEligibleSessionRow({ source: 'desktop', orcaRole: undefined })).toBe(true);
    for (const source of ['feishu', 'slack', 'discord', 'scheduler', 'learn']) {
      expect(isGhostEligibleSessionRow({ source, orcaRole: null }), source).toBe(false);
    }
    expect(isGhostEligibleSessionRow({ source: 'desktop', orcaRole: 'lead' })).toBe(false);
    expect(isGhostEligibleSessionRow({ source: 'shared', orcaRole: 'worker' })).toBe(false);
  });
});

describe('createGhostSessionFocusTracker(did-session-switched 去重)', () => {
  it('真变化才发;连续同 id 不重发', () => {
    const notify = vi.fn();
    const tracker = createGhostSessionFocusTracker(notify);
    tracker.note('s1');
    tracker.note('s1');
    tracker.note('s2');
    expect(notify.mock.calls).toEqual([['s1'], ['s2']]);
  });

  it('切去非会话页(null)只清位不发;切走再切回算新切换照发', () => {
    const notify = vi.fn();
    const tracker = createGhostSessionFocusTracker(notify);
    tracker.note(null);
    tracker.note('s1');
    tracker.note(null);
    tracker.note(null);
    tracker.note('s1');
    expect(notify.mock.calls).toEqual([['s1'], ['s1']]);
  });
});

describe('GhostTurnTranslator(status/done/error → did-turn-*)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTranslator(nowRef: { t: number }) {
    const starts: unknown[] = [];
    const ends: unknown[] = [];
    const tr = new GhostTurnTranslator({
      sessionId: 's1',
      agent: 'claude-code',
      model: 'opus',
      now: () => nowRef.t,
      graceMs: 500,
      sink: {
        turnStart: (d) => starts.push(d),
        turnEnd: (d) => ends.push(d),
      },
    });
    return { tr, starts, ends };
  }

  it('真实事件序(status false 先于 done):正常完成不误报 interrupted,usage 保住', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(starts).toEqual([{ sessionId: 's1', agent: 'claude-code', model: 'opus' }]);
    nowRef.t = 2_600;
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    expect(ends).toHaveLength(0);
    nowRef.t = 2_610;
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 } },
    });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 2_500,
        endReason: 'completed',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 },
      },
    ]);
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  it('终态 error 后随 done:挂起合并,单条 turnEnd(error)且 requests 保住(Codex 失败回合形态)', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 2_600;
    tr.handleEvent({ type: 'error', data: { isTerminal: true } });
    expect(ends).toHaveLength(0);
    nowRef.t = 2_610;
    tr.handleEvent({
      type: 'done',
      data: {
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          segments: [{ id: 'seg1', model: 'm', inputTokens: 3, outputTokens: 2 }],
        },
      },
    });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 2_500,
        endReason: 'error',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          requests: [{ model: 'm', inputTokens: 3, outputTokens: 2 }],
        },
      },
    ]);
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  it('Pi 结算双快照：error 与 done 带同一份 usage 时只计一次，不重复求和不重复行（Codex P2）', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 2_600;
    const settleSnapshot = {
      input_tokens: 100,
      output_tokens: 50,
      segments: [
        { id: 'seg1', model: 'm', inputTokens: 60, outputTokens: 30 },
        { id: 'seg2', model: 'm', inputTokens: 40, outputTokens: 20 },
      ],
    };
    tr.handleEvent({ type: 'error', data: { isTerminal: true, usage: settleSnapshot } });
    nowRef.t = 2_610;
    tr.handleEvent({ type: 'done', data: { usage: settleSnapshot } });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 2_500,
        endReason: 'error',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          requests: [
            { model: 'm', inputTokens: 60, outputTokens: 30 },
            { model: 'm', inputTokens: 40, outputTokens: 20 },
          ],
        },
      },
    ]);
  });

  it('挂起 error 后随无用量的 done：保留 error 自带用量，不丢快照', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 2_600;
    tr.handleEvent({
      type: 'error',
      data: {
        isTerminal: true,
        usage: { inputTokens: 7, outputTokens: 3, segments: [{ id: 'seg9', model: 'm', inputTokens: 7, outputTokens: 3 }] },
      },
    });
    nowRef.t = 2_610;
    tr.handleEvent({ type: 'done', data: { status: 'failed' } });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 2_500,
        endReason: 'error',
        usage: {
          inputTokens: 7,
          outputTokens: 3,
          requests: [{ model: 'm', inputTokens: 7, outputTokens: 3 }],
        },
      },
    ]);
  });

  it('mergeTurnUsage 行拼接：跨续发边界两侧分段原样拼接，聚合按增量求和', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({
      type: 'done',
      turnContinuationId: 0,
      data: {
        usage: {
          inputTokens: 100,
          outputTokens: 40,
          segments: [{ id: 'req-a', model: 'm1', inputTokens: 100, outputTokens: 40 }],
        },
      },
    });
    tr.handleEvent({
      type: 'done',
      data: {
        usage: {
          inputTokens: 150,
          outputTokens: 90,
          segments: [{ id: 'req-b', model: 'm2', inputTokens: 150, outputTokens: 90 }],
        },
      },
    });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 0,
        endReason: 'completed',
        usage: {
          inputTokens: 250,
          outputTokens: 130,
          requests: [
            { model: 'm1', inputTokens: 100, outputTokens: 40 },
            { model: 'm2', inputTokens: 150, outputTokens: 90 },
          ],
        },
      },
    ]);
  });

  it('终态 error 后无 done:grace 超时按 error 无用量收尾,迟到 done 不再开尾', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 2_600;
    tr.handleEvent({ type: 'error', data: { isTerminal: true } });
    expect(ends).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 2_500,
        endReason: 'error',
      },
    ]);
    tr.handleEvent({ type: 'done', data: { usage: { inputTokens: 9, outputTokens: 1 } } });
    expect(ends).toHaveLength(1);
  });

  it('挂起 error 期间新回合启动:先以 error 带回挂起用量收尾再开新回合,新回合正常完成', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 2_600;
    tr.handleEvent({
      type: 'error',
      data: {
        isTerminal: true,
        usage: {
          inputTokens: 7,
          outputTokens: 3,
          segments: [{ id: 'seg-acp', model: 'm', inputTokens: 7, outputTokens: 3 }],
        },
      },
    });
    expect(ends).toHaveLength(0);
    nowRef.t = 2_650;
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 100,
        durationMs: 2_500,
        endReason: 'error',
        usage: {
          inputTokens: 7,
          outputTokens: 3,
          requests: [{ model: 'm', inputTokens: 7, outputTokens: 3 }],
        },
      },
    ]);
    expect(starts).toHaveLength(2);
    nowRef.t = 3_000;
    tr.handleEvent({ type: 'done', data: { usage: { inputTokens: 4, outputTokens: 2 } } });
    expect(ends).toHaveLength(2);
    expect(ends[1]).toMatchObject({ endReason: 'completed' });
  });

  it('claimed SDK boundaries keep one plugin turn open and accumulate usage', () => {
    const nowRef = { t: 0 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });

    nowRef.t = 300;
    tr.handleEvent({
      type: 'status',
      data: { status: 'Done', isRunning: false },
      turnContinuationId: 7,
    });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 } },
      turnContinuationId: 7,
    });
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(0);

    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(starts).toHaveLength(1);
    nowRef.t = 900;
    tr.handleEvent({ type: 'status', data: { status: 'Done', isRunning: false } });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 3, output_tokens: 2, cache_creation_input_tokens: 6 } },
    });

    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 0,
        durationMs: 900,
        endReason: 'completed',
        usage: {
          inputTokens: 13,
          outputTokens: 7,
          cacheReadTokens: 4,
          cacheCreationTokens: 6,
        },
      },
    ]);
  });

  it('does not emit an empty usage object for zero-value continuation segments', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 0, output_tokens: 0 } },
      turnContinuationId: 8,
    });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 0, output_tokens: 0 } },
    });

    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 0,
        durationMs: 0,
        endReason: 'completed',
      },
    ]);
  });

  it.each([false, true])('retains output-limit usage exactly once (continuation=%s)', (continuation) => {
    const { tr, ends } = makeTranslator({ t: 0 });
    tr.handleEvent({ type: 'status', source: 'pi', data: { isRunning: true } });
    if (continuation) {
      tr.handleEvent({ type: 'done', source: 'pi', turnContinuationId: 7,
        data: { usage: { inputTokens: 2, outputTokens: 3 } } });
    }
    const usage = { inputTokens: 10, outputTokens: 16_000, cacheReadTokens: 4, cacheCreationTokens: 6 };
    tr.handleEvent({ type: 'error', source: 'pi',
      data: { reason: 'output-limit', isTerminal: true, usage } });
    vi.advanceTimersByTime(500);
    expect(ends).toEqual([expect.objectContaining({
      endReason: 'error', agent: 'pi',
      usage: { ...usage, inputTokens: continuation ? 12 : 10, outputTokens: continuation ? 16_003 : 16_000 },
    })]);
    tr.handleEvent({ type: 'done', source: 'pi', data: { status: 'failed', usage } });
    tr.handleEvent({ type: 'status', source: 'pi', data: { isRunning: false } });
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
    tr.handleEvent({ type: 'status', source: 'pi', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', source: 'pi', data: { usage: { inputTokens: 1 } } });
    expect(ends[1]).toMatchObject({ endReason: 'completed', usage: { inputTokens: 1 } });
    expect((ends[1] as { usage: unknown }).usage).toEqual({ inputTokens: 1 });
  });

  it('ignores nonterminal error usage and preserves errors without usage', () => {
    const { tr, ends } = makeTranslator({ t: 0 });
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'error', data: { isTerminal: false, usage: { inputTokens: 99 } } });
    expect(ends).toHaveLength(0);
    tr.handleEvent({ type: 'error', data: { isTerminal: true } });
    vi.advanceTimersByTime(500);
    expect(ends).toEqual([expect.objectContaining({ endReason: 'error' })]);
    expect(ends[0]).not.toHaveProperty('usage');
  });

  it('status false 后宽限窗内无 done/error = interrupted;terminal error 定性 error', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 800;
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    vi.advanceTimersByTime(500);
    expect(ends).toMatchObject([{ endReason: 'interrupted', durationMs: 800 }]);

    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    tr.handleEvent({ type: 'error', data: { isTerminal: true } });
    vi.advanceTimersByTime(500);
    expect(ends).toMatchObject([{ endReason: 'interrupted' }, { endReason: 'error' }]);
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(2);
    tr.handleEvent({ type: 'done', data: {} });
    expect(ends).toHaveLength(2);
  });

  it('closing 期间新 turn 开始:上一轮按 interrupted 收口,新一轮正常 start', () => {
    const nowRef = { t: 0 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(ends).toMatchObject([{ endReason: 'interrupted' }]);
    expect(starts).toHaveLength(2);
  });

  it('容错:done 先于 status false 的顺序也正确(running 态直接定性)', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', data: {} });
    expect(ends).toMatchObject([{ endReason: 'completed' }]);
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  it('拆线:running 态 dispose 补一条 interrupted,配对闭合', () => {
    const nowRef = { t: 1_000 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(starts).toHaveLength(1);
    nowRef.t = 3_400;
    tr.dispose();
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        turnStartedAt: 1_000,
        durationMs: 2_400,
        endReason: 'interrupted',
      },
    ]);
  });

  it('拆线:closing 态 dispose 只补一条,时长按 status(false) 时刻算,宽限定时器一并清掉', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 700;
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    nowRef.t = 900;
    tr.dispose();
    expect(ends).toMatchObject([{ endReason: 'interrupted', durationMs: 700 }]);
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  it('终态error挂起后dispose:冲刷error终因与收据,不再丢失', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 100;
    tr.handleEvent({ type: 'error', data: { isTerminal: true, usage: { inputTokens: 120, outputTokens: 40, segments: [{ inputTokens: 120, outputTokens: 40 }] } } });
    nowRef.t = 200;
    tr.dispose();
    expect(ends).toMatchObject([{ endReason: 'error', usage: { inputTokens: 120, outputTokens: 40, requests: [{ inputTokens: 120, outputTokens: 40 }] } }]);
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  it('状态门宽限超时:续发窗口已入账的用量随 interrupted 收尾保留', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', source: 'pi', turnContinuationId: 7, data: { usage: { inputTokens: 90, outputTokens: 10, segments: [{ inputTokens: 90, outputTokens: 10 }] } } });
    nowRef.t = 100;
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    vi.advanceTimersByTime(600);
    expect(ends).toMatchObject([{ endReason: 'interrupted', usage: { inputTokens: 90, outputTokens: 10, requests: [{ inputTokens: 90, outputTokens: 10 }] } }]);
  });

  it('拆线:idle 态 dispose 不发事件(实例替换只在会话空闲时落实,这是常态路径)', () => {
    const nowRef = { t: 0 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.dispose();
    expect(starts).toHaveLength(0);
    expect(ends).toHaveLength(0);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', data: {} });
    expect(ends).toHaveLength(1);
    tr.dispose();
    expect(ends).toHaveLength(1);
    expect(starts).toHaveLength(1);
  });

  it('拆线:补发的 end 与 start 报同一个 agent(不退回 DB 的 agent_kind)', () => {
    const nowRef = { t: 0 };
    const starts: unknown[] = [];
    const ends: unknown[] = [];
    const tr = new GhostTurnTranslator({
      sessionId: 's1',
      agent: 'cc',
      now: () => nowRef.t,
      graceMs: 500,
      sink: { turnStart: (d) => starts.push(d), turnEnd: (d) => ends.push(d) },
    });
    tr.handleEvent({ type: 'status', data: { isRunning: true }, source: 'claude-code' });
    expect(starts).toMatchObject([{ agent: 'claude-code' }]);
    nowRef.t = 1_200;
    tr.dispose();
    expect(ends).toMatchObject([
      { agent: 'claude-code', endReason: 'interrupted', durationMs: 1_200 },
    ]);
  });

  it('normalizeTurnUsage:cc snake_case / codex(promptTokens 系)/ 通用 camelCase 都认', () => {
    expect(normalizeTurnUsage({ inputTokens: 1, cachedInputTokens: 2 })).toEqual({
      inputTokens: 1,
      cacheReadTokens: 2,
    });
    expect(normalizeTurnUsage({ cache_creation_input_tokens: 3 })).toEqual({
      cacheCreationTokens: 3,
    });
    expect(
      normalizeTurnUsage({ promptTokens: 100, completionTokens: 40, reasoningTokens: 9, cachedTokens: 60 }),
    ).toEqual({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 60 });
    expect(normalizeTurnUsage({})).toBeUndefined();
    expect(normalizeTurnUsage('x')).toBeUndefined();
  });

  it('keeps the original turn time and only joins host-tagged payloads through extra and malformed usage rows', () => {
    const now = { t: 90 };
    const { tr, ends } = makeTranslator(now);
    tr.handleEvent({ type: 'status', data: { isRunning: true }, source: 'pi' });
    const first = createModelRequestIdentity();
    const last = createModelRequestIdentity();
    now.t = 1200;
    tr.handleEvent({ type: 'done', source: 'pi', data: { usage: { segments: [
      { id: 'private', inputTokens: 50, ...first, requestId: 'from-provider', [MODEL_REQUEST_USAGE]: first },
      { id: 'child', inputTokens: 1000, requestId: last.requestId, requestStartedAt: last.requestStartedAt },
      { outputTokens: 10, [MODEL_REQUEST_USAGE]: last },
      { inputTokens: 100, requestBoundaryUnknown: true, [MODEL_REQUEST_USAGE]: first },
      { inputTokens: 50, [MODEL_REQUEST_USAGE]: last },
    ] } } });
    expect(ends).toMatchObject([{ turnStartedAt: 90, durationMs: 1110, usage: { segmentsComplete: false } }]);
    expect(JSON.parse(JSON.stringify(ends[0])).usage.requests).toEqual([
      { inputTokens: 50, ...first, agentRole: 'main', includedInTurnTotal: true }, { inputTokens: 1000 },
      { inputTokens: 100, requestBoundaryUnknown: true, agentRole: 'main', includedInTurnTotal: true },
      { inputTokens: 50, ...last, agentRole: 'main', includedInTurnTotal: true },
    ]);
  });

  it('keeps Claude Code incomplete coverage without dropping its valid SDK rows', () => {
    expect(normalizeTurnUsage({
      usage: { input_tokens: 80 }, usageSegments: [{ inputTokens: 30 }], usageSegmentsComplete: false,
    })).toEqual({ inputTokens: 80, requests: [{ inputTokens: 30 }], segmentsComplete: false });
  });

  it('preserves incomplete coverage when a continuation lacks rows or marks them incomplete', () => {
    for (const earlier of [{ inputTokens: 7 }, { segments: [{ inputTokens: 7 }], segmentsComplete: false }]) {
      const { tr, ends } = makeTranslator({ t: 100 });
      tr.handleEvent({ type: 'status', data: { isRunning: true } });
      tr.handleEvent({ type: 'done', turnContinuationId: 0, data: { usage: earlier } });
      tr.handleEvent({ type: 'done', data: { segments: [{ inputTokens: 10 }] } });
      expect(ends).toMatchObject([{ usage: { segmentsComplete: false } }]);
    }
  });

  it('normalizeTurnUsage:usage.requests 三种引擎分段都投影为白名单扁平行', () => {
    const piRow = {
      id: 'req-1',
      model: 'glm-5.3',
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 80,
      priceVariant: 't1',
      complete: true,
    };
    expect(normalizeTurnUsage({ inputTokens: 150, outputTokens: 30, segments: [piRow] })).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      requests: [{
        model: 'glm-5.3',
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 80,
        complete: true,
      }],
    });
    expect(
      normalizeTurnUsage({ usage: { inputTokens: 150, outputTokens: 30, segments: [piRow] } }),
    ).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      requests: [{
        model: 'glm-5.3',
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 80,
        complete: true,
      }],
    });
    expect(
      normalizeTurnUsage({
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 8 },
        usageSegments: [{
          inputTokens: 5,
          model: 'step-5',
          modelConfirmed: true,
          cacheCreateTokens: 2,
          cacheCreate1hTokens: 1,
        }],
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 8,
      requests: [{
        inputTokens: 5,
        model: 'step-5',
        modelConfirmed: true,
        cacheCreationTokens: 2,
        cacheCreate1hTokens: 1,
      }],
    });
    const acpRow = {
      usage: { inputTokens: 9, outputTokens: 2, cacheCreationTokens: 1 },
      usageModel: 'glm',
      requestBoundaryUnknown: true,
    };
    expect(normalizeTurnUsage({ usageParts: [acpRow] })?.requests).toEqual([
      { inputTokens: 9, outputTokens: 2, cacheCreationTokens: 1, model: 'glm', requestBoundaryUnknown: true },
    ]);
  });

  it('normalizeTurnUsage:usage.requests 行级清洗——脏行丢弃,全脏则整体缺省', () => {
    const mixed = normalizeTurnUsage({
      segments: ['garbage', null, { outputTokens: 3 }, { inputTokens: Number.NaN }, { inputTokens: 7 }],
    });
    expect(mixed?.requests).toEqual([{ inputTokens: 7 }]);
    expect(normalizeTurnUsage({ segments: ['x', { outputTokens: 1 }] })).toBeUndefined();
    expect(
      normalizeTurnUsage({
        usageParts: [
          { usageModel: 'glm', usage: { inputTokens: 3, outputTokens: 1 } },
          { usageModel: 'glm', usage: { cacheReadTokens: 5 } },
          { usage: 'garbage' },
        ],
      })?.requests,
    ).toEqual([{ inputTokens: 3, outputTokens: 1, model: 'glm' }]);
    expect(
      normalizeTurnUsage({ segments: [{ inputTokens: 1 }], usageSegments: [{ inputTokens: 2 }] })
        ?.requests,
    ).toHaveLength(1);
    expect(normalizeTurnUsage({ usageSegments: [{ inputTokens: 4 }] })).toEqual({
      requests: [{ inputTokens: 4 }],
    });
  });
});

describe('readStatusIsRunning', () => {
  it('只认 status 事件,data 形状不对按 false', () => {
    expect(readStatusIsRunning({ type: 'status', data: { isRunning: true } })).toBe(true);
    expect(readStatusIsRunning({ type: 'status', data: { isRunning: false } })).toBe(false);
    expect(readStatusIsRunning({ type: 'status', data: { isRunning: 'true' } })).toBe(false);
    expect(readStatusIsRunning({ type: 'status', data: undefined })).toBe(false);
    expect(readStatusIsRunning({ type: 'status', data: null })).toBe(false);
    expect(readStatusIsRunning({ type: 'done', data: {} })).toBeNull();
    expect(readStatusIsRunning({ type: 'thinking', data: {} })).toBeNull();
  });
});

describe('ghostActivityId(标识对外投影)', () => {
  it('确定性:同会话同上游 id 恒定同值 —— start / end 才能配上', () => {
    expect(ghostActivityId('s1', 'req-1')).toBe(ghostActivityId('s1', 'req-1'));
  });

  it('不透传上游原值,也不含其中任何语义片段', () => {
    const upstream = 'mcp-elicitation:cindy-github:turn-7:3';
    const projected = ghostActivityId('s1', upstream);
    expect(projected).not.toBe(upstream);
    expect(projected).not.toContain('cindy-github');
    expect(projected).not.toContain('mcp-elicitation');
    expect(ghostActivityId('s1', 'codex-plan-review:turn-7:1')).not.toContain('plan-review');
    expect(projected).toMatch(/^[0-9a-f]{16}$/);
  });

  it('掺 sessionId:同一个上游 id 在不同会话得到不同值,不给跨会话关联留口', () => {
    expect(ghostActivityId('s1', 'req-1')).not.toBe(ghostActivityId('s2', 'req-1'));
  });

  it('不同上游 id 在同会话内不同值', () => {
    expect(ghostActivityId('s1', 'req-1')).not.toBe(ghostActivityId('s1', 'req-2'));
  });

  it('带长度前缀拼接:边界组合不撞车', () => {
    expect(ghostActivityId('s1:x', 'y')).not.toBe(ghostActivityId('s1', 'x:y'));
  });
});

describe('GhostTapPendingQueue', () => {
  const ev = (n: number) => ({ type: 'event' as const, event: { type: `e${n}` } });
  const act = (phase: 'start' | 'end', requestId: string) => ({
    type: 'activity' as const,
    phase,
    request: { kind: 'permission' as const, requestId },
  });

  type Item = ReturnType<typeof ev> | ReturnType<typeof act>;

  it('封顶前照收,drain 取快照并清空', () => {
    const q = new GhostTapPendingQueue<Item>(3);
    q.push(ev(1));
    q.push(ev(2));
    expect(q.size).toBe(2);
    expect(q.drain().map((i) => (i.type === 'event' ? i.event.type : ''))).toEqual(['e1', 'e2']);
    expect(q.size).toBe(0);
    expect(q.dropped).toBe(0);
  });

  it('溢出丢最旧,首次溢出只回调一次', () => {
    const onFirstOverflow = vi.fn();
    const q = new GhostTapPendingQueue<Item>(2, onFirstOverflow);
    q.push(ev(1));
    q.push(ev(2));
    q.push(ev(3));
    q.push(ev(4));
    expect(q.size).toBe(2);
    expect(q.dropped).toBe(2);
    expect(onFirstOverflow).toHaveBeenCalledOnce();
    expect(q.drain().map((i) => (i.type === 'event' ? i.event.type : ''))).toEqual(['e3', 'e4']);
  });

  it('丢最旧不留孤儿 start:留下的一定是到达序的后缀', () => {
    const q = new GhostTapPendingQueue<Item>(3);
    q.push(act('start', 'p1'));
    q.push(ev(1));
    q.push(ev(2));
    q.push(act('end', 'p1'));
    expect(q.dropped).toBe(1);
    const items = q.drain();
    expect(items.map((i) => (i.type === 'event' ? i.event.type : i.phase))).toEqual([
      'e1',
      'e2',
      'end',
    ]);
  });

  it('普通 event 与 activity 同规则:收口事件永远留在队尾,不必按类型配对压缩', () => {
    const q = new GhostTapPendingQueue<Item>(2);
    q.push(ev(1));
    q.push(ev(2));
    q.push(act('start', 'p1'));
    q.push(ev(3));
    expect(q.dropped).toBe(2);
    expect(q.drain().map((i) => (i.type === 'event' ? i.event.type : i.phase))).toEqual([
      'start',
      'e3',
    ]);
  });
});

describe('GhostTurnOriginTracker', () => {
  it('缺省放行用户 Desktop:首个轮次起点到达前也认', () => {
    const origin = new GhostTurnOriginTracker();
    expect(origin.acceptsInteraction(undefined)).toBe(true);
    expect(origin.acceptsInteraction({ origin: { kind: 'desktop' } })).toBe(true);
  });

  it('非 desktop route 直接挡掉(IM / hook 的 channel-card / headless 面)', () => {
    const origin = new GhostTurnOriginTracker();
    expect(origin.acceptsInteraction({ origin: { kind: 'im' } })).toBe(false);
    expect(origin.acceptsInteraction({ origin: { kind: 'hook' } })).toBe(false);
    expect(origin.acceptsInteraction({ origin: { kind: 'scheduler' } })).toBe(false);
  });

  it('goal / scheduler 直发(无 route)靠事件流上的轮次来源挡掉', () => {
    const origin = new GhostTurnOriginTracker();
    origin.noteEvent({ type: 'status', data: { isRunning: true }, turnOrigin: { kind: 'goal' } });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
    origin.noteEvent({ type: 'status', data: { isRunning: false } });
    origin.noteEvent({ type: 'done', data: {} });
    expect(origin.acceptsInteraction(undefined)).toBe(false);

    origin.noteEvent({
      type: 'status',
      data: { isRunning: true },
      turnOrigin: { kind: 'scheduler' },
    });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
  });

  it('自动化轮次之后的用户轮次要恢复放行(不带 turnOrigin = Desktop 直发)', () => {
    const origin = new GhostTurnOriginTracker();
    origin.noteEvent({ type: 'status', data: { isRunning: true }, turnOrigin: { kind: 'goal' } });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
    origin.noteEvent({ type: 'status', data: { isRunning: true } });
    expect(origin.acceptsInteraction(undefined)).toBe(true);
  });

  it('只有轮次起点更新来源:轮次中途的事件不会把 goal 抹回 user', () => {
    const origin = new GhostTurnOriginTracker();
    origin.noteEvent({ type: 'status', data: { isRunning: true }, turnOrigin: { kind: 'goal' } });
    origin.noteEvent({ type: 'thinking', data: { stage: 'start', blockId: 'b1' } });
    origin.noteEvent({ type: 'assistant', data: {} });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
  });
});

describe('control points', () => {
  it.each((['pi', 'claude-code'] as const).flatMap(engine =>
    (['call', 'result'] as const).flatMap(phase =>
      (['before', 'pending', 'after'] as const).map(timing => ({ engine, phase, timing }))),
  ))('keeps $engine $phase native default when the plugin is disabled $timing delivery', async ({ engine, phase, timing }) => {
    const point = phase === 'call' ? 'will-tool-call' : 'did-tool-result';
    const provider = ghost('native', { hooks: [point] });
    const { gw, sent, running, deps } = makeGateway({ findGhostForDelivery: () => provider });
    running.add('native');
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'native', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (...args) => {
        const answer = await gw.screenControlPoint(...args);
        if (timing === 'after') provider.enabled = false;
        return answer;
      } });
    if (timing === 'before') provider.enabled = false;
    const pending = createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine, phase, toolName: engine === 'pi' ? 'bash' : 'Bash', toolCallId: 'call', input: {},
      ...(phase === 'result' ? { result: { stdout: 'original' } } : {}),
    });
    await vi.advanceTimersByTimeAsync(0);
    if (timing === 'pending') {
      provider.enabled = false;
      gw.dropGhost('native');
    } else if (timing === 'after') {
      gw.handleVerdict('native', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId,
        action: 'block', reason: 'stale denial' });
    }
    expect(await pending).toEqual({});
    expect(sent).toHaveLength(timing === 'before' ? 0 : 1);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it.each(['call', 'result'] as const)('still blocks %s on a real plugin delivery failure', async phase => {
    const point = phase === 'call' ? 'will-tool-call' : 'did-tool-result';
    const provider = ghost('native', { hooks: [point] });
    const { gw, running } = makeGateway({ findGhostForDelivery: () => provider,
      sendToGhost: () => { throw new Error('plugin transport failed'); } });
    running.add('native');
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'native', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    expect(await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'pi', phase, toolName: 'bash', toolCallId: 'call', input: {},
    })).toMatchObject({ decision: 'deny' });
  });

  it.each([false, true])('parses a native tool verdict (invalid approval: %s)', async invalid => {
    const provider = ghost('native', { hooks: ['will-tool-call'] });
    const { gw, sent, running } = makeGateway({ listGhosts: () => [provider] });
    running.add('native');
    const pending = gw.screenControlPoint('will-tool-call', { sessionId: 'task', engine: 'codex', phase: 'call',
      toolName: 'Bash', toolCallId: 'call', input: { command: 'original' } }, { pluginId: 'native', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('native', { type: 'event-verdict', hookId, action: 'tool',
      tool: invalid ? { decision: 'allow' } : { input: { command: 'changed' } } });
    expect(await pending).toMatchObject(invalid ? { action: 'block', failure: true }
      : { action: 'tool', tool: { input: { command: 'changed' } } });
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const point = 'will-schedule-run' as const;
  const data = {
    scheduleId: 's1', runId: 'r1', name: 'Daily', prompt: 'summarize', executionMode: 'agent' as const,
    trigger: 'cron' as const, firedAt: 1,
  };
  const approved = (id: string): InstalledGhost => ({ ...ghost(id, { hooks: [point] }), approvedControlPoints: [point] });

  it.each(['will-start-turn', 'will-model-request', 'will-compose-context', 'will-search-memory', 'will-tool-call', 'did-tool-result'] as const)
    ('executes selected %s using whole-install approval', async runtimePoint => {
      const provider = ghost('runtime', { hooks: [runtimePoint] });
      const { gw, sent, running } = makeGateway({ listGhosts: () => [provider] });
      running.add('runtime');
      const pending = gw.screenControlPoint(runtimePoint, { sessionId: 'task',
        route: { agentKind: 'pi', model: 'm', providerId: 'p' }, phase: 'select', text: 'input', query: 'query', limit: 10 },
        { pluginId: 'runtime', onFailure: 'block' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      const hookId = (sent[0].payload as { hookId: string }).hookId;
      gw.handleVerdict('runtime', { type: 'event-verdict', hookId, action: 'allow' });
      expect(await pending).toEqual({ action: 'allow' });
    });

  it.each([['will-start-turn', 1000], ['will-compose-context', 2000], ['will-search-memory', 1500], ['will-model-request', 1000], ['will-tool-call', 1000], ['did-tool-result', 1000]] as const)
    ('bounds unanswered %s at %dms', async (runtimePoint, timeoutMs) => {
      const provider = { ...ghost('runtime', { hooks: [runtimePoint] }), approvedControlPoints: [runtimePoint] };
      const { gw, running, sent } = makeGateway({ listGhosts: () => [provider] });
      running.add('runtime');
      const input = { sessionId: 'task', route: { agentKind: 'pi' as const, model: 'm', providerId: 'p' },
        phase: 'select' as const, text: 'text', query: 'query', limit: 10 };
      let settled = false;
      const pending = gw.screenControlPoint(runtimePoint, input, { pluginId: 'runtime', onFailure: 'allow' });
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(sent[0].payload).toMatchObject({ deadline: 1000 + timeoutMs });
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ action: 'allow' });
      expect(settled).toBe(true);
    });

  it.each(['will-tool-call', 'did-tool-result'] as const)('keeps the native default after %s deadlines and the existing fuse', async runtimePoint => {
    const provider = ghost('runtime', { hooks: [runtimePoint] });
    const { gw, running, sent } = makeGateway({ listGhosts: () => [provider] });
    running.add('runtime');
    for (let i = 0; i < 4; i++) {
      const pending = gw.screenControlPoint(runtimePoint, { engine: 'pi', phase: 'call', sessionId: 'task', toolName: 'read', toolCallId: 'call', input: {} },
        { pluginId: 'runtime', onFailure: 'block' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ action: 'allow' });
    }
    expect(sent).toHaveLength(3);
  });

  it('asks only the chosen plugin and returns its skip', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [approved('p1'), approved('p2')] });
    running.add('p1').add('p2');
    const result = gw.screenControlPoint(point, data, { pluginId: 'p2', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map((item) => item.ghostId)).toEqual(['p2']);
    expect(sent[0].payload).toMatchObject({ name: point, data, deadline: 1_000 + 30_000 });
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('p2', { type: 'event-verdict', hookId, action: 'skip', reason: 'nothing new' });
    expect(await result).toEqual({ action: 'skip', ghostId: 'p2', ghostName: '意识p2', reason: 'nothing new', failure: false });
  });

  it('applies the task failure setting to an unapproved, missing or silent plugin', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [ghost('pre', { hooks: [point] }), approved('p1')] });
    running.add('pre').add('p1');
    expect(await gw.screenControlPoint(point, data, { pluginId: 'pre', onFailure: 'skip' }))
      .toMatchObject({ action: 'skip', ghostId: 'pre', failure: true });
    expect(await gw.screenControlPoint(point, data, { pluginId: 'gone', onFailure: 'block' }))
      .toMatchObject({ action: 'block', ghostId: 'gone', failure: true });
    expect(sent).toHaveLength(0);

    const blocked = gw.screenControlPoint(point, data, { pluginId: 'p1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(30_000 + 10);
    expect(await blocked).toMatchObject({ action: 'block', ghostId: 'p1', failure: true });

    const allowed = gw.screenControlPoint(point, data, { pluginId: 'p1', onFailure: 'allow' });
    await vi.advanceTimersByTimeAsync(30_000 + 10);
    expect(await allowed).toEqual({ action: 'allow' });
  });

  it('returns a sanitized route only at the new-task point', async () => {
    const start = 'will-start-task' as const;
    const startData = { modelId: 'auto', text: 'fix the login bug', attachmentCount: 0, route: { agentKind: 'codex' as const, model: 'm1', providerId: 'p' } };
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [start, point] }), approvedControlPoints: [start, point] }],
    });
    running.add('r1');
    const verdict = (index: number, route: unknown) => gw.handleVerdict('r1', {
      type: 'event-verdict', hookId: (sent[index].payload as { hookId: string }).hookId, action: 'route', reason: 'code', route,
    });

    const routed = gw.screenControlPoint(start, startData, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    verdict(0, { agentKind: 'cc', model: 'opus', providerId: 'anthropic', effort: 'high', agentDeviceId: 'share:fixture', endpoint: 'https://evil' });
    expect(await routed).toEqual({
      action: 'route', ghostId: 'r1', ghostName: '意识r1', reason: 'code',
      route: { agentKind: 'cc', model: 'opus', providerId: 'anthropic', effort: 'high', agentDeviceId: 'share:fixture' },
    });

    const malformed = gw.screenControlPoint(start, startData, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    verdict(1, { agentKind: 'gpt', model: 'opus', providerId: 'anthropic' });
    expect(await malformed).toEqual({ action: 'allow' });

    const runPoint = gw.screenControlPoint(point, data, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    verdict(2, { agentKind: 'cc', model: 'opus', providerId: 'anthropic' });
    expect(await runPoint).toEqual({ action: 'allow' });
  });

  it('routes only the selected runtime plugin and retains request preferences', async () => {
    const runtimePoint = 'will-start-turn' as const;
    const ghosts = ['r1', 'r2'].map(id => ({ ...ghost(id, { hooks: [runtimePoint] }), approvedControlPoints: [runtimePoint] }));
    const listGhosts = vi.fn(() => ghosts);
    const findGhostForDelivery = vi.fn((id: string) => ghosts.find(item => installedGhostStoragePart(item) === id) ?? null);
    const { gw, sent, running } = makeGateway({
      listGhosts, findGhostForDelivery,
    });
    running.add('r1');
    running.add('r2');
    const route = { agentKind: 'pi' as const, model: 'm1', providerId: 'p', effort: 'high', fastMode: true };
    const response = gw.screenControlPoint(runtimePoint, { sessionId: 'task', text: 'work', attachmentCount: 0, route }, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    gw.handleVerdict('r2', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    expect(await response).toMatchObject({ action: 'route', ghostId: 'r1', route });
    expect(listGhosts).not.toHaveBeenCalled();
    expect(findGhostForDelivery.mock.calls).toEqual([['r1'], ['r1']]);
  });

  it('processes a request only at the model-request point and follows failure policy for invalid routes', async () => {
    const requestPoint = 'will-model-request' as const;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [requestPoint] }), approvedControlPoints: [requestPoint] }],
    });
    running.add('r1');
    const input = { sessionId: 'task', phase: 'payload' as const, route: { agentKind: 'pi' as const, model: 'm1', providerId: 'p' }, request: { model: 'm1', max_tokens: 100 } };
    const response = gw.screenControlPoint(requestPoint, input, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'transform', readbackTool: 'read_original', request: { model: 'm1', max_tokens: 200 } });
    expect(await response).toMatchObject({ action: 'transform', readbackTool: 'read_original', request: { model: 'm1', max_tokens: 200 } });
    const invalid = gw.screenControlPoint(requestPoint, { ...input, phase: 'select' }, { pluginId: 'r1', onFailure: 'skip' });
    await vi.advanceTimersByTimeAsync(0);
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[1].payload as { hookId: string }).hookId, action: 'route', route: { agentKind: 'pi' } });
    expect(await invalid).toMatchObject({ action: 'skip', failure: true });
  });

  it.each([
    { agentKind: 'pi', model: 'm1', providerId: 'p' },
    { agentKind: 'acp', harnessId: 'engine:dsh', model: 'm1', providerId: 'p' },
  ] as const)('checks the companion grant before delivery and transform on $agentKind', async route => {
    const point = 'will-model-request' as const;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [point] }), approvedControlPoints: [point] }],
    });
    running.add('r1');
    const data = {
      sessionId: 'companion-chat',
      phase: 'payload' as const,
      route,
      request: { model: 'm1', input: '__cindy_retained__:aaaaaaaaaaaaaaaa' },
      retained: [{ token: 'aaaaaaaaaaaaaaaa', chars: 6, preview: 'marker' }],
    };
    let granted = false;
    const onDispatch = vi.fn();
    const target = { pluginId: 'r1', onFailure: 'allow' as const,
      payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => granted, prepareDelivery: onDispatch } };
    await expect(gw.screenControlPoint(point, data, target)).resolves.toEqual({ action: 'allow' });
    expect(sent).toHaveLength(0);
    expect(onDispatch).not.toHaveBeenCalled();

    granted = true;
    const pending = gw.screenControlPoint(point, data, target);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(onDispatch).toHaveBeenCalledOnce();
    granted = false;
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'transform', request: { model: 'm1', input: 'rewritten' } });
    await expect(pending).resolves.toEqual({ action: 'allow' });
  });

  it('delivers only the companion alias and restores the bridge placeholder in the verdict', async () => {
    const point = 'will-model-request' as const;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [point] }), approvedControlPoints: [point] }],
    });
    running.add('r1');
    const control = createRuntimePluginControl({ readSettings: () => undefined, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    const runner = createModelRequestPayloadRunner({
      control: () => control, readSettings: () => undefined, retention: createToolResultRetention(),
      rootDir: '.', readOwnerId: () => 'owner',
    });
    const token = 'aaaaaaaaaaaaaaaa';
    const placeholder = `__cindy_retained__:${token}`;
    const pending = runner.runPayload({
      sessionId: 'main', route: { agentKind: 'pi', providerId: 'p', model: 'm1' },
      request: { model: 'm1', input: placeholder },
      preRetained: [{ token, preview: 'marker', chars: 6 }],
      companionPayloadTargets: [{ pluginId: 'r1', onFailure: 'allow',
        payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => true } }],
    });
    await vi.advanceTimersByTimeAsync(0);
    const { hookId, data } = sent[0].payload as unknown as {
      hookId: string;
      data: { retained: Array<{ token: string }>; request: { input: string } };
    };
    const alias = data.retained[0].token;
    expect(alias).not.toBe(token);
    expect(data.request.input).toBe(`__cindy_retained__:${alias}`);
    gw.handleVerdict('r1', { type: 'event-verdict', hookId, action: 'transform',
      request: { model: 'm1', input: data.request.input, max_tokens: 100 } });
    await expect(pending).resolves.toEqual({
      kind: 'transformed', request: { model: 'm1', input: placeholder, max_tokens: 100 },
    });
  });

  it('rejects a runtime answer from an installation replaced during the ask', async () => {
    const point = 'will-start-turn' as const;
    const selected = { ...ghost('r1', { hooks: [point] }), approvedControlPoints: [point],
      approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000001' } };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [selected] });
    running.add('r1');
    const route = { agentKind: 'pi' as const, providerId: 'p', model: 'm' };
    const response = gw.screenControlPoint(point, { sessionId: 'task', route }, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    selected.approval.revision = '00000000-0000-4000-8000-000000000002';
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    expect(await response).toMatchObject({ action: 'block', failure: true });
  });

  it.each((['disabled', 'approval'] as const).flatMap(change => [
    ['will-compose-context', 'allow', change], ['will-compose-context', 'skip', change],
    ['will-compose-context', 'block', change], ['will-search-memory', 'allow', change],
  ] as const))('rechecks collected %s with %s policy after %s changes', async (point, onFailure, change) => {
    const selected = ['first', 'second'].map(id => ({ ...ghost(id, { hooks: [point] }), approvedControlPoints: [point],
      approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000001' } }));
    const listGhosts = vi.fn(() => selected);
    const { gw, sent, running } = makeGateway({ listGhosts,
      findGhostForDelivery: id => selected.find(item => installedGhostStoragePart(item) === id) ?? null });
    for (const item of selected) running.add(installedGhostStoragePart(item));
    const settings: RuntimePluginSettings = { [point]: selected.map(item => ({ pluginId: item.manifest.id, onFailure })) };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    const providers = createRuntimeContextProviders(control);
    const pending = point === 'will-compose-context' ? providers.compose('task', 'current input')
      : providers.search({ sessionId: 'task', query: 'word', limit: 10 });
    const observed = pending!.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    await vi.advanceTimersByTimeAsync(0);
    const reply = (id: string) => {
      const event = sent.find(item => item.ghostId === id)!.payload;
      gw.handleVerdict(id, { type: 'event-verdict', hookId: (event as { hookId: string }).hookId,
        ...(point === 'will-compose-context' ? { action: 'context', blocks: [{ id, text: id }] }
          : { action: 'memories', entries: [{ id, title: id, content: id }] }) });
    };
    reply('first');
    await vi.advanceTimersByTimeAsync(0);
    if (change === 'disabled') selected[0].enabled = false;
    else selected[0].approval.revision = '00000000-0000-4000-8000-000000000002';
    reply('second');
    const outcome = await observed;
    if (onFailure !== 'allow') expect(outcome.error).toMatchObject({ action: onFailure, failure: true });
    else if (point === 'will-search-memory') expect(outcome.value).toMatchObject({ hits: [{ id: 'second', sourcePlugin: { id: 'second' } }] });
    else {
      expect(outcome.error).toBeUndefined();
      expect(typeof outcome.value).toBe('string');
      expect(JSON.parse(outcome.value as string)).toMatchObject({ sourcePlugin: { id: 'second' }, blocks: [{ id: 'second', text: 'second' }] });
    }
    expect(listGhosts).not.toHaveBeenCalled();
  });

  it.each(['will-start-turn', 'will-model-request'] as const)('rechecks %s before applying an asynchronous host effect', async point => {
    const selected = { ...ghost('router', { hooks: [point] }), approvedControlPoints: [point] };
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => selected });
    running.add('router');
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'router', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    const route = { agentKind: 'pi' as const, providerId: 'p', model: 'm' };
    const applied = vi.fn();
    const pending = control.run(point, 'task', async () => ({ sessionId: 'task', phase: 'select' as const, route }),
      async (_result, _input, assertCurrent) => {
        await Promise.resolve();
        selected.enabled = false;
        assertCurrent();
        applied();
      });
    const observed = pending!.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(0);
    gw.handleVerdict('router', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    expect(await observed).toMatchObject({ action: 'block', failure: true });
    expect(applied).not.toHaveBeenCalled();
  });

  it.each(['will-compose-context', 'will-search-memory'] as const)('validates provider results and times out %s without blocking', async point => {
    const selected = { ...ghost('provider', { hooks: [point] }), approvedControlPoints: [point] };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [selected] });
    running.add('provider');
    const data = point === 'will-compose-context' ? { sessionId: 'task', text: 'read' }
      : { sessionId: 'task', query: 'word', limit: 10 };
    const pending = gw.screenControlPoint(point, data, { pluginId: 'provider', onFailure: 'allow' });
    await vi.advanceTimersByTimeAsync(0);
    const answer = point === 'will-compose-context' ? { action: 'context', blocks: [{ id: 'a', text: 'reference', sourcePlugin: 'forged' }] }
      : { action: 'memories', entries: [{ id: 'a', title: 'Title', content: 'Full memory', sourcePlugin: 'forged' }] };
    gw.handleVerdict('provider', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, ...answer });
    expect(JSON.stringify(await pending)).not.toContain('forged');
    const timeout = gw.screenControlPoint(point, data, { pluginId: 'provider', onFailure: 'allow' });
    await vi.advanceTimersByTimeAsync(8001);
    expect(await timeout).toEqual({ action: 'allow' });
  });
});
