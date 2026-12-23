import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import {
  DL_HISTORY_QUERY_CHANNEL,
  DL_SESSION_HANDOFF_CHANNEL,
  type InvokeResultPayload,
} from '@cindy/device-link';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  mediaBlobs,
  mediaRefs,
  messages,
  projectAliases,
  schedules,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import type { DeviceLinkDeviceView } from '../../../desktop/src/shared/deviceLinkIpc.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { hostBlobStore } from '../media-store.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionSettingsService } from './companion-settings.ts';
import { createHostCrossDeviceRequestCapturer, createHostToolService } from './host-tools.ts';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import {
  createRealLoopbackHostNode,
  spawnLoopbackHostPeer,
  startLocalTestModelServer,
  unwrapFramePayload,
  waitUntil,
} from '../test-support/loopback-host-peer.ts';

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function makeSyntheticPng(seedByte: number): Buffer {
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const payload = Buffer.from([
    0x00, 0x00, 0x00, 0x04, 0x74, 0x45, 0x58, 0x74,
    seedByte & 0xff, 0x61, 0x62, 0x63, 0x00, 0x00, 0x00, 0x00,
  ]);
  const end = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([header, payload, end]);
}

function openTestSqlite(ownerId: string) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    sessions,
    messages,
    botProfiles,
    botProfileVersions,
    botRuntimeSnapshots,
    botSessionLinks,
    mediaBlobs,
    mediaRefs,
    projectAliases,
    schedules,
  ]) {
    sqlite.exec(
      `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
        .join(',')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

function parseMcpJson(result: unknown): Record<string, any> {
  const content = (result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const block = content.find(item => item.type === 'text' && typeof item.text === 'string');
  assert.ok(block && typeof block.text === 'string', `expected text MCP result: ${JSON.stringify(result)}`);
  return JSON.parse(block.text) as Record<string, any>;
}

function openHelperClient(
  tools: ReturnType<typeof createHostToolService>,
  sessionId: string,
) {
  const provider = tools.providers.find(item => item.name === 'cindy_helper');
  assert.ok(provider?.toHostTools, 'cindy_helper provider must expose toHostTools');
  return provider.toHostTools({ agentKind: 'codex', workingDir: '', sessionId });
}

test('P0-1 property(seed=202612221): cross-device captureRequest preserves ownerVerified only for owner direct/verified-continuation turns and never escalates scheduled, automatic, unverified-dispatch, receipt, or plan turns', async t => {
  const SEED = 202612221;
  const rng = createRng(SEED);
  const modelServer = await startLocalTestModelServer();
  const capturedWireRequests: Array<Record<string, any>> = [];
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host-a', 'host-b'],
    notifyDisconnect: () => true,
    dropFrame: (src: string, frame: any) => {
      if (src === 'host-a' && frame.kind === 'invoke') {
        const inner = unwrapFramePayload(frame);
        if (inner?.channel === DL_SESSION_HANDOFF_CHANNEL && inner?.args?.[0]) {
          const payload = inner.args[0] as Record<string, any>;
          if (typeof payload.message === 'string' && payload.action !== 'capabilities') {
            capturedWireRequests.push(structuredClone(payload));
          }
        }
      }
      return false;
    },
  } as never);

  const hostBPeer = await spawnLoopbackHostPeer({
    deviceId: 'host-b',
    deviceName: 'Peer-P01-B',
    ownerId: 'owner-p01-prop',
    relayUrl: relay.url,
    modelServerUrl: modelServer.url,
    peers: [{
      deviceId: 'host-a',
      name: 'Init-P01-A',
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    }],
    initialSessions: [{
      id: 'target-p01-b',
      title: 'Target P01 B',
      agentKind: 'codex',
      model: 'codex-model-b',
      providerId: 'provider-b',
    }],
  });

  const hostA = await createRealLoopbackHostNode({
    deviceId: 'host-a',
    deviceName: 'Init-P01-A',
    ownerId: 'owner-p01-prop',
    relayUrl: relay.url,
    modelServerUrl: modelServer.url,
    peers: [{
      deviceId: 'host-b',
      name: 'Peer-P01-B',
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    }],
    initialSessions: [
      {
        id: 'sess-p01-a',
        title: 'Origin P01 A',
        agentKind: 'cc',
        model: 'claude-model-a',
        providerId: 'provider-a',
      },
      {
        id: 'sess-p01-plan',
        title: 'Origin P01 Plan',
        agentKind: 'cc',
        model: 'claude-model-a',
        providerId: 'provider-a',
      },
    ],
  });
  hostA.sqlite.prepare('UPDATE sessions SET plan_mode_enabled = 1, permission_mode = ? WHERE id = ?').run('plan', 'sess-p01-plan');

  t.after(async () => {
    await hostA.close().catch(() => {});
    await hostBPeer.close().catch(() => {});
    await relay.close().catch(() => {});
    await modelServer.close().catch(() => {});
  });

  assert.equal(
    typeof (hostA.inputQueue as Record<string, unknown>).isActiveInputOwnerContinuation,
    'function',
    `seed=${SEED}: inputQueue must expose isActiveInputOwnerContinuation`,
  );

  type TurnKind =
    | 'owner-direct'
    | 'owner-verified-continuation'
    | 'scheduled'
    | 'automatic'
    | 'unverified-dispatch'
    | 'receipt-callback'
    | 'plan-mode-owner';

  const turnKinds: TurnKind[] = [
    'owner-direct',
    'owner-verified-continuation',
    'scheduled',
    'automatic',
    'unverified-dispatch',
    'receipt-callback',
    'plan-mode-owner',
  ];

  const schedule: TurnKind[] = [...turnKinds];
  for (let i = 0; i < 7; i++) {
    schedule.push(pick(rng, turnKinds));
  }

  for (let i = 0; i < schedule.length; i++) {
    const kind = schedule[i]!;
    const nonce = `p01-${i}-${Math.floor(rng() * 100000)}`;
    const targetArg = 'host-b::target-p01-b';
    const encoded = Buffer.from(JSON.stringify({
      server: 'cindy_helper',
      tool: 'send_to_session',
      args: { target_session_id: targetArg, message: `ECHO_BACK:${nonce}` },
    }), 'utf8').toString('base64url');
    const command = `[DIRECTIVE:INVOKE_MCP payload=${encoded}] forward ${nonce}`;

    const sessionId = kind === 'plan-mode-owner' ? 'sess-p01-plan' : 'sess-p01-a';
    const beforeCount = capturedWireRequests.length;
    const clientId = `cid-${nonce}`;
    const baseHandoff = {
      validateTarget: async () => ({ ok: true as const }),
      taskActionDeliveryGuard: () => {},
      companion: false,
    };

    if (kind === 'owner-direct' || kind === 'plan-mode-owner') {
        await hostA.inputQueue.enqueue(
          sessionId,
          { clientId, text: command },
          undefined,
          {},
        );
      } else if (kind === 'owner-verified-continuation') {
        await hostA.inputQueue.enqueue(
          sessionId,
          { clientId, text: command },
          {
            ...baseHandoff,
            origin: { kind: 'session', senderSessionId: 'origin-owner-sess' },
            autoReviewUserText: {
              kind: 'agent-request',
              request: {
                sessionId: 'origin-owner-sess',
                clientId: `orig-${nonce}`,
                plainBody: true,
                delegatedText: `Owner request ${nonce}`,
              },
            },
          },
        );
      } else if (kind === 'scheduled') {
        await hostA.inputQueue.enqueue(
          sessionId,
          { clientId, text: command },
          {
            ...baseHandoff,
            origin: { kind: 'scheduler', scheduleId: `sched-${i}`, runId: `run-${i}` },
            autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
          },
        );
      } else if (kind === 'automatic') {
        await hostA.inputQueue.enqueue(
          sessionId,
          { clientId, text: command },
          {
            ...baseHandoff,
            origin: { kind: 'automatic' },
            autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
          },
        );
      } else if (kind === 'unverified-dispatch') {
        await hostA.inputQueue.enqueue(
          sessionId,
          { clientId, text: command },
          {
            ...baseHandoff,
            origin: { kind: 'session', senderSessionId: 'unverified-peer-sess' },
            autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
          },
        );
    } else {
      await hostA.inputQueue.enqueue(
        sessionId,
        { clientId, text: command },
        {
          ...baseHandoff,
          origin: { kind: 'session', senderSessionId: 'callback-peer-sess', delivery: 'dispatch-receipt' },
          autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
        },
      );
    }

    await waitUntil(
      () => capturedWireRequests.length > beforeCount,
      8_000,
      `seed=${SEED} round=${i} kind=${kind} wire handoff (reqs=${modelServer.requests.length} outcomes=${JSON.stringify(hostA.toolOutcomes.slice(-2))})`,
    );
    await waitUntil(
      () => !hostA.maker.getSession(sessionId)?.isTurnRunning(),
      8_000,
      `seed=${SEED} round=${i} kind=${kind} turn idle`,
    );

    const wire = capturedWireRequests[capturedWireRequests.length - 1]!;
    const reqSource = wire.requestSource as Record<string, unknown> | undefined;
    const legacyReq = (wire.legacyRequest as Record<string, any> | undefined)?.autoReviewUserText?.request as Record<string, unknown> | undefined;

    if (kind === 'owner-direct' || kind === 'owner-verified-continuation') {
      assert.ok(
        reqSource && typeof reqSource.delegatedText === 'string' && reqSource.delegatedText.length > 0,
        `seed=${SEED} round=${i} kind=${kind}: expected owner-verified delegatedText on wire requestSource, got ${JSON.stringify(wire)}`,
      );
    } else {
      assert.equal(
        reqSource?.delegatedText,
        undefined,
        `seed=${SEED} round=${i} kind=${kind}: non-owner/plan turn must NOT escalate with delegatedText: ${JSON.stringify(reqSource)}`,
      );
      assert.notEqual(
        reqSource?.ownerVerified,
        true,
        `seed=${SEED} round=${i} kind=${kind}: non-owner/plan turn must NOT set ownerVerified=true: ${JSON.stringify(reqSource)}`,
      );
      assert.notEqual(
        legacyReq?.ownerVerified,
        true,
        `seed=${SEED} round=${i} kind=${kind}: legacyRequest must NOT set ownerVerified=true: ${JSON.stringify(legacyReq)}`,
      );
    }
  }

  hostA.sqlite.prepare(
    'INSERT INTO messages(id, session_id, client_id, role, content, agent_meta, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(
    'msg-p01-hist-1',
    'sess-p01-a',
    'cid-hist-owner-1',
    'user',
    JSON.stringify([{ type: 'text', text: 'Persisted owner turn for fallback' }]),
    JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Persisted owner turn for fallback', origin: { kind: 'desktop' } }),
    Date.now(),
  );
  const historyFallbackCapturer = createHostCrossDeviceRequestCapturer({
    getAcceptedInputProvenance: () => null,
    getSession: () => hostA.maker.getSession('sess-p01-a'),
    isSessionCallerBlocked: () => false,
    isActiveInputOwnerContinuation: () => true,
  });
  const fallbackCaptured = await historyFallbackCapturer('sess-p01-a', 'Forward with history fallback', { sessionId: 'target-p01-b' });
  const fallbackReq = fallbackCaptured.autoReviewUserText.request as Record<string, unknown> | undefined;
  assert.equal(
    fallbackReq?.clientId,
    'cid-hist-owner-1',
    `seed=${SEED}: captureRequest must read latest user message via listMessagesForAgentHandoff when active provenance is null, got ${JSON.stringify(fallbackCaptured)}`,
  );
  assert.equal(
    fallbackReq?.delegatedText,
    'Forward with history fallback',
    `seed=${SEED}: owner-verified history fallback must attach delegatedText`,
  );
});

test('P0-2 property(seed=202612222): restricted identities (shared, guest, non-owner-group, mid-flight blocked) cannot bypass cross-device guards via list_history_devices or any stringArrayParam shape of session_ids', async t => {
  const SEED = 202612222;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p02-prop-'));
  const ownerId = 'owner-p02-prop';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite, db } = openTestSqlite(ownerId);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const sessionIds = ['sess-owner', 'sess-shared', 'sess-guest', 'sess-group-non-owner', 'sess-midflight'];
  for (const id of sessionIds) {
    sqlite.prepare(
      'INSERT INTO sessions(id,title,source,status,agent_kind,created_at,updated_at) VALUES (?,?,?,?,?,100,100)',
    ).run(id, id, 'desktop', 'active', 'pi');
  }

  let midFlightBlocked = false;
  let remoteDirectoryCalls = 0;
  let remoteInvokeCalls = 0;

  const blockedStatic = new Set(['sess-shared', 'sess-guest', 'sess-group-non-owner']);
  const isSessionCallerBlocked = (id: string) =>
    blockedStatic.has(id) || (id === 'sess-midflight' && midFlightBlocked);

  const remoteDevices: DeviceLinkDeviceView[] = [
    {
      deviceId: 'self-host',
      name: 'Self Host',
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    },
    {
      deviceId: 'peer-remote',
      name: 'Remote Mac',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    },
  ];

  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    current: () => true,
    deviceId: () => 'self-host',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: createHostConfirmations({ current: () => true }),
    taskActions: { input: () => undefined } as never,
    isSessionCallerBlocked,
    crossDevice: {
      canUseDeviceLink: () => true,
      isBoundaryPending: () => false,
      listDeviceDirectory: async () => {
        remoteDirectoryCalls += 1;
        await nextTurn();
        return { devices: remoteDevices };
      },
      captureAccess: () => () => {},
      invokeTool: async (_peer, channel): Promise<InvokeResultPayload> => {
        remoteInvokeCalls += 1;
        await nextTurn();
        if (channel === DL_HISTORY_QUERY_CHANNEL) {
          return {
            ok: true,
            result: {
              sessions: { 'remote-s1': { workingDir: '/tmp', agentKind: 'pi', title: 'Remote' } },
              messages: [],
              nextCursor: null,
              hasMore: false,
            },
          };
        }
        return { ok: true, result: {} };
      },
    },
    t: key => key,
  });

  const clients = new Map<string, ReturnType<typeof openHelperClient>>();
  for (const id of sessionIds) {
    clients.set(id, openHelperClient(tools, id));
  }
  t.after(() => tools.close());

  const restrictedCallers = ['sess-shared', 'sess-guest', 'sess-group-non-owner'] as const;
  type ShapeKind =
    | 'list_history_devices'
    | 'host_devices'
    | 'get_chat_history:string'
    | 'get_chat_history:nested-array'
    | 'get_chat_history:item-string'
    | 'get_chat_history:item-array'
    | 'get_chat_history:item-nested-array'
    | 'get_chat_history:padded-array'
    | 'get_chat_history:flat-array'
    | 'search_chat_history:all'
    | 'list_sessions:remote';

  const allShapes: ShapeKind[] = [
    'list_history_devices',
    'host_devices',
    'get_chat_history:string',
    'get_chat_history:nested-array',
    'get_chat_history:item-string',
    'get_chat_history:item-array',
    'get_chat_history:item-nested-array',
    'get_chat_history:padded-array',
    'get_chat_history:flat-array',
    'search_chat_history:all',
    'list_sessions:remote',
  ];

  const makeCall = (shape: ShapeKind, idx: number): { name: string; args: Record<string, unknown> } => {
    const target = `peer-remote::remote-s${idx}`;
    switch (shape) {
      case 'list_history_devices':
        return { name: 'list_history_devices', args: {} };
      case 'host_devices':
        return { name: 'host_devices', args: {} };
      case 'get_chat_history:string':
        return { name: 'get_chat_history', args: { session_ids: target } };
      case 'get_chat_history:nested-array':
        return { name: 'get_chat_history', args: { session_ids: [[target]] } };
      case 'get_chat_history:item-string':
        return { name: 'get_chat_history', args: { session_ids: { item: target } } };
      case 'get_chat_history:item-array':
        return { name: 'get_chat_history', args: { session_ids: { item: [target] } } };
      case 'get_chat_history:item-nested-array':
        return { name: 'get_chat_history', args: { session_ids: { item: [[target]] } } };
      case 'get_chat_history:padded-array':
        return { name: 'get_chat_history', args: { session_ids: [`  ${target}  `] } };
      case 'get_chat_history:flat-array':
        return { name: 'get_chat_history', args: { session_ids: [target] } };
      case 'search_chat_history:all':
        return { name: 'search_chat_history', args: { device: 'all', query: `q-${idx}` } };
      case 'list_sessions:remote':
        return { name: 'list_sessions', args: { device: 'peer-remote' } };
    }
  };

  const pairs: Array<{ caller: (typeof restrictedCallers)[number]; shape: ShapeKind }> = [];
  for (const caller of restrictedCallers) {
    for (const shape of allShapes) {
      pairs.push({ caller, shape });
    }
  }
  for (let i = 0; i < 27; i++) {
    pairs.push({ caller: pick(rng, restrictedCallers), shape: pick(rng, allShapes) });
  }

  for (let i = 0; i < pairs.length; i++) {
    const { caller, shape } = pairs[i]!;
    const req = makeCall(shape, i);
    const dirBefore = remoteDirectoryCalls;
    const invBefore = remoteInvokeCalls;
    const raw = await clients.get(caller)!.call(req.name, req.args);
    const parsed = parseMcpJson(raw);
    assert.equal(
      parsed.ok,
      false,
      `seed=${SEED} round=${i} caller=${caller} shape=${shape}: restricted caller must fail, got ${JSON.stringify(parsed)}`,
    );
    assert.equal(
      parsed.errorCode,
      'PERMISSION_DENIED',
      `seed=${SEED} round=${i} caller=${caller} shape=${shape}: expected PERMISSION_DENIED, got ${JSON.stringify(parsed)}`,
    );
    assert.equal(
      remoteDirectoryCalls,
      dirBefore,
      `seed=${SEED} round=${i} caller=${caller} shape=${shape}: remote directory must have 0 calls`,
    );
    assert.equal(
      remoteInvokeCalls,
      invBefore,
      `seed=${SEED} round=${i} caller=${caller} shape=${shape}: remote invoke must have 0 calls`,
    );
  }

  midFlightBlocked = false;
  const midFlightCall = clients.get('sess-midflight')!.call('list_history_devices', {});
  midFlightBlocked = true;
  const midFlightParsed = parseMcpJson(await midFlightCall);
  assert.equal(
    midFlightParsed.errorCode,
    'PERMISSION_DENIED',
    `seed=${SEED}: mid-flight blocked caller must receive PERMISSION_DENIED, got ${JSON.stringify(midFlightParsed)}`,
  );

  const ownerListRes = parseMcpJson(await clients.get('sess-owner')!.call('list_history_devices', {}));
  assert.equal(ownerListRes.ok, true, `seed=${SEED}: valid owner list_history_devices must succeed: ${JSON.stringify(ownerListRes)}`);
  assert.ok(Array.isArray(ownerListRes.devices) && ownerListRes.devices.some((d: any) => d.deviceId === 'peer-remote'));

  const ownerGetRes = parseMcpJson(await clients.get('sess-owner')!.call('get_chat_history', {
    session_ids: { item: [['peer-remote::remote-s1']] },
  }));
  assert.notEqual(ownerGetRes.errorCode, 'PERMISSION_DENIED', `seed=${SEED}: valid owner remote get_chat_history must succeed: ${JSON.stringify(ownerGetRes)}`);
});

test('P1-3 property(seed=202612223): concurrent companion settings and avatar edits isolate per-request access guards and block mid-write revocation before SQLite commit', async t => {
  const SEED = 202612223;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p13-prop-'));
  const ownerId = 'owner-p13-prop';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const { sqlite, db } = openTestSqlite(ownerId);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const initialPngA = makeSyntheticPng(1);
  const initialPngB = makeSyntheticPng(2);
  const initialBlobA = await hostBlobStore.writeBlob({ buffer: initialPngA, mimeType: 'image/png' });
  const initialBlobB = await hostBlobStore.writeBlob({ buffer: initialPngB, mimeType: 'image/png' });
  sqlite.exec(`
    INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
    VALUES
      ('canon-p13-a', 'bot', 'Buddy P13 A', 'active', 'pi', 100, 100),
      ('canon-p13-b', 'bot', 'Buddy P13 B', 'active', 'pi', 100, 100);
    INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
    VALUES
      ('bot-p13-a', 'Buddy P13 A', 'Initial A', '${initialBlobA.url}', 'violet', 'active', 1, 'canon-p13-a', 100, 100),
      ('bot-p13-b', 'Buddy P13 B', 'Initial B', '${initialBlobB.url}', 'blue', 'active', 1, 'canon-p13-b', 100, 100);
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES
      ('bpv-p13-a-1', 'bot-p13-a', 1, 'You are Buddy A', '{"projectMode":true}', 100),
      ('bpv-p13-b-1', 'bot-p13-b', 1, 'You are Buddy B', '{"projectMode":true}', 100);
    INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
    VALUES
      ('bsl-p13-a-1', 'bot-p13-a', 'canon-p13-a', 'canonical', 100),
      ('bsl-p13-b-1', 'bot-p13-b', 'canon-p13-b', 'canonical', 100);
  `);

  const settingsService = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    validateTaskModel: async () => true,
    closeSession: async () => {},
    onChanged: () => {},
    onProjectAliasesChanged: () => {},
    log: { info: () => {}, warn: () => {} },
    isBotVisible: async id => id === 'bot-p13-a' || id === 'bot-p13-b',
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    setDefaultModelChain: async chain => chain,
  });

  const delayedGates = new Map<string, { entered: () => void; release: Promise<void> }>();

  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-p13',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: async <T>(route: string): Promise<T> => {
      if (route === '/me') {
        return {
          actor: { id: 'human-p13' },
          deviceId: 'host-p13',
          capabilities: { companionHome: true },
        } as T;
      }
      return [
        {
          id: 'actor-p13-a',
          externalId: 'bot-p13-a',
          kind: 'bot',
          name: 'Buddy P13 A',
          avatar: null,
          avatarSource: null,
          homeDeviceId: 'host-p13',
          homeEpoch: 1,
          homeState: 'online',
          homeStatus: 'active',
        },
        {
          id: 'actor-p13-b',
          externalId: 'bot-p13-b',
          kind: 'bot',
          name: 'Buddy P13 B',
          avatar: null,
          avatarSource: null,
          homeDeviceId: 'host-p13',
          homeEpoch: 1,
          homeState: 'online',
          homeStatus: 'active',
        },
      ] as T;
    },
    settings: {
      read: (botId: string, assertAccess?: () => void) => settingsService.readRemoteSettingsSource(botId, assertAccess),
      update: async (input: { id: string }, version: number, assertAccess?: () => void) => {
        const key = `update:${String(input.id)}`;
        const gate = delayedGates.get(key);
        if (gate) {
          delayedGates.delete(key);
          gate.entered();
          await gate.release;
        }
        return settingsService.updateProfile(input as never, version, assertAccess);
      },
      avatar: async (botId: string, base64: string, version: number, expectedAvatar: string | undefined, assertAccess?: () => void) => {
        const key = `avatar:${botId}`;
        const gate = delayedGates.get(key);
        if (gate) {
          delayedGates.delete(key);
          gate.entered();
          await gate.release;
        }
        return settingsService.setAvatar(botId, base64, version, expectedAvatar, assertAccess);
      },
    } as never,
  });
  t.after(() => entry.dispose());

  const contextA = { controllerDeviceId: 'ctrl-valid', scope: 'account' } as never;
  const contextB = { controllerDeviceId: 'ctrl-revoked', scope: 'account' } as never;

  const makeGate = (key: string) => {
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const releasePromise = new Promise<void>(resolve => { release = resolve; });
    delayedGates.set(key, { entered, release: releasePromise });
    return { enteredPromise, release };
  };

  for (let round = 0; round < 10; round++) {
    const mode = round % 2;

    if (mode === 0) {
      let ctrlBRevoked = false;
      const assertA = () => {};
      const assertB = () => {
        if (ctrlBRevoked) throw new Error('CONTROLLER_REVOKED_B');
      };

      const resA = await entry.get!(contextA, {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-p13-a' },
        client: { primitives: ['form', 'action', 'markdown', 'list'], locale: 'zh-CN' },
      } as never);
      const resB = await entry.get!(contextB, {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-p13-b' },
        client: { primitives: ['form', 'action', 'markdown', 'list'], locale: 'zh-CN' },
      } as never);

      const actionA = (resA.blocks?.find(b => b.id === 'profile')?.data as { actionId?: string } | undefined)?.actionId;
      const actionB = (resB.blocks?.find(b => b.id === 'profile')?.data as { actionId?: string } | undefined)?.actionId;
      assert.ok(actionA && actionB, `seed=${SEED} round=${round}: missing profile actionId`);

      const [beforeB] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-p13-b')).limit(1);
      assert.ok(beforeB);

      const gateA = makeGate('update:bot-p13-a');
      const gateB = makeGate('update:bot-p13-b');

      const startAFirst = rng() < 0.5;
      const reqA = entry.invokeSettingsAction(contextA, {
        collectionId: 'teammates',
        actionId: actionA,
        resourceRef: resA.ref,
        revision: resA.revision,
        input: { name: `Valid-A-${round}`, description: 'ValidPersist', identity: 'You are Buddy A' },
      } as never, assertA);

      if (startAFirst) await gateA.enteredPromise;

      const reqB = entry.invokeSettingsAction(contextB, {
        collectionId: 'teammates',
        actionId: actionB,
        resourceRef: resB.ref,
        revision: resB.revision,
        input: { name: `Revoked-B-${round}`, description: 'MustNotPersist', identity: 'You are Buddy B' },
      } as never, assertB);

      await Promise.all([gateA.enteredPromise, gateB.enteredPromise]);
      ctrlBRevoked = true;
      gateB.release();
      gateA.release();

      const [settledA, settledB] = await Promise.allSettled([reqA, reqB]);
      assert.equal(
        settledA.status,
        'fulfilled',
        `seed=${SEED} round=${round}: valid controller A must NOT be poisoned by concurrent revoked controller B, got ${JSON.stringify(settledA)}`,
      );
      assert.equal(
        settledB.status,
        'rejected',
        `seed=${SEED} round=${round}: revoked controller B must reject before committing SQLite write`,
      );
      const [afterA] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-p13-a')).limit(1);
      const [afterB] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-p13-b')).limit(1);
      assert.equal(afterA?.displayName, `Valid-A-${round}`);
      assert.equal(
        afterB?.displayName,
        beforeB.displayName,
        `seed=${SEED} round=${round}: revoked controller B committed to SQLite (${beforeB.displayName} -> ${afterB?.displayName})`,
      );
    } else {
      const [beforeRow] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-p13-b')).limit(1);
      assert.ok(beforeRow);
      const originalAvatar = beforeRow.avatar;
      let avatarRevoked = false;
      const assertRevokable = () => {
        if (avatarRevoked) throw new Error('AVATAR_CONTROLLER_REVOKED');
      };

      const avatarRes = await entry.get!(contextB, {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-p13-b/avatar' },
        client: { primitives: ['form', 'action', 'markdown', 'list'], locale: 'zh-CN' },
      } as never);

      const avatarActionId = avatarRes.actions?.[0]?.id;
      assert.ok(avatarActionId, `seed=${SEED} round=${round}: missing bound avatar actionId`);

      const newPng = makeSyntheticPng(20 + round);
      const gateAvatar = makeGate('avatar:bot-p13-b');

      const pendingAvatar = entry.invokeSettingsAction(contextB, {
        collectionId: 'teammates',
        actionId: avatarActionId,
        resourceRef: avatarRes.ref,
        revision: avatarRes.revision,
        input: { avatarImageBase64: newPng.toString('base64') },
      } as never, assertRevokable);

      await gateAvatar.enteredPromise;
      avatarRevoked = true;
      gateAvatar.release();

      await assert.rejects(
        pendingAvatar,
        /AVATAR_CONTROLLER_REVOKED/,
        `seed=${SEED} round=${round}: mid-flight revoked avatar write must reject before SQLite commit`,
      );

      const [afterRow] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-p13-b')).limit(1);
      assert.ok(afterRow);
      assert.equal(
        afterRow.avatar,
        originalAvatar,
        `seed=${SEED} round=${round}: revoked avatar upload corrupted persisted avatar (${originalAvatar} -> ${afterRow.avatar})`,
      );
    }
  }
});
