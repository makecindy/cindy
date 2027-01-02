import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAgentNetSharingInvitation } from '@cindy/agent-net';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { buildProviderShareLink, type ProviderShareReceived } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { ProviderShareGuestSession } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createHostAgentNetShareRoutes, type HostAgentNetShareRoutesInput } from './agentNetShareRoutesCore.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';
import {
  createProviderShareGuestLocal,
  type ProviderShareGuestLocalAgentNet,
  type ProviderShareGuestLocalCrossRegion,
  type ProviderShareGuestLocalNetwork,
  type ProviderShareGuestLocalPrefs,
  type ProviderShareGuestLocalSources,
  type ProviderShareGuestLocalVault,
} from './providerShareGuestLocalCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const server = 'https://device-link.fixture.invalid';
const invitation = 'B'.repeat(43);
const link = buildProviderShareLink(invitation, server);
const share = { shareId: 'share-1', memberId: 'member-1', owner: { region: 'global' } } as unknown as ProviderShareReceived;

const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function fixture(overrides: Partial<ProviderShareGuestLocalSources> = {}) {
  const log: string[] = [];
  let held = false, encrypted = false, notifies = true, active = false;
  const session: ProviderShareGuestSession = {
    pending: new Map(),
    current: () => true,
    active: () => active,
    refreshMembership: async () => {},
    settled: state => { log.push(`settled:${state.status}`); },
    shareOfMember: memberId => memberId === share.memberId ? share.shareId : null,
    noteLeft: () => {},
    dropMember: memberId => { log.push(`drop:${memberId}`); },
  };
  const requests: ReturnType<HostReceivedShareAccess['requests']> = {
    notifies: () => notifies,
    session: () => session,
    refresh: async reason => { log.push(`refresh:${reason}`); },
    refreshAfterCurrent: async reason => { log.push(`refreshAfter:${reason}`); },
    find: shareId => shareId === share.shareId ? share : null,
    directoryRegion: () => 'cn',
  };
  let scopeLive = true;
  const view = { requests: () => { if (!scopeLive) throw createIpcError('PRECONDITION_FAILED', 'Provider share scope changed'); return requests; } } as unknown as HostReceivedShareAccess;
  const responses: Record<string, unknown> = {
    'POST /api/device-link/provider-shares/preview': {
      shareId: share.shareId, providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
      owner: { displayName: 'O', avatarUrl: null, region: 'global' }, expiresAt: '2030-01-01T00:00:00.000Z',
    },
    'POST /api/device-link/provider-shares/requests': { requestId: 'request-1', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' },
    'GET /api/device-link/provider-shares/requests/request-1': { requestId: 'request-1', status: 'approved', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' },
    'POST /api/device-link/provider-shares/requests/request-1/withdraw': {},
    'POST /api/device-link/provider-shares/received/member-1/leave': {},
  };
  let card: unknown = 'card';
  let failure: unknown;
  const gaps = { request: (_path: string) => {}, served: (_path: string) => {}, prefs: () => {} };
  let network: ProviderShareGuestLocalNetwork = {
    endpoint: () => server,
    encryptedSharing: () => encrypted,
    async request(requestPath, init) {
      gaps.request(requestPath);
      init.beforeDispatch();
      log.push(`${init.method} ${requestPath}`);
      gaps.served(requestPath);
      if (failure) throw failure;
      return responses[`${init.method} ${requestPath}`];
    },
    async identityCard(nonce, beforeDispatch) {
      beforeDispatch();
      log.push(`card:${nonce}`);
      return card;
    },
  };
  const prefs: ProviderShareGuestLocalPrefs = {
    async forget(shareId, guard) { gaps.prefs(); guard(); log.push(`forget:${shareId}`); },
    async setCredentialConsent(shareId, region, skip, guard) { gaps.prefs(); guard(); log.push(`consent:${shareId}:${region}:${skip}`); },
    credentialConsentSkipped: () => true,
  };
  const sources: ProviderShareGuestLocalSources = {
    receivedShares: () => view,
    network: () => network,
    prefs,
    sha256Hex: value => `sha(${value.length})`,
    assertCurrent: () => {},
    pollMs: 5,
    ...overrides,
  };
  const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent: () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'held'); } };
  const port = createProviderShareGuestLocal(sources);
  return {
    log, scope, port, sources, gaps,
    hold: () => { held = true; },
    encrypt: () => { encrypted = true; },
    mute: () => { notifies = false; },
    activate: (value: boolean) => { active = value; },
    card: (value: unknown) => { card = value; },
    fail: (value: unknown) => { failure = value; },
    swapScope: () => { scopeLive = false; },
    swapNetwork: () => { network = { ...network }; },
    prepare: (raw: Record<string, unknown>) => port(registration, String(raw.action))!.prepare(raw, scope),
  };
}

async function commit(prepared: Awaited<ReturnType<ReturnType<typeof fixture>['prepare']>>, check: () => void = () => {}) {
  assert.ok('commit' in prepared, 'expected a write');
  return prepared.commit(check);
}

