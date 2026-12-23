import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket, { WebSocketServer } from 'ws';

import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  DeviceLinkError,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  providerShareHostPeer,
  type DeviceView,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { Scheduler } from '@cindy/maker-scheduler';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { DeviceLinkDeviceView } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostDeviceLink } from '../device-link.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostToolService } from './host-tools.js';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.js';

function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)]!;
}

function createMemoryDb(sessionIds: string[]) {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    const columns = Object.values(getTableColumns(table))
      .map(col => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`)
      .join(',');
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns})`);
  }
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const stmt = sqlite.prepare(
    'INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES (?,?,?,?,1,1)',
  );
  for (const id of sessionIds) {
    stmt.run(id, id, 'desktop', 'active');
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  return { sqlite, db };
}

function parseToolResult(result: { content: Array<{ type: string; text?: string }> }): Record<string, any> {
  const block = result.content.find(item => item.type === 'text');
  assert.ok(block && typeof block.text === 'string');
  return JSON.parse(block.text) as Record<string, any>;
}

function makeDeviceView(id: string, overrides: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView {
  return {
    deviceId: id,
    name: `Device-${id}`,
    platform: 'darwin',
    app: 'cindy',
    appVersion: '0.1.198',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...overrides,
  };
}

function makeScheduleRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Job ${id}`,
    prompt: `Run ${id}`,
    status: 'active',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'pi',
    notify: { desktop: false, feishu: false },
    ...overrides,
  };
}

function createFakeScheduler(localRows: Array<Record<string, unknown>>) {
  const mutations: string[] = [];
  const scheduler = {
    list: async (filter?: { status?: string }) =>
      filter?.status ? localRows.filter(row => row.status === filter.status) : localRows,
    get: async (id: string) => localRows.find(row => row.id === id) ?? null,
    listRuns: async (scheduleId: string) => [{ id: `run-${scheduleId}`, scheduleId, status: 'success' }],
    create: async () => { mutations.push('create'); return { id: 'local-created' }; },
    updateFromCurrent: async () => { mutations.push('update'); return { id: 'local-updated' }; },
    pause: async () => { mutations.push('pause'); return { id: 'local-paused', status: 'paused' }; },
    resume: async () => { mutations.push('resume'); return { id: 'local-resumed', status: 'active' }; },
    delete: async () => { mutations.push('delete'); },
    runNow: async () => { mutations.push('run-now'); return { runId: 'local-run' }; },
    resolveInflightRunForSession: () => undefined,
    getRuntimeSnapshot: () => ({ deferredSchedules: [] }),
  };
  return { scheduler: scheduler as unknown as Scheduler, mutations };
}

test('property(seed=0x5eed1838): headless cross-device read-only schedule queries preserve grouping, filtering, partial flags, and write refusal', async () => {
  const SEED = 0x5eed1838;
  const ITERATIONS = 60;
  const next = createPrng(SEED);
  const { sqlite, db } = createMemoryDb(['owner-task']);
  setCurrentDbClient(db, 'prop-owner');

  try {
    for (let round = 0; round < ITERATIONS; round++) {
      const selfId = `host-self-${round}`;
      const localCount = Math.floor(next() * 4);
      const localRows = Array.from({ length: localCount }, (_, i) =>
        makeScheduleRow(`loc-${round}-${i}`, {
          status: pick(next, ['active', 'paused', 'expired'] as const),
          targetSessionId: next() < 0.5 ? `lsess-${i}` : undefined,
          prompt: `Prompt local token-${i % 2}`,
        }),
      );

      type PeerKind =
        | 'ok'
        | 'offline'
        | 'peer-disabled'
        | 'local-disabled'
        | 'unsupported'
        | 'revoked'
        | 'timeout'
        | 'malformed'
        | 'mobile-ios'
        | 'mobile-android'
        | 'mobile-harmony'
        | 'non-cindy';

      const peerKinds: readonly PeerKind[] = [
        'ok', 'ok', 'offline', 'peer-disabled', 'local-disabled',
        'unsupported', 'revoked', 'timeout', 'malformed',
        'mobile-ios', 'mobile-android', 'mobile-harmony', 'non-cindy',
      ];
      const peerCount = Math.floor(next() * 6);
      const peers: Array<{
        id: string;
        kind: PeerKind;
        view: DeviceLinkDeviceView;
        rows: Array<Record<string, unknown>>;
      }> = [];
      for (let i = 0; i < peerCount; i++) {
        const id = `peer-${round}-${i}`;
        const kind = pick(next, peerKinds);
        const rows = Array.from({ length: Math.floor(next() * 3) }, (_, j) =>
          makeScheduleRow(`rem-${round}-${i}-${j}`, {
            status: pick(next, ['active', 'paused', 'expired'] as const),
            targetSessionId: next() < 0.6 ? `rsess-${i}-${j}` : undefined,
            prompt: `Prompt remote token-${j % 2}`,
          }),
        );
        const view = makeDeviceView(id, {
          platform:
            kind === 'mobile-ios' ? 'ios'
            : kind === 'mobile-android' ? 'android'
            : kind === 'mobile-harmony' ? 'harmonyos'
            : pick(next, ['darwin', 'win32', 'linux'] as const),
          app: kind === 'non-cindy' ? 'other-client' : 'cindy',
          online: kind !== 'offline',
          remoteControlEnabled: kind !== 'peer-disabled',
          controlEnabled: kind !== 'local-disabled',
        });
        peers.push({ id, kind, view, rows });
      }

      const includeSelfInDirectory = next() < 0.85;
      const directoryPartial = next() < 0.25;
      const directoryStale = next() < 0.2;
      const directoryDevices: DeviceLinkDeviceView[] = [
        ...(includeSelfInDirectory ? [makeDeviceView(selfId, { isSelf: true, name: `Host-${round}` })] : []),
        ...peers.map(p => p.view),
      ];
      const peerMap = new Map(peers.map(p => [p.id, p]));
      const invokedCalls: Array<{ deviceId: string; channel: string; args: unknown[] }> = [];

      const { scheduler, mutations } = createFakeScheduler(localRows);
      const confirmations = createHostConfirmations({ current: () => true });
      const service = createHostToolService({
        profileDir: '/fixture',
        ownerId: 'prop-owner',
        owner: () => ({ dataOwnerId: 'prop-owner', ownerGeneration: 1 }),
        current: () => true,
        deviceId: () => selfId,
        getGhost: () => null,
        getSession: () => undefined,
        confirmations,
        scheduler: { getScheduler: () => scheduler },
        taskActions: { input: () => ({ key: 'owner-turn', ownerInput: true, boundary: 'prop' }) },
        crossDevice: {
          canUseDeviceLink: () => true,
          isBoundaryPending: () => false,
          listDeviceDirectory: async () => ({
            devices: directoryDevices,
            ...(directoryPartial ? { partial: true } : {}),
            ...(directoryStale ? { stale: true } : {}),
          }),
          captureAccess: () => () => {},
          invokeScheduleRead: async (deviceId, channel, args, options): Promise<InvokeResultPayload> => {
            options?.preSend?.();
            invokedCalls.push({ deviceId, channel, args });
            const peer = peerMap.get(deviceId);
            if (!peer) {
              throw new DeviceLinkError('DEVICE_OFFLINE', 'unknown peer');
            }
            if (peer.kind === 'unsupported') {
              return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
            }
            if (peer.kind === 'revoked') {
              return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } };
            }
            if (peer.kind === 'timeout') {
              throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
            }
            if (peer.kind === 'malformed') {
              return { ok: true, result: { malformed: true } };
            }
            const filter = args[0] as { status?: string } | undefined;
            const filtered = filter?.status
              ? peer.rows.filter(row => row.status === filter.status)
              : peer.rows;
            return { ok: true, result: filtered };
          },
        },
        t: key => key,
      });

      const helper = service.providers.find(p => p.name === 'cindy_helper')!.toHostTools!({
        agentKind: 'codex', workingDir: '', sessionId: 'owner-task',
      });
      const sched = service.providers.find(p => p.name === 'cindy_scheduler')!.toHostTools!({
        agentKind: 'codex', workingDir: '', sessionId: 'owner-task',
      });

      try {
        const expectedComputers = peers.filter(
          p => p.kind !== 'mobile-ios' && p.kind !== 'mobile-android' && p.kind !== 'mobile-harmony' && p.kind !== 'non-cindy',
        );

        const discovered = parseToolResult(await helper.call('host_devices', {}));
        assert.equal(discovered.ok, true, `round ${round}: host_devices failed`);
        assert.equal(discovered.crossDeviceAvailable, true, `round ${round}: crossDeviceAvailable must be true`);
        assert.equal(discovered.partial === true, directoryPartial, `round ${round}: partial mismatch`);
        assert.equal(discovered.stale === true, directoryStale, `round ${round}: stale mismatch`);
        assert.deepEqual(
          discovered.devices.map((d: any) => d.deviceId),
          ['local', ...expectedComputers.map(p => p.id)],
          `round ${round}: non-mobile Cindy computer projection mismatch`,
        );

        invokedCalls.length = 0;
        const statusFilter = pick(next, [undefined, 'active', 'paused'] as const);
        const compact = next() < 0.5;
        const localRes = parseToolResult(await sched.call('schedule_list', {
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(compact ? { compact: true } : {}),
        }));
        assert.equal(localRes.ok, true, `round ${round}: local schedule_list`);
        assert.equal(localRes.scope, 'local');
        assert.equal(invokedCalls.length, 0, `round ${round}: local read must not invoke remote`);
        assert.equal(typeof localRes.note, 'string');

        const allRes = parseToolResult(await sched.call('schedule_list', {
          device: 'all',
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(compact ? { compact: true } : {}),
        }));
        assert.equal(allRes.ok, true, `round ${round}: device=all must succeed`);
        assert.equal(allRes.groups.length, 1 + expectedComputers.length);
        assert.equal(allRes.groups[0].deviceId, 'local');
        assert.equal(allRes.groups[0].ok, true);

        const expectedAnyFailed = expectedComputers.some(p => p.kind !== 'ok');
        assert.equal(
          allRes.partial,
          directoryPartial || expectedAnyFailed,
          `round ${round}: partial flag must match directoryPartial || group failures`,
        );
        if (directoryPartial) assert.equal(allRes.discoveryPartial, true);
        if (directoryStale) assert.equal(allRes.discoveryStale, true);

        const queriedPeerIds = new Set(invokedCalls.map(c => c.deviceId));
        for (const peer of peers) {
          const shouldQuery =
            peer.kind === 'ok'
            || peer.kind === 'unsupported'
            || peer.kind === 'revoked'
            || peer.kind === 'timeout'
            || peer.kind === 'malformed';
          assert.equal(
            queriedPeerIds.has(peer.id),
            shouldQuery,
            `round ${round}: unexpected remote invoke for ${peer.id} (${peer.kind})`,
          );
        }
        assert.ok(
          invokedCalls.every(c => c.channel === 'maker:schedule:list'),
          `round ${round}: only maker:schedule:list may be invoked`,
        );

        for (const peer of expectedComputers) {
          const group = allRes.groups.find((g: any) => g.deviceId === peer.id);
          assert.ok(group, `round ${round}: missing group for ${peer.id}`);
          if (peer.kind === 'ok') {
            assert.equal(group.ok, true);
            const expectedRows = statusFilter
              ? peer.rows.filter(r => r.status === statusFilter)
              : peer.rows;
            assert.equal(group.data.length, expectedRows.length);
            for (const row of group.data) {
              if (row.targetSessionId) {
                assert.ok(String(row.targetSessionId).startsWith(`${peer.id}::`));
              }
            }
          } else {
            assert.equal(group.ok, false);
            const expectedCode =
              peer.kind === 'offline' ? 'REMOTE_DEVICE_OFFLINE'
              : peer.kind === 'peer-disabled' || peer.kind === 'local-disabled' ? 'REMOTE_DISABLED'
              : peer.kind === 'unsupported' ? 'REMOTE_UNSUPPORTED'
              : peer.kind === 'revoked' ? 'REMOTE_ACCESS_REVOKED'
              : peer.kind === 'timeout' ? 'REMOTE_TIMEOUT'
              : 'REMOTE_INVALID_RESPONSE';
            assert.equal(group.code, expectedCode, `round ${round}: wrong code for ${peer.kind}`);
          }
        }

        invokedCalls.length = 0;
        const selfRes = parseToolResult(await sched.call('schedule_list', { device: selfId }));
        assert.equal(selfRes.ok, true, `round ${round}: self physical deviceId should resolve locally`);
        assert.equal(selfRes.groups.length, 1);
        assert.equal(selfRes.groups[0].local, true);
        assert.equal(invokedCalls.length, 0);

        invokedCalls.length = 0;
        const foreignRes = parseToolResult(await sched.call('schedule_list', { device: `foreign-account-${round}` }));
        assert.equal(foreignRes.ok, false);
        assert.equal(
          foreignRes.code,
          directoryPartial ? 'DEVICE_DISCOVERY_FAILED' : 'DEVICE_NOT_FOUND',
          `round ${round}: foreign device lookup code mismatch`,
        );
        assert.equal(invokedCalls.length, 0);

        const targetPeerId = expectedComputers[0]?.id ?? 'remote-peer-x';
        invokedCalls.length = 0;
        const writeCalls: Array<[string, Record<string, unknown>]> = [
          ['schedule_create', {
            device: targetPeerId,
            name: 'forbidden',
            prompt: 'should not create',
            cronExpr: '0 9 * * *',
            timezone: 'UTC',
            recurring: true,
            agentKind: 'pi',
          }],
          ['schedule_update', { device: targetPeerId, id: 's1', name: 'renamed' }],
          ['schedule_pause', { device: targetPeerId, id: 's1' }],
          ['schedule_resume', { device: targetPeerId, id: 's1' }],
          ['schedule_delete', { device: targetPeerId, id: 's1' }],
        ];
        const [writeTool, writeArgs] = pick(next, writeCalls);
        const writeRes = parseToolResult(await sched.call(writeTool, writeArgs));
        assert.equal(writeRes.ok, false, `round ${round}: remote ${writeTool} must fail`);
        assert.equal(writeRes.code, 'REMOTE_UNSUPPORTED', `round ${round}: remote ${writeTool} must return REMOTE_UNSUPPORTED`);
        assert.equal(invokedCalls.length, 0, `round ${round}: remote ${writeTool} must send zero RPCs`);
        assert.equal(mutations.length, 0, `round ${round}: remote ${writeTool} must not mutate local scheduler`);
      } finally {
        await helper.close();
        await sched.close();
        service.close();
        confirmations.close();
      }
    }
  } finally {
    clearCurrentDbClient(db);
    sqlite.close();
  }
});

test('Node Host cross-device scheduler enforces caller isolation, account-switch TOCTOU, plugin gates, local-only fallback, and read-only capability descriptions', async () => {
  const { sqlite, db } = createMemoryDb(['owner-task', 'shared-task']);
  setCurrentDbClient(db, 'owner-1');
  let active = true;
  let canUseDeviceLink = true;
  let ownerGeneration = 1;
  const blockedSessions = new Set<string>(['shared-task']);
  let directoryCalls = 0;
  const invokeCalls: Array<{ deviceId: string; channel: string; args: unknown[] }> = [];
  let onDirectoryRead: (() => void) | null = null;
  let onInvokeRead: (() => void) | null = null;

  const { scheduler, mutations } = createFakeScheduler([
    makeScheduleRow('loc-1', { targetSessionId: 'owner-task' }),
  ]);
  const ghost = {
    enabled: true,
    dir: '/fixture/sched-plugin',
    approval: { state: 'approved' as const, revision: 'r1' },
    manifest: {
      schemaVersion: 3 as const,
      id: 'sched-plugin',
      name: 'SchedPlugin',
      version: '1.0.0',
      kind: 'chip' as const,
      entry: 'main.js',
      agent: { hostTools: ['scheduler', 'discovery'] },
    },
  };
  const confirmations = createHostConfirmations({ current: () => active });
  const service = createHostToolService({
    profileDir: '/fixture',
    ownerId: 'owner-1',
    owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration }),
    current: () => active,
    deviceId: () => 'host-linux-1',
    getGhost: id => (id === 'sched-plugin' ? ghost : null),
    getSession: () => undefined,
    confirmations,
    isSessionCallerBlocked: id => blockedSessions.has(id),
    scheduler: { getScheduler: () => scheduler },
    taskActions: { input: () => ({ key: 'owner-turn', ownerInput: true, boundary: 'b1' }) },
    crossDevice: {
      canUseDeviceLink: () => canUseDeviceLink,
      isBoundaryPending: () => !active,
      listDeviceDirectory: async () => {
        directoryCalls += 1;
        onDirectoryRead?.();
        return {
          devices: [
            makeDeviceView('host-linux-1', { isSelf: true, name: 'Linux Host' }),
            makeDeviceView('desktop-mac', { name: 'Mac Studio' }),
          ],
        };
      },
      captureAccess: () => {
        const capturedGen = ownerGeneration;
        const assertCurrent = () => {
          if (!active || capturedGen !== ownerGeneration) throw new Error('History owner changed');
        };
        assertCurrent();
        return assertCurrent;
      },
      invokeScheduleRead: async (deviceId, channel, args, options): Promise<InvokeResultPayload> => {
        options?.preSend?.();
        invokeCalls.push({ deviceId, channel, args });
        onInvokeRead?.();
        if (channel === 'maker:schedule:get') {
          return { ok: true, result: makeScheduleRow('rem-1', { targetSessionId: 'desk-sess-1' }) };
        }
        if (channel === 'maker:schedule:get-runtime-state') {
          return { ok: true, result: { deferredSchedules: [{ scheduleId: 'rem-1', count: 2, firstAt: 1000 }] } };
        }
        if (channel === 'maker:schedule:list-runs') {
          return { ok: true, result: [{ id: 'run-rem-1', status: 'success' }] };
        }
        return { ok: true, result: [makeScheduleRow('rem-1', { targetSessionId: 'desk-sess-1' })] };
      },
    },
    t: key => key,
  });

  const helper = service.providers.find(p => p.name === 'cindy_helper')!;
  const schedProvider = service.providers.find(p => p.name === 'cindy_scheduler')!;
  const ownerHelper = helper.toHostTools!({ agentKind: 'codex', workingDir: '', sessionId: 'owner-task' });
  const ownerSched = schedProvider.toHostTools!({ agentKind: 'codex', workingDir: '', sessionId: 'owner-task' });
  const sharedSched = schedProvider.toHostTools!({ agentKind: 'codex', workingDir: '', sessionId: 'shared-task' });
  const restrictedSched = schedProvider.toHostTools!({ agentKind: 'codex', workingDir: '', sessionId: 'missing-task' });

  try {
    const blockedAll = parseToolResult(await sharedSched.call('schedule_list', { device: 'all' }));
    assert.equal(blockedAll.ok, false);
    assert.equal(blockedAll.errorCode, 'PERMISSION_DENIED');
    assert.equal(directoryCalls, 0);
    assert.equal(invokeCalls.length, 0);

    const blockedPeer = parseToolResult(await sharedSched.call('schedule_list', { device: 'desktop-mac' }));
    assert.equal(blockedPeer.ok, false);
    assert.equal(blockedPeer.errorCode, 'PERMISSION_DENIED');
    assert.equal(directoryCalls, 0);

    const restrictedAll = parseToolResult(await restrictedSched.call('schedule_list', { device: 'all' }));
    assert.equal(restrictedAll.ok, false);
    assert.equal(directoryCalls, 0);

    const getRes = parseToolResult(await ownerSched.call('schedule_get', { id: 'rem-1', device: 'desktop-mac' }));
    assert.equal(getRes.ok, true);
    assert.equal(getRes.groups[0].data.targetSessionId, 'desktop-mac::desk-sess-1');
    assert.deepEqual(getRes.groups[0].data.deferral, { count: 2, firstAt: 1000 });

    const runsRes = parseToolResult(await ownerSched.call('schedule_list_runs', { scheduleId: 'rem-1', device: 'desktop-mac' }));
    assert.equal(runsRes.ok, true);
    assert.deepEqual(runsRes.groups[0].data, [{ id: 'run-rem-1', status: 'success' }]);

    const historyRemote = parseToolResult(await ownerHelper.call('list_sessions', { device: 'desktop-mac' }));
    assert.equal(historyRemote.ok, false);
    assert.equal(historyRemote.errorCode, 'REMOTE_UNSUPPORTED');

    const pluginList = parseToolResult(await service.request(
      'sched-plugin',
      { type: 'host-tool-request', server: 'cindy_scheduler', tool: 'schedule_list', args: { device: 'desktop-mac' } },
      () => true,
    ));
    assert.equal(pluginList.ok, true);
    assert.equal(pluginList.groups[0].deviceId, 'desktop-mac');

    const pluginWrite = parseToolResult(await service.request(
      'sched-plugin',
      { type: 'host-tool-request', server: 'cindy_scheduler', tool: 'schedule_delete', args: { id: 'rem-1', device: 'desktop-mac' } },
      () => true,
    ));
    assert.equal(pluginWrite.ok, false);
    assert.equal(pluginWrite.code, 'REMOTE_UNSUPPORTED');
    assert.equal(mutations.length, 0);

    ghost.manifest.agent.hostTools = ['discovery'];
    const deniedPlugin = parseToolResult(await service.request(
      'sched-plugin',
      { type: 'host-tool-request', server: 'cindy_scheduler', tool: 'schedule_list', args: { device: 'all' } },
      () => true,
    ));
    assert.equal(deniedPlugin.ok, false);
    assert.equal(deniedPlugin.errorCode, 'PERMISSION_DENIED');
    ghost.manifest.agent.hostTools = ['scheduler', 'discovery'];

    onDirectoryRead = () => { blockedSessions.add('owner-task'); };
    const escalated = parseToolResult(await ownerSched.call('schedule_list', { device: 'desktop-mac' }));
    assert.equal(escalated.ok, false);
    assert.equal(escalated.errorCode, 'PERMISSION_DENIED');
    onDirectoryRead = null;
    blockedSessions.delete('owner-task');

    onInvokeRead = () => { ownerGeneration += 1; };
    const raced = parseToolResult(await ownerSched.call('schedule_list', { device: 'desktop-mac' }));
    assert.equal(raced.ok, true);
    assert.equal(raced.partial, true);
    assert.equal(raced.groups[0].ok, false);
    assert.equal('data' in raced.groups[0], false);
    onInvokeRead = null;

    canUseDeviceLink = false;
    const localOnlyDevices = parseToolResult(await ownerHelper.call('host_devices', {}));
    assert.deepEqual(localOnlyDevices, {
      ok: true,
      devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
      crossDeviceAvailable: false,
    });
    const localSchedNoNote = parseToolResult(await ownerSched.call('schedule_list', {}));
    assert.equal(localSchedNoNote.ok, true);
    assert.equal(localSchedNoNote.scope, 'local');
    assert.equal('note' in localSchedNoNote, false);
    const degradedAll = parseToolResult(await ownerSched.call('schedule_list', { device: 'all' }));
    assert.equal(degradedAll.ok, true);
    assert.equal(degradedAll.partial, true);
    assert.equal(degradedAll.discoveryError, 'DEVICE_DISCOVERY_FAILED');
    assert.equal(degradedAll.groups.length, 1);
    assert.equal(degradedAll.groups[0].local, true);

    canUseDeviceLink = true;
    active = false;
    const staleDevices = parseToolResult(await ownerHelper.call('host_devices', {}));
    assert.equal(staleDevices.ok, false);
    const stalePluginDevices = parseToolResult(await service.request(
      'sched-plugin',
      { type: 'host-tool-request', server: 'cindy_helper', tool: 'host_devices', args: {} },
      () => true,
    ));
    assert.equal(stalePluginDevices.ok, false);
    assert.equal(stalePluginDevices.errorCode, 'PERMISSION_DENIED');
    const staleSched = parseToolResult(await ownerSched.call('schedule_list', { device: 'all' }));
    assert.equal(staleSched.ok, false);
  } finally {
    await ownerHelper.close();
    await ownerSched.close();
    await sharedSched.close();
    await restrictedSched.close();
    service.close();
    confirmations.close();
    clearCurrentDbClient(db);
    sqlite.close();
  }
});

async function until(read: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for loopback Device Link state');
    await nextTurn();
  }
}

test('real loopback Device Link wires Host host_devices and read-only cross-device schedule queries while enforcing toggles and channel allowlist', async (t: TestContext) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-sched-loopback-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'loopback-owner' });
  commitVolatileAppSession('cloud', 'loopback-owner', true);
  const { sqlite, db } = createMemoryDb(['owner-task']);
  setCurrentDbClient(db, 'loopback-owner');

  const settings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await settings.writeDeviceLinkSetting('agentNetEnabled', false);
  await settings.writeDeviceLinkSetting('remoteControlEnabled', true);

  const sockets = new Map<string, WebSocket>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const peerFrames: Array<{ dst: string; frame: Envelope }> = [];
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst) {
        peerFrames.push({ dst: frame.dst, frame });
        sockets.get(frame.dst)?.send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const relayUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;

  const peerInvokes: Array<{ peer: string; payload: InvokePayload }> = [];
  const startPeer = async (
    name: string,
    handler: (payload: InvokePayload) => InvokeResultPayload,
    linkMode: 'accept' | 'revoked' | 'toggle-off' = 'accept',
  ) => {
    const peer = new DeviceLinkClient({
      getWsUrl: () => relayUrl,
      getToken: async () => `synthetic-${name}`,
      getHello: () => ({
        deviceName: name,
        platform: 'darwin',
        appVersion: '0.1.198',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
    });
    const acceptedFromHost = new Set<string>();
    peer.onFrame(frame => {
      if (frame.kind === 'link-open') {
        if (linkMode === 'accept') {
          acceptedFromHost.add('host-1');
          peer.sendLinkAccept('host-1', frame.id!, {
            appVersion: '0.1.198',
            allowlistHash: 'fixture',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          });
        } else if (linkMode === 'revoked') {
          peer.closeLink('host-1', 'revoked', 'inbound');
        } else {
          peer.closeLink('host-1', 'toggle-off', 'inbound', frame.id);
        }
      } else if (frame.kind === 'invoke') {
        const payload = frame.payload as InvokePayload;
        if (!acceptedFromHost.has('host-1')) {
          peer.sendInvokeResult('host-1', frame.id!, {
            ok: false,
            error: { code: 'LINK_NOT_OPEN', message: 'link not open' },
          });
          return;
        }
        peerInvokes.push({ peer: name, payload });
        peer.sendInvokeResult('host-1', frame.id!, handler(payload));
      }
    });
    peer.start();
    await peer.waitUntilOnline(4_000);
    return peer;
  };

  const deskPeer = await startPeer('desk-mac', payload => {
    if (payload.channel === 'maker:schedule:list') {
      return { ok: true, result: [makeScheduleRow('desk-job-1', { targetSessionId: 'desk-session-1' })] };
    }
    if (payload.channel === 'maker:schedule:get') {
      return { ok: true, result: makeScheduleRow('desk-job-1', { targetSessionId: 'desk-session-1' }) };
    }
    if (payload.channel === 'maker:schedule:get-runtime-state') {
      return { ok: true, result: { deferredSchedules: [] } };
    }
    if (payload.channel === 'maker:schedule:list-runs') {
      return { ok: true, result: [{ id: 'desk-run-1', status: 'success' }] };
    }
    return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: payload.channel } };
  });
  const oldPeer = await startPeer('old-pc', () => ({
    ok: false,
    error: { code: 'CHANNEL_NOT_ALLOWED', message: 'older version' },
  }));
  const revokedPeer = await startPeer('revoked-pc', () => ({ ok: true, result: [] }), 'revoked');

  const directoryViews: DeviceView[] = [
    {
      deviceId: 'host-1',
      name: 'Headless Linux',
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      isSelf: true,
    },
    {
      deviceId: 'desk-mac',
      name: 'Desktop Mac',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      isSelf: false,
    },
    {
      deviceId: 'old-pc',
      name: 'Old PC',
      platform: 'win32',
      app: 'cindy',
      appVersion: '0.1.100',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      isSelf: false,
    },
    {
      deviceId: 'revoked-pc',
      name: 'Revoked PC',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      isSelf: false,
    },
    {
      deviceId: 'offline-pc',
      name: 'Offline PC',
      platform: 'win32',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: false,
      busy: false,
      remoteControlEnabled: true,
      isSelf: false,
    },
    {
      deviceId: 'phone-1',
      name: 'Phone',
      platform: 'ios',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      isSelf: false,
    },
  ];

  const noWrite = () => { assert.fail('Unexpected inbound write handler invoked'); };
  const hostLink = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: '0.1.198',
    settingsAuthority: 'host',
    getWsUrl: () => relayUrl,
    getToken: async () => 'synthetic-host-1',
    canRegister: () => true,
    listAccountDeviceViews: async () => ({ devices: directoryViews, accountDirectory: true }),
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    disableShareAvailability: noWrite,
    send: noWrite,
    preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite,
    publish: noWrite,
    closeRuntimeSession: noWrite,
    atContext: noWrite,
    abortRuntimeSession: noWrite,
    onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });

  const { scheduler } = createFakeScheduler([makeScheduleRow('host-local-1')]);
  const confirmations = createHostConfirmations({ current: () => true });

  const service = createHostToolService({
    profileDir: profile,
    ownerId: 'loopback-owner',
    owner: () => ({ dataOwnerId: 'loopback-owner', ownerGeneration: 1 }),
    current: () => true,
    deviceId: () => 'host-1',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations,
    scheduler: { getScheduler: () => scheduler },
    taskActions: { input: () => ({ key: 'owner-turn', ownerInput: true, boundary: 'lb' }) },
    crossDevice: {
      canUseDeviceLink: () => hostLink.canUseAccountDeviceDirectory(),
      isBoundaryPending: () => false,
      listDeviceDirectory: () => hostLink.listAccountDeviceDirectory(),
      captureAccess: () => () => {},
      invokeScheduleRead: (peer, channel, args, options) =>
        hostLink.invokeSameAccountScheduleRead(peer, channel, args, options),
    },
    t: key => key,
  });

  const helper = service.providers.find(p => p.name === 'cindy_helper')!.toHostTools!({
    agentKind: 'codex', workingDir: '', sessionId: 'owner-task',
  });
  const sched = service.providers.find(p => p.name === 'cindy_scheduler')!.toHostTools!({
    agentKind: 'codex', workingDir: '', sessionId: 'owner-task',
  });

  t.after(async () => {
    await helper.close();
    await sched.close();
    service.close();
    confirmations.close();
    await hostLink.stop();
    deskPeer.stop();
    oldPeer.stop();
    revokedPeer.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await until(() => hostLink.state().status === 'online');

  const devicesRes = parseToolResult(await helper.call('host_devices', {}));
  assert.equal(devicesRes.ok, true);
  assert.equal(devicesRes.crossDeviceAvailable, true);
  assert.deepEqual(
    devicesRes.devices.map((d: any) => [d.deviceId, d.available, d.unavailableReason]),
    [
      ['local', true, undefined],
      ['desk-mac', true, undefined],
      ['old-pc', true, undefined],
      ['revoked-pc', true, undefined],
      ['offline-pc', false, 'REMOTE_DEVICE_OFFLINE'],
    ],
  );

  const allRes = parseToolResult(await sched.call('schedule_list', { device: 'all' }));
  assert.equal(allRes.ok, true);
  assert.equal(allRes.partial, true);
  assert.deepEqual(
    allRes.groups.map((g: any) => [g.deviceId, g.ok, g.code]),
    [
      ['local', true, undefined],
      ['desk-mac', true, undefined],
      ['old-pc', false, 'REMOTE_UNSUPPORTED'],
      ['revoked-pc', false, 'REMOTE_ACCESS_REVOKED'],
      ['offline-pc', false, 'REMOTE_DEVICE_OFFLINE'],
    ],
  );
  assert.equal(allRes.groups[1].data[0].id, 'desk-job-1');
  assert.equal(allRes.groups[1].data[0].targetSessionId, 'desk-mac::desk-session-1');
  assert.equal(peerFrames.some(f => f.dst === 'desk-mac' && f.frame.kind === 'link-open'), true);
  assert.equal(peerFrames.some(f => f.dst === 'revoked-pc' && f.frame.kind === 'link-open'), true);
  assert.deepEqual(
    peerFrames
      .filter(f => f.dst === 'revoked-pc' && f.frame.kind === 'invoke')
      .map(f => (f.frame.payload as InvokePayload | undefined)?.channel)
      .filter(channel => typeof channel === 'string' && channel.startsWith('maker:schedule:')),
    [],
  );

  const singleRes = parseToolResult(await sched.call('schedule_list', { device: 'desk-mac' }));
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.partial, false);
  assert.equal(singleRes.groups[0].data[0].id, 'desk-job-1');

  const getRes = parseToolResult(await sched.call('schedule_get', { id: 'desk-job-1', device: 'desk-mac' }));
  assert.equal(getRes.ok, true);
  assert.equal(getRes.groups[0].data.targetSessionId, 'desk-mac::desk-session-1');

  const runsRes = parseToolResult(await sched.call('schedule_list_runs', { scheduleId: 'desk-job-1', device: 'desk-mac' }));
  assert.equal(runsRes.ok, true);
  assert.deepEqual(runsRes.groups[0].data, [{ id: 'desk-run-1', status: 'success' }]);

  const invokesBeforeBlocked = peerInvokes.length;
  for (const forbiddenChannel of [
    'maker:schedule:create',
    'maker:schedule:update',
    'maker:schedule:delete',
    'maker:schedule:run-now',
    'local-db:sessions:list',
    'maker:get-capabilities',
  ]) {
    const blocked = await hostLink.invokeSameAccountScheduleRead('desk-mac', forbiddenChannel, []);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ok === false && blocked.error.code, 'CHANNEL_NOT_ALLOWED');
  }
  assert.equal(peerInvokes.length, invokesBeforeBlocked);

  await assert.rejects(
    () => hostLink.invokeSameAccountScheduleRead(providerShareHostPeer('share-1', 'desk-mac'), 'maker:schedule:list', []),
    error => error instanceof DeviceLinkError && error.code === 'ACCESS_REVOKED',
  );
  await assert.rejects(
    () => hostLink.invokeSameAccountScheduleRead('host-1', 'maker:schedule:list', []),
    error => error instanceof DeviceLinkError && error.code === 'ACCESS_REVOKED',
  );

  await settings.writeDeviceLinkSetting('disabledControlDeviceIds', ['desk-mac']);
  const disabledRes = parseToolResult(await sched.call('schedule_list', { device: 'desk-mac' }));
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.partial, true);
  assert.equal(disabledRes.groups[0].code, 'REMOTE_DISABLED');
  assert.equal(peerInvokes.length, invokesBeforeBlocked);

  await settings.writeDeviceLinkSetting('disabledControlDeviceIds', []);
  await settings.writeDeviceLinkSetting('remoteControlEnabled', false);
  assert.equal(hostLink.canUseAccountDeviceDirectory(), false);
  const toggleOffDevices = parseToolResult(await helper.call('host_devices', {}));
  assert.equal(toggleOffDevices.crossDeviceAvailable, false);
  await assert.rejects(
    () => hostLink.invokeSameAccountScheduleRead('desk-mac', 'maker:schedule:list', []),
    error => error instanceof DeviceLinkError && error.code === 'REMOTE_DISABLED',
  );
  assert.equal(peerInvokes.length, invokesBeforeBlocked);
});