test('the guest request actions are loaded only through the share command', () => {
  const importers: string[] = [];
  const externalDormantImporters: string[] = [];
  const liveAssembly = path.join('assembly', 'provider-share-guest-cross-region-live.ts');
  const commandAssembly = path.join('assembly', 'provider-share-command.ts');
  const crossRegionAssembly = path.join('assembly', 'provider-share-guest-cross-region.ts');
  const typeOnly: Record<string, string[]> = {
    [path.join('assembly', 'provider-share-local-ports.ts')]: ["import type { wireHostShares } from './provider-share-command.js';"],
    [path.join('assembly', 'provider-share-local-domain.ts')]: [
      "import type { HostProviderShareCommand, wireHostShares } from './provider-share-command.js';",
      "import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';",
    ],
    [path.join('assembly', 'provider-share-deletion.ts')]: ["import type { HostProviderShareCommand } from './provider-share-command.js';"],
    [path.join('assembly', 'provider-share-session-hooks.ts')]: [
      "import type { HostProviderShareCommand, HostProviderShareCommandDeps } from './provider-share-command.js';",
      "import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';",
    ],
  };
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name) && entry.name !== 'desktop-module-setters.ts') {
        const rel = path.relative(src, file);
        let text = fs.readFileSync(file, 'utf8');
        for (const line of typeOnly[rel] ?? []) text = text.replace(line, '');
        if (text.includes('provider-share-guest-local') || (text.includes('providerShareGuestLocalCore') && !file.endsWith('provider-share-guest-local.ts'))) {
          importers.push(rel);
        }
        if (text.includes('provider-share-command') || text.includes('provider-share-guest-joint')
          || (text.includes('provider-share-guest-cross-region-live') && rel !== path.join('assembly', 'provider-share-guest-joint.ts'))
          || (text.includes('provider-share-guest-cross-region') && rel !== liveAssembly && rel !== path.join('assembly', 'provider-share-guest-joint.ts'))) {
          externalDormantImporters.push(rel);
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(importers.sort(), [commandAssembly, liveAssembly, crossRegionAssembly]);
  assert.deepEqual(externalDormantImporters.sort(), [
    ...['provider-share-activation.ts', 'provider-share-host-sources.ts'].map(file => path.join('assembly', file)),
    ...['provider-share-entry-fixture.ts', 'provider-share-world.ts'].map(file => path.join('test-support', file))]);
  const liveSource = fs.readFileSync(path.join(src, liveAssembly), 'utf8');
  assert.equal(liveSource.includes('provider-share-guest-local'), false);
  assert.equal(liveSource.includes('createProviderShareGuestLocal'), false);
  assert.match(liveSource, /import\s+type\s+\{\s*ProviderShareGuestLocalCrossRegion\s*\}\s+from\s+'\.\.\/agent\/wave4\/providerShareGuestLocalCore\.js'/);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('only guest request actions are claimed and a mismatched payload is refused', async () => {
  const f = fixture();
  for (const action of ['received', 'owned', 'set-visibility', 'retry-model-catalog']) assert.equal(f.port(registration, action), undefined);
  await assert.rejects(f.port(registration, 'preview')!.prepare({ action: 'withdraw', requestId: 'r' }, f.scope), code('INVALID_PARAMS'));
  await assert.rejects(f.prepare({ action: 'leave' }), code('INVALID_PARAMS'));
  assert.deepEqual(f.log, []);
});

test('missing received shares, service or preferences refuse before any request or write', async () => {
  const cases: Array<[Partial<ProviderShareGuestLocalSources>, Record<string, unknown>]> = [
    [{ receivedShares: () => null }, { action: 'set-credential-consent', shareId: 'share-1', skip: true }],
    [{ receivedShares: () => null }, { action: 'preview', link }],
    [{ network: undefined }, { action: 'preview', link }],
    [{ network: () => null }, { action: 'withdraw', requestId: 'request-1' }],
    [{ prefs: undefined }, { action: 'leave', memberId: 'member-1' }],
    [{ prefs: undefined }, { action: 'set-credential-consent', shareId: 'share-1', skip: true }],
  ];
  for (const [overrides, raw] of cases) {
    const f = fixture(overrides);
    await assert.rejects(f.prepare(raw), code('PRECONDITION_FAILED'), JSON.stringify(raw));
    assert.deepEqual(f.log, []);
  }
  const quiet = fixture();
  quiet.mute();
  await assert.rejects(quiet.prepare({ action: 'send-request', link }), code('PRECONDITION_FAILED'));
  assert.deepEqual(quiet.log, []);
});

test('cross-region, encrypted and non-link invitations are refused explicitly', async () => {
  const foreign = fixture();
  await assert.rejects(commit(await foreign.prepare({ action: 'preview', link: buildProviderShareLink(invitation, 'https://other.fixture.invalid') })), code('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(commit(await foreign.prepare({ action: 'send-request', link: buildProviderShareLink(invitation, 'https://other.fixture.invalid') })), code('UNSUPPORTED_CAPABILITY'));
  const agentNet = buildAgentNetSharingInvitation({
    v: 2, kind: 'provider-share', invitation, networkId: 'network-1', rootPublicKey: 'A'.repeat(43),
    resourceId: 'share-1', hostDeviceId: 'host-1', region: 'global',
  }, server);
  await assert.rejects(commit(await foreign.prepare({ action: 'preview', link: agentNet })), code('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(foreign.prepare({ action: 'preview', link: 'not a link' }), code('INVALID_PARAMS'));
  assert.deepEqual(foreign.log, []);
  const encrypted = fixture();
  encrypted.encrypt();
  for (const raw of [{ action: 'preview', link }, { action: 'get-request', requestId: 'request-1' }, { action: 'leave', memberId: 'member-1' }]) {
    await assert.rejects(encrypted.prepare(raw), code('UNSUPPORTED_CAPABILITY'));
  }
  assert.deepEqual(encrypted.log, []);
});

test('preview and request status are reads; send, withdraw, leave and consent are commits', async () => {
  const f = fixture();
  const preview = await f.prepare({ action: 'preview', link });
  assert.ok('result' in preview);
  assert.equal((preview.result as { shareId: string }).shareId, 'share-1');
  const status = await f.prepare({ action: 'get-request', requestId: 'request-1' });
  assert.ok('result' in status);
  assert.equal((status.result as { status: string }).status, 'approved');
  for (const raw of [
    { action: 'send-request', link }, { action: 'withdraw', requestId: 'request-1' },
    { action: 'leave', memberId: 'member-1' }, { action: 'set-credential-consent', shareId: 'share-1', skip: true },
  ]) {
    const before = f.log.length;
    const prepared = await f.prepare(raw);
    assert.equal(f.log.length, before, `${raw.action} must not touch anything before commit`);
    await commit(prepared);
  }
  assert.deepEqual(f.log, [
    'POST /api/device-link/provider-shares/preview',
    'GET /api/device-link/provider-shares/requests/request-1',
    'POST /api/device-link/provider-shares/preview', `card:sha(${invitation.length})`, 'POST /api/device-link/provider-shares/requests',
    'POST /api/device-link/provider-shares/requests/request-1/withdraw',
    'forget:share-1', 'POST /api/device-link/provider-shares/received/member-1/leave', 'drop:member-1', 'refresh:left',
    'consent:share-1:cn:true',
  ]);
});

test('a hold that starts at any check stops the commit before the next dispatch or preference write', async () => {
  const commands = [
    { action: 'send-request', link }, { action: 'withdraw', requestId: 'request-1' },
    { action: 'leave', memberId: 'member-1' }, { action: 'set-credential-consent', shareId: 'share-1', skip: false },
  ];
  for (const raw of commands) {
    const probe = fixture();
    let checks = 0;
    const checkedAt: number[] = [];
    const push = probe.log.push.bind(probe.log);
    probe.log.push = (...entries: string[]) => { checkedAt.push(...entries.map(() => checks)); return push(...entries); };
    await commit(await probe.prepare(raw), () => { checks++; });
    assert.ok(checks > 1);
    for (let failAt = 1; failAt <= checks; failAt++) {
      const f = fixture();
      const prepared = await f.prepare(raw);
      let seen = 0;
      await assert.rejects(commit(prepared, () => { if (++seen >= failAt) throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
      assert.deepEqual(f.log, probe.log.filter((_, index) => checkedAt[index] < failAt), `${raw.action} hold from check ${failAt} of ${checks}`);
    }
  }
});

test('reads re-check the document scope around the request', async () => {
  const f = fixture();
  f.hold();
  await assert.rejects(f.prepare({ action: 'preview', link }), code('PRECONDITION_FAILED'));
  assert.deepEqual(f.log, []);
});

test('a scope or service change after prepare refuses the commit', async () => {
  const scoped = fixture();
  const leave = await scoped.prepare({ action: 'leave', memberId: 'member-1' });
  scoped.swapScope();
  await assert.rejects(commit(leave), code('PRECONDITION_FAILED'));
  assert.deepEqual(scoped.log, []);
  const service = fixture();
  const withdraw = await service.prepare({ action: 'withdraw', requestId: 'request-1' });
  service.swapNetwork();
  await assert.rejects(commit(withdraw), code('PRECONDITION_FAILED'));
  assert.deepEqual(service.log, []);
});

test('server refusals keep their provider share codes and a bad identity card is rejected', async () => {
  const used = fixture();
  used.fail(Object.assign(new Error('used'), { code: 'PROVIDER_SHARE_LINK_USED' }));
  await assert.rejects(commit(await used.prepare({ action: 'send-request', link })), code('PROVIDER_SHARE_LINK_USED'));
  const offline = fixture();
  offline.fail(Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }));
  await assert.rejects(offline.prepare({ action: 'get-request', requestId: 'request-1' }), code('DEVICE_LINK_NOT_CONNECTED'));
  for (const value of [undefined, '', 'x'.repeat(8193)]) {
    const f = fixture();
    f.card(value);
    await assert.rejects(commit(await f.prepare({ action: 'send-request', link })), code('PROVIDER_SHARE_IDENTITY_INVALID'));
    assert.equal(f.log.includes('POST /api/device-link/provider-shares/requests'), false);
  }
});

test('leaving an unknown membership refreshes once and reports it missing', async () => {
  const f = fixture();
  await assert.rejects(commit(await f.prepare({ action: 'leave', memberId: 'member-x' })), code('NOT_FOUND'));
  assert.deepEqual(f.log, ['refreshAfter:leave-lookup']);
  const missing = fixture();
  await assert.rejects(commit(await missing.prepare({ action: 'set-credential-consent', shareId: 'share-x', skip: true })), code('NOT_FOUND'));
  assert.deepEqual(missing.log, []);
});

test('a hold that lands between the last check and the dispatch or file write is still caught', async () => {
  for (const [raw, gap] of [
    [{ action: 'withdraw', requestId: 'request-1' }, 'request'],
    [{ action: 'send-request', link }, 'request'],
    [{ action: 'leave', memberId: 'member-1' }, 'prefs'],
    [{ action: 'set-credential-consent', shareId: 'share-1', skip: true }, 'prefs'],
  ] as const) {
    const f = fixture();
    let held = false;
    if (gap === 'request') f.gaps.request = requestPath => { if (!requestPath.endsWith('/preview')) held = true; };
    else f.gaps.prefs = () => { held = true; };
    await assert.rejects(commit(await f.prepare(raw), () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
    assert.deepEqual(f.log.filter(entry => !entry.includes('/preview') && !entry.startsWith('card:')), [], raw.action);
  }
  const read = fixture();
  read.gaps.request = () => { read.hold(); };
  await assert.rejects(read.prepare({ action: 'get-request', requestId: 'request-1' }), code('PRECONDITION_FAILED'));
});

test('a write the server already accepted is not reported as failed when the caller guard changes afterwards', async () => {
  for (const [raw, path, expected] of [
    [{ action: 'leave', memberId: 'member-1' }, '/received/member-1/leave', { ok: true }],
    [{ action: 'withdraw', requestId: 'request-1' }, '/requests/request-1/withdraw', { ok: true }],
    [{ action: 'send-request', link }, '/requests', { requestId: 'request-1', status: 'pending' }],
  ] as const) {
    const f = fixture();
    let accepted = false;
    f.gaps.served = requestPath => { if (requestPath.endsWith(path)) accepted = true; };
    const result = await commit(await f.prepare(raw), () => { if (accepted) throw createIpcError('PRECONDITION_FAILED', 'list changed'); });
    assert.deepEqual(JSON.parse(JSON.stringify(result, (key, value) => key === 'pairingCode' || key === 'expiresAt' ? undefined : value)), expected);
    if (raw.action === 'leave') assert.deepEqual(f.log.slice(-2), ['drop:member-1', 'refresh:left']);
  }
});

test('polling a pending request survives a new hold generation and settles once the service is back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const drain = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const f = fixture();
  f.activate(true);
  let paused = true;
  f.gaps.request = requestPath => { if (paused && requestPath.endsWith('/requests/request-1')) throw createIpcError('PRECONDITION_FAILED', 'held'); };
  await commit(await f.prepare({ action: 'send-request', link }));
  f.swapNetwork();
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(5); await drain(); }
  assert.equal(f.log.includes('settled:approved'), false);
  paused = false;
  t.mock.timers.tick(5);
  await drain();
  f.activate(false);
  assert.deepEqual(f.log.filter(entry => entry.startsWith('GET ') || entry.startsWith('settled') || entry.startsWith('refresh')),
    ['GET /api/device-link/provider-shares/requests/request-1', 'refresh:approved', 'settled:approved']);
});

const vaultCodec = {
  encrypt: (plain: string) => Buffer.from(plain).toString('base64'),
  decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString(),
};
const relayRoot = generateIdentity('network'), relayHost = generateIdentity('desktop');
const relayRoute: AgentNetSharingRoute = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.fixture.invalid',
  networkId: 'public:test', rootPublicKey: relayRoot.signingKey, hostDeviceId: relayHost.deviceId, region: 'global' };

function agentNetFixture(options: { allowLegacy?: boolean; member?: HostAgentNetShareRoutesInput['network']['member'] } = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-guest-')));
  const network: HostAgentNetShareRoutesInput['network'] = {
    service: () => null, allowLegacy: () => options.allowLegacy ?? true, encryptedActive: () => true,
    member: options.member ?? (() => null),
    serverRoot: 'https://cindy.fixture.invalid', app: 'cindy', realm: 'global', displayName: () => 'Guest',
    fetch: async () => { throw new Error('the relay is stubbed in this fixture'); },
    identityCard: async () => { throw new Error('the relay is stubbed in this fixture'); },
    createWebSocket: () => { throw new Error('not connected'); },
  };
  const open = (check: () => void = () => {}) =>
    createHostAgentNetShareRoutes({ profile, owner: 'owner', device: 'device-a', codec: vaultCodec, network, check });
  const relayed: string[] = [];
  const replies: Record<string, unknown> = {
    'POST /api/device-link/provider-shares/preview': {
      shareId: 'share-1', providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
      owner: { displayName: 'O', avatarUrl: null, region: 'global' }, expiresAt: '2030-01-01T00:00:00.000Z',
    },
    'POST /api/device-link/provider-shares/requests': { requestId: 'request-9', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' },
    'GET /api/device-link/provider-shares/requests/request-9': {
      requestId: 'request-9', status: 'approved', shareId: 'share-1', memberId: 'member-9', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z',
    },
    'POST /api/device-link/provider-shares/requests/request-9/withdraw': {},
    'POST /api/device-link/provider-shares/received/member-9/leave': {},
  };
  const relay = { served: (_path: string) => {}, prepare: async () => {}, failure: undefined as unknown };
  let vaultLive = true;
  const port = {
    allowLegacy: () => network.allowLegacy(),
    routes: (check: () => void) => {
      const routes = open(() => { if (!vaultLive) throw createIpcError('PRECONDITION_FAILED', 'held'); check(); });
      return {
        ...routes,
        async request(route: AgentNetSharingRoute, requestPath: string, init: { method: string }, beforeSend?: () => void) {
          check();
          await relay.prepare();
          beforeSend?.();
          relayed.push(`relay ${init.method} ${requestPath} ${route.resourceId}`);
          relay.served(requestPath);
          if (relay.failure) throw relay.failure;
          return replies[`${init.method} ${requestPath}`];
        },
      };
    },
  };
  return {
    port, relayed, replies, relay, open,
    link: (route: AgentNetSharingRoute) => open().linkFor(route, invitation),
    holdVault: () => { vaultLive = false; },
    stored: () => open().route('provider-share', 'share-1'),
    cleanup: () => fs.rmSync(profile, { recursive: true, force: true }),
  };
}

test('an encrypted v2 link is previewed, requested, withdrawn and left over its relay, never the server', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  const v2 = a.link(relayRoute);
  const preview = await commit(await f.prepare({ action: 'preview', link: v2 }));
  assert.equal((preview as { shareId: string }).shareId, 'share-1');
  assert.deepEqual(a.stored()?.aliases, { invitations: [createHash('sha256').update(invitation).digest('hex')] });
  assert.equal(a.stored()?.guest, true);
  const sent = await commit(await f.prepare({ action: 'send-request', link: v2 }));
  assert.equal((sent as { requestId: string }).requestId, 'request-9');
  assert.deepEqual(a.stored()?.aliases?.requests, ['request-9']);
  const status = await f.prepare({ action: 'get-request', requestId: 'request-9' });
  assert.ok('result' in status);
  assert.equal(a.stored()?.memberId, 'member-9');
  assert.deepEqual(a.stored()?.aliases?.members, ['member-9']);
  await commit(await f.prepare({ action: 'withdraw', requestId: 'request-9' }));
  assert.equal(f.log.some(entry => entry.startsWith('POST ') || entry.startsWith('GET ')), false, f.log.join('\n'));
  assert.deepEqual(f.log.filter(entry => entry.startsWith('card:')), [`card:sha(${invitation.length})`]);
  assert.deepEqual(a.relayed, [
    'relay POST /api/device-link/provider-shares/preview share-1',
    'relay POST /api/device-link/provider-shares/preview share-1',
    'relay POST /api/device-link/provider-shares/preview share-1',
    'relay POST /api/device-link/provider-shares/requests share-1',
    'relay GET /api/device-link/provider-shares/requests/request-9 share-1',
    'relay POST /api/device-link/provider-shares/requests/request-9/withdraw share-1',
  ]);
});

test('leaving an encrypted membership goes over its relay and retires the guest route', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  a.replies['POST /api/device-link/provider-shares/received/member-1/leave'] = {};
  a.open().remember({ ...relayRoute, guest: true, memberId: 'member-1', seed: 'A'.repeat(43), aliases: { members: ['member-1'] } });
  const forgotten: string[] = [];
  const f = fixture({ agentNet: () => ({ ...a.port, forgetMember: (memberId: string, route: AgentNetSharingRoute | null) => {
    forgotten.push(`${memberId} ${route?.resourceId}`);
  } }) });
  await commit(await f.prepare({ action: 'leave', memberId: 'member-1' }));
  assert.deepEqual(a.relayed, ['relay POST /api/device-link/provider-shares/received/member-1/leave share-1']);
  assert.equal(a.stored()?.retired, true);
  assert.deepEqual(forgotten, ['member-1 share-1'], 'the received list forgets the member so a list in flight cannot bring it back');
  assert.deepEqual(f.log, ['forget:share-1', 'drop:member-1', 'refresh:left']);
});

test('a v3 link uses the private identity card and fetches no server card', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  await commit(await f.prepare({ action: 'send-request', link: a.link({ ...relayRoute, v: 3, networkId: 'private:other' }) }));
  assert.deepEqual(f.log.filter(entry => entry.startsWith('card:')), []);
  assert.equal(a.stored()?.v, 3);
  assert.deepEqual(a.stored()?.aliases?.requests, ['request-9']);
});

test('encrypted-only sharing accepts encrypted links and refuses server links before any request', async t => {
  const a = agentNetFixture({ allowLegacy: false });
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  f.encrypt();
  await assert.rejects(f.prepare({ action: 'preview', link }), code('DEVICE_LINK_NOT_CONNECTED'));
  await assert.rejects(commit(await f.prepare({ action: 'withdraw', requestId: 'request-legacy' })), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.equal(f.log.some(entry => entry.startsWith('POST ') || entry.startsWith('GET ')), false);
  await commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }));
  assert.equal(a.relayed.length, 3);
});

test('an encrypted link to our own relay or answering for another share writes nothing', async t => {
  const own = agentNetFixture({ member: () => ({ rootPublicKey: relayRoute.rootPublicKey, base: relayRoute.server,
    certificate: { networkId: 'private:mine' } } as unknown as AgentNetClient) });
  t.after(own.cleanup);
  const mine = fixture({ agentNet: () => own.port });
  await assert.rejects((async () => commit(await mine.prepare({ action: 'preview', link: own.link({ ...relayRoute, v: 3, networkId: 'private:mine' }) })))(), code('PROVIDER_SHARE_SELF'));
  assert.deepEqual(own.relayed, []);

  const a = agentNetFixture();
  t.after(a.cleanup);
  a.replies['POST /api/device-link/provider-shares/preview'] = { ...a.replies['POST /api/device-link/provider-shares/preview'] as object, shareId: 'share-2' };
  const f = fixture({ agentNet: () => a.port });
  await assert.rejects((async () => commit(await f.prepare({ action: 'preview', link: a.link(relayRoute) })))(), /AGENT_NET_SHARING_ROUTE_CONFLICT/);
  await assert.rejects(commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) })), /AGENT_NET_SHARING_ROUTE_CONFLICT/);
  assert.equal(a.stored(), null);
  assert.equal(a.relayed.some(entry => entry.includes('/requests')), false);
});

test('the caller guard stops an encrypted request before dispatch, but not the vault write after the relay accepted it', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  await assert.rejects(commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }),
    () => { throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
  assert.deepEqual(a.relayed, []);
  let accepted = false;
  a.relay.served = requestPath => { if (requestPath.endsWith('/requests')) accepted = true; };
  const sent = await commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }),
    () => { if (accepted) throw createIpcError('PRECONDITION_FAILED', 'list changed'); });
  assert.equal((sent as { requestId: string }).requestId, 'request-9');
  assert.deepEqual(a.stored()?.aliases?.requests, ['request-9']);
});

test('a guard change between relay requests stops the next one', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  let previews = 0;
  a.relay.served = requestPath => { if (requestPath.endsWith('/preview')) previews++; };
  await assert.rejects(commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }),
    () => { if (previews >= 2) throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
  assert.equal(previews, 2);
  assert.equal(a.relayed.some(entry => entry.includes('/requests')), false);
});

test('a vault the writer no longer holds refuses before the relay request', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  a.holdVault();
  await assert.rejects(commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) })), code('PRECONDITION_FAILED'));
  assert.deepEqual(a.relayed, []);
});

test('a caller change while the relay client prepares the request still stops it before it is sent', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const f = fixture({ agentNet: () => a.port });
  let preparing = false;
  a.relay.prepare = async () => { preparing = true; await Promise.resolve(); };
  await assert.rejects(commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }),
    () => { if (preparing) throw createIpcError('PRECONDITION_FAILED', 'document retired'); }), code('PRECONDITION_FAILED'));
  assert.deepEqual(a.relayed, []);
});

const peerLink = buildProviderShareLink(invitation, 'https://peer.fixture.invalid');
const crossToken = 'T'.repeat(43);

function crossAdapter() {
  const calls: string[] = [];
  const adapter: ProviderShareGuestLocalCrossRegion = {
    async resolve(intent) { calls.push(`resolve:${intent.server}`); return 'cn'; },
    requests: (guard, background) => ({
      async preview(region) {
        guard();
        calls.push(`preview:${region}`);
        return { shareId: 'share-x', providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
          owner: { displayName: 'O', avatarUrl: null, region: 'cn' }, expiresAt: '2030-01-01T00:00:00.000Z' };
      },
      async sendRequest(region) {
        guard();
        calls.push(`send:${region}`);
        return { state: { requestId: 'request-x', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' }, requestToken: crossToken };
      },
      async getRequest(region, requestId, token) {
        background();
        calls.push(`get:${region}:${requestId}:${token === crossToken}`);
        return { requestId, status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' };
      },
      async withdraw(region, requestId, token) { guard(); calls.push(`withdraw:${region}:${requestId}:${token === crossToken}`); },
      async leave(memberId, onLeft) { guard(); calls.push(`leave:${memberId}`); onLeft(); return true; },
      async refresh(region) { calls.push(`refresh:${region}`); },
      async waitForReceived() { return true; },
    }),
  };
  return { calls, adapter };
}

test('a cross-region link goes through the peer adapter as writes, and the request token follows the request', async () => {
  const cross = crossAdapter();
  const f = fixture({ crossRegion: () => cross.adapter });
  const local = await f.prepare({ action: 'preview', link });
  assert.ok('result' in local, 'a same-region server preview still writes nothing and stays a read');
  const preview = await f.prepare({ action: 'preview', link: peerLink });
  assert.ok('commit' in preview, 'a cross-region preview can write the region marker, so it goes through the write gate');
  assert.deepEqual(cross.calls, []);
  assert.equal(((await commit(preview)) as { shareId: string }).shareId, 'share-x');
  const sent = await commit(await f.prepare({ action: 'send-request', link: peerLink }));
  assert.equal((sent as { requestId: string }).requestId, 'request-x');
  const status = await f.prepare({ action: 'get-request', requestId: 'request-x' });
  assert.ok('result' in status);
  await commit(await f.prepare({ action: 'withdraw', requestId: 'request-x' }));
  assert.deepEqual(cross.calls, [
    'resolve:https://peer.fixture.invalid', 'preview:cn',
    'resolve:https://peer.fixture.invalid', 'preview:cn', 'send:cn',
    'get:cn:request-x:true', 'withdraw:cn:request-x:true',
  ]);
  assert.deepEqual(f.log, ['POST /api/device-link/provider-shares/preview']);
});

test('a hold or a replaced peer adapter stops a cross-region write before it reaches the peer', async () => {
  const cross = crossAdapter();
  const f = fixture({ crossRegion: () => cross.adapter });
  const held = await f.prepare({ action: 'send-request', link: peerLink });
  await assert.rejects(commit(held, () => { throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
  let current: ProviderShareGuestLocalCrossRegion = cross.adapter;
  const g = fixture({ crossRegion: () => current });
  const prepared = await g.prepare({ action: 'send-request', link: peerLink });
  current = crossAdapter().adapter;
  await assert.rejects(commit(prepared), code('PRECONDITION_FAILED'));
  assert.deepEqual(cross.calls, []);
});

test('leaving a cross-region membership forgets the consent first and never asks the local service', async () => {
  const cross = crossAdapter();
  const f = fixture({ crossRegion: () => cross.adapter });
  await commit(await f.prepare({ action: 'leave', memberId: 'member-1' }));
  assert.deepEqual(f.log, ['forget:share-1']);
  assert.deepEqual(cross.calls, ['leave:member-1']);

  const failing = crossAdapter();
  const g = fixture({
    crossRegion: () => failing.adapter,
    prefs: {
      async forget() { throw new Error('disk full'); },
      async setCredentialConsent() {},
      credentialConsentSkipped: () => false,
    },
  });
  await assert.rejects(commit(await g.prepare({ action: 'leave', memberId: 'member-1' })), code('INTERNAL'));
  assert.deepEqual(failing.calls, [], 'a consent that could not be forgotten keeps the membership');
});

const tick = () => new Promise(resolve => setImmediate(resolve));

function writer(a: ReturnType<typeof agentNetFixture>) {
  const journal: string[] = [];
  const hooks = { fail: null as unknown, during: null as null | (() => void) };
  let lock: Promise<unknown> = Promise.resolve(), depth = 0;
  const locked = <T>(label: string, check: () => void, run: () => Promise<T> | T) => {
    const next = lock.then(async () => {
      journal.push(label);
      depth++;
      try {
        check();
        if (hooks.fail) throw hooks.fail;
        return await run();
      } finally { depth--; journal.push('end ' + label); }
    });
    lock = next.catch(() => undefined);
    return next;
  };
  const vault: ProviderShareGuestLocalVault = {
    open(check) {
      journal.push('open');
      const routes = a.port.routes(check);
      return { device: () => 'device-a', allowsLegacy: () => a.port.allowLegacy(), known: () => routes.routes('provider-share'),
        request: (route, requestPath, options, beforeSend) => routes.request(route, requestPath, options, beforeSend) };
    },
    commit: (check, change) => locked('commit', check, () => {
      hooks.during?.();
      const routes = a.port.routes(check);
      return change({
        known: () => routes.routes('provider-share'),
        rememberGuest: (route, memberId) => routes.rememberGuest(route, memberId),
        rememberAliases: (route, aliases) => {
          const latest = routes.route('provider-share', route.resourceId) ?? route;
          routes.remember({ ...latest, aliases: { ...latest.aliases, ...aliases(latest) } });
        },
      });
    }),
    withRoutes: (check, use) => locked('withRoutes', check, () => use(a.port.routes(check))),
  };
  a.relay.served = requestPath => { journal.push(`relay ${requestPath.split('/').pop()} depth ${depth}`); };
  const source: ProviderShareGuestLocalAgentNet = {
    allowLegacy: () => a.port.allowLegacy(), routes: () => { throw new Error('bare vault routes'); }, vault,
  };
  return { vault, journal, hooks, source, depth: () => depth, ownerWrite: () => locked('owner write', () => {}, () => {}) };
}

function watchCards(f: ReturnType<typeof fixture>, w: ReturnType<typeof writer>) {
  const base = f.sources.network!()!;
  const watched: ProviderShareGuestLocalNetwork = { ...base, identityCard: (nonce, beforeDispatch) => {
    w.journal.push(`card depth ${w.depth()}`);
    return base.identityCard(nonce, beforeDispatch);
  } };
  f.sources.network = () => watched;
}

test('through the writer each encrypted command holds one transaction per relay request, and a send previews and sends in two', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const w = writer(a);
  const f = fixture({ agentNet: () => w.source });
  watchCards(f, w);
  const v2 = a.link(relayRoute);
  const sha = createHash('sha256').update(invitation).digest('hex');
  await commit(await f.prepare({ action: 'preview', link: v2 }));
  assert.deepEqual(a.stored()?.aliases, { invitations: [sha] });
  const sent = await commit(await f.prepare({ action: 'send-request', link: v2 }));
  assert.equal((sent as { requestId: string }).requestId, 'request-9');
  await commit(await f.prepare({ action: 'withdraw', requestId: 'request-9' }));
  assert.deepEqual(w.journal, [
    'withRoutes', 'relay preview depth 1', 'end withRoutes',
    'withRoutes', 'relay preview depth 1', 'end withRoutes', 'card depth 0',
    'withRoutes', 'relay preview depth 1', 'end withRoutes',
    'withRoutes', 'relay requests depth 1', 'end withRoutes',
    'withRoutes', 'relay withdraw depth 1', 'end withRoutes',
  ]);
  w.journal.length = 0;
  const status = await f.prepare({ action: 'get-request', requestId: 'request-9' });
  assert.ok('result' in status);
  assert.deepEqual(w.journal, ['open', 'relay request-9 depth 0', 'commit', 'end commit']);
  assert.equal(a.stored()?.memberId, 'member-9');
  assert.deepEqual(a.stored()?.aliases, { invitations: [sha], requests: ['request-9'], members: ['member-9'] });
  assert.equal(f.log.some(entry => entry.startsWith('POST ') || entry.startsWith('GET ')), false, f.log.join('\n'));
});

test('an owner write waits for a command holding its relay request, but never for a background poll waiting on the relay', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const w = writer(a);
  const f = fixture({ agentNet: () => w.source });
  await commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }));
  w.journal.length = 0;
  let release!: () => void;
  a.relay.prepare = () => new Promise<void>(resolve => { release = resolve; });
  const withdraw = commit(await f.prepare({ action: 'withdraw', requestId: 'request-9' }));
  await tick();
  let wrote = false;
  const owner = w.ownerWrite().then(() => { wrote = true; });
  await tick();
  assert.equal(wrote, false, 'a writer handover waits for the command to settle');
  release();
  await Promise.all([withdraw, owner]);
  assert.deepEqual(w.journal, ['withRoutes', 'relay withdraw depth 1', 'end withRoutes', 'owner write', 'end owner write']);
  w.journal.length = 0;
  a.relay.prepare = () => new Promise<void>(resolve => { release = resolve; });
  const poll = f.prepare({ action: 'get-request', requestId: 'request-9' });
  await tick();
  await w.ownerWrite();
  assert.deepEqual(w.journal, ['open', 'owner write', 'end owner write']);
  release();
  assert.ok('result' in await poll);
  assert.deepEqual(w.journal.slice(3), ['relay request-9 depth 0', 'commit', 'end commit']);
});

test('a poll whose admission cannot be saved returns no result and saves nothing; the next poll saves it', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const w = writer(a);
  const f = fixture({ agentNet: () => w.source });
  await commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) }));
  w.hooks.fail = new Error('AGENT_NET_SHARING_WRITER_MOVED');
  await assert.rejects(f.prepare({ action: 'get-request', requestId: 'request-9' }), /AGENT_NET_SHARING_WRITER_MOVED/);
  assert.deepEqual([a.stored()?.memberId, a.stored()?.aliases?.members], [undefined, undefined]);
  w.hooks.fail = null;
  const status = await f.prepare({ action: 'get-request', requestId: 'request-9' });
  assert.ok('result' in status);
  assert.deepEqual([a.stored()?.memberId, a.stored()?.aliases?.members], ['member-9', ['member-9']]);
  a.replies['GET /api/device-link/provider-shares/requests/request-9'] = { ...a.replies['GET /api/device-link/provider-shares/requests/request-9'] as object, shareId: 'share-2' };
  w.journal.length = 0;
  await assert.rejects(f.prepare({ action: 'get-request', requestId: 'request-9' }));
  assert.deepEqual(w.journal, ['open', 'relay request-9 depth 0'], 'an admission for another share opens no transaction');

  const b = agentNetFixture();
  t.after(b.cleanup);
  const v = writer(b);
  const g = fixture({ agentNet: () => v.source });
  await commit(await g.prepare({ action: 'send-request', link: b.link(relayRoute) }));
  v.hooks.during = () => b.holdVault();
  await assert.rejects(g.prepare({ action: 'get-request', requestId: 'request-9' }), code('PRECONDITION_FAILED'));
  assert.deepEqual([b.stored()?.memberId, b.stored()?.aliases?.members, v.journal.slice(-3)],
    [undefined, undefined, ['relay request-9 depth 0', 'commit', 'end commit']], 'a hold that lands inside the short transaction saves nothing');
});

test('a transaction the writer refuses stops a command before its relay request', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const w = writer(a);
  const f = fixture({ agentNet: () => w.source });
  w.hooks.fail = createIpcError('PRECONDITION_FAILED', 'writer moved');
  await assert.rejects(commit(await f.prepare({ action: 'send-request', link: a.link(relayRoute) })), code('PRECONDITION_FAILED'));
  assert.deepEqual(a.relayed, []);
  assert.equal(a.stored(), null);
});

test('cross-region commands and polls never open a writer transaction, and the peer requests are built outside any', async t => {
  const a = agentNetFixture();
  t.after(a.cleanup);
  const w = writer(a);
  const cross = crossAdapter();
  const requests = cross.adapter.requests;
  cross.adapter.requests = (guard, background) => { w.journal.push(`peer depth ${w.depth()}`); return requests(guard, background); };
  const f = fixture({ agentNet: () => w.source, crossRegion: () => cross.adapter });
  await commit(await f.prepare({ action: 'preview', link: peerLink }));
  await commit(await f.prepare({ action: 'send-request', link: peerLink }));
  assert.ok('result' in await f.prepare({ action: 'get-request', requestId: 'request-x' }));
  await commit(await f.prepare({ action: 'withdraw', requestId: 'request-x' }));
  await commit(await f.prepare({ action: 'leave', memberId: 'member-1' }));
  assert.deepEqual(cross.calls, [
    'resolve:https://peer.fixture.invalid', 'preview:cn',
    'resolve:https://peer.fixture.invalid', 'preview:cn', 'send:cn',
    'get:cn:request-x:true', 'withdraw:cn:request-x:true', 'leave:member-1',
  ]);
  assert.ok(w.journal.length >= 5);
  assert.deepEqual(new Set(w.journal), new Set(['peer depth 0']), w.journal.join('\n'));
});

function unreadableWriter(legacy: { allowed: boolean }) {
  const unreadable = () => new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
  const forgotten: string[] = [];
  const source: ProviderShareGuestLocalAgentNet = {
    allowLegacy: () => legacy.allowed,
    routes: () => { throw new Error('bare vault routes'); },
    forgetMember: (memberId, route) => { forgotten.push(`${memberId} ${route}`); },
    vault: {
      open: () => { throw unreadable(); },
      commit: async () => { throw new Error('not used'); },
      withRoutes: async () => { throw unreadable(); },
    },
  };
  return { source, forgotten };
}

test('a writer that cannot read the vault before the command keeps the server fallback the bare routes had, only where legacy is allowed', async t => {
  const legacy = { allowed: true };
  const w = unreadableWriter(legacy);
  const f = fixture({ agentNet: () => w.source });
  assert.ok('result' in await f.prepare({ action: 'preview', link }));
  assert.ok('result' in await f.prepare({ action: 'get-request', requestId: 'request-1' }));
  for (const raw of [{ action: 'send-request', link }, { action: 'withdraw', requestId: 'request-1' }, { action: 'leave', memberId: 'member-1' }]) {
    await commit(await f.prepare(raw));
  }
  assert.deepEqual(f.log, [
    'POST /api/device-link/provider-shares/preview',
    'GET /api/device-link/provider-shares/requests/request-1',
    'POST /api/device-link/provider-shares/preview', `card:sha(${invitation.length})`, 'POST /api/device-link/provider-shares/requests',
    'POST /api/device-link/provider-shares/requests/request-1/withdraw',
    'forget:share-1', 'POST /api/device-link/provider-shares/received/member-1/leave', 'drop:member-1', 'refresh:left',
  ]);
  assert.deepEqual(w.forgotten, ['member-1 null']);

  legacy.allowed = false;
  const g = fixture({ agentNet: () => w.source });
  await assert.rejects(commit(await g.prepare({ action: 'withdraw', requestId: 'request-1' })), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
  await assert.rejects(g.prepare({ action: 'get-request', requestId: 'request-1' }), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
  assert.deepEqual(g.log, []);

  const a = agentNetFixture();
  t.after(a.cleanup);
  legacy.allowed = true;
  const h = fixture({ agentNet: () => w.source });
  await assert.rejects(commit(await h.prepare({ action: 'send-request', link: a.link(relayRoute) })));
  assert.deepEqual([h.log.filter(entry => entry.startsWith('POST ') || entry.startsWith('GET ')), a.relayed], [[], []],
    'an encrypted link never falls back to the server');
});
