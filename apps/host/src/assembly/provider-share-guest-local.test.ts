import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildProviderShareLink, type ProviderShareReceived } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../desktop/src/main/device-link/agentNetSharing.js';
import type { ProviderShareGuestSession } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import {
  configureProviderShareGuestPrefs,
  flushProviderShareGuestPrefs,
  isProviderShareCredentialConsentSkipped,
  resetProviderShareGuestPrefsForTests,
} from '../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { HostReceivedShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { ProviderShareGuestLocalVault } from '../agent/wave4/providerShareGuestLocalCore.js';
import {
  createHostProviderShareGuestLocal, createHostProviderShareGuestPrefs, type HostProviderShareGuestLocalDeps,
} from './provider-share-guest-local.js';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.js';

const endpoint = 'https://device-link.fixture.invalid';
const auth = 'https://auth.fixture.invalid';
const invitation = 'C'.repeat(43);
const share = { shareId: 'share-1', memberId: 'member-1', owner: { region: 'global' } } as unknown as ProviderShareReceived;
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function fixture(t: TestContext, extra: Partial<HostProviderShareGuestLocalDeps> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-guest-local-'));
  const file = path.join(root, 'provider-share-guest-prefs.json');
  configureProviderShareGuestPrefs({ resolvePath: () => file });
  t.after(async () => {
    await flushProviderShareGuestPrefs();
    resetProviderShareGuestPrefsForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = { held: false, generation: 1, calls: [] as Array<{ path: string; baseUrl: unknown; body: unknown; logLabel: unknown }> };
  const session = {
    pending: new Map(), current: () => true, active: () => false, refreshMembership: async () => {}, settled: () => {},
    shareOfMember: () => share.shareId, noteLeft: () => {}, dropMember: () => {},
  } as ProviderShareGuestSession;
  const requests: ReturnType<HostReceivedShareAccess['requests']> = {
    notifies: () => true, session: () => session, refresh: async () => {}, refreshAfterCurrent: async () => {},
    find: shareId => shareId === share.shareId ? share : null, directoryRegion: () => 'global',
  };
  const writable = () => { if (state.held) throw createIpcError('PRECONDITION_FAILED', 'held'); };
  const serverApi = (async (requestPath: string, init: { baseUrl?: unknown; body?: unknown; logLabel?: unknown; beforeDispatch?: () => void }) => {
    try { init.beforeDispatch?.(); }
    catch (cause) { throw Object.assign(new Error('Request was rejected before dispatch'), { code: 'REQUEST_NOT_SENT', cause }); }
    state.calls.push({ path: requestPath, baseUrl: init.baseUrl, body: init.body, logLabel: init.logLabel });
    if (requestPath === '/api/me/identity-card') return { card: 'card' };
    return { requestId: 'request-1', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' };
  }) as never;
  const local = createHostProviderShareGuestLocal({
    receivedShares: () => ({ requests: () => requests }) as unknown as HostReceivedShareAccess,
    serverApi,
    endpoint: () => endpoint,
    authApiBaseUrl: () => auth,
    encryptedSharing: () => false,
    holdGeneration: () => state.generation,
    writable,
    assertCurrent() {},
    ...extra,
  });
  const prepare = (raw: Record<string, unknown>) => local(registration, String(raw.action))!.prepare(raw, scope);
  return { state, file, writable, prepare };
}

async function commit(prepared: { result: unknown } | { commit(check: () => void): Promise<unknown> }) {
  assert.ok('commit' in prepared);
  return prepared.commit(() => {});
}

test('requests go to the device-link service and the identity card is bound to the invitation', async t => {
  const f = fixture(t);
  const state = await commit(await f.prepare({ action: 'send-request', link: buildProviderShareLink(invitation, endpoint) }));
  assert.equal((state as { status: string }).status, 'pending');
  const nonce = createHash('sha256').update(invitation).digest('hex');
  assert.deepEqual(f.state.calls.map(call => [call.path, call.baseUrl]), [
    ['/api/device-link/provider-shares/preview', endpoint],
    ['/api/me/identity-card', auth],
    ['/api/device-link/provider-shares/requests', endpoint],
  ]);
  assert.deepEqual(f.state.calls[1].body, { audience: 'cindy-provider-share', purpose: 'share-request', nonce });
  assert.deepEqual(f.state.calls[2].body, { invitation, identityCard: 'card' });
});

test('a profile hold or a new hold generation stops the next dispatch', async t => {
  const f = fixture(t);
  const held = await f.prepare({ action: 'withdraw', requestId: 'request-1' });
  f.state.held = true;
  await assert.rejects(commit(held), code('PRECONDITION_FAILED'));
  f.state.held = false;
  const moved = await f.prepare({ action: 'withdraw', requestId: 'request-1' });
  f.state.generation++;
  await assert.rejects(commit(moved), code('PRECONDITION_FAILED'));
  assert.deepEqual(f.state.calls, []);
});

test('credential consent is saved to the owner preferences only while the profile is writable', async t => {
  const f = fixture(t);
  f.state.held = true;
  await assert.rejects(commit(await f.prepare({ action: 'set-credential-consent', shareId: 'share-1', skip: true })), code('PRECONDITION_FAILED'));
  assert.equal(fs.existsSync(f.file), false);
  f.state.held = false;
  assert.deepEqual(await commit(await f.prepare({ action: 'set-credential-consent', shareId: 'share-1', skip: true })), { skip: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).shares, { 'share-1': { region: 'global', skipCredentialConsent: true } });
  const prefs = createHostProviderShareGuestPrefs(f.writable);
  assert.equal(prefs.isCredentialConsentSkipped('share-1'), true);
  f.state.held = true;
  assert.equal(prefs.retryRemovals(), undefined);
  f.state.held = false;
  await commit(await f.prepare({ action: 'leave', memberId: 'member-1' }));
  assert.equal(isProviderShareCredentialConsentSkipped('share-1'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).shares, {});
});

test('with a share writer, guest commands run inside its transactions under the profile and hold checks, and the bare vault context is never opened', async t => {
  const journal: string[] = [];
  const vault: ProviderShareGuestLocalVault = {
    open: check => { check(); return { device: () => 'device-a', allowsLegacy: () => true, known: () => [], request: async () => { throw new Error('not used'); } }; },
    commit: async (check, change) => { check(); journal.push('commit'); return change({ known: () => [], rememberGuest: () => null, rememberAliases() {} }); },
    async withRoutes(check, use) {
      check();
      journal.push('withRoutes');
      return use({ providerShareAliasPorts: (legacy: unknown) => ({ legacy, alias: () => null, allowsLegacy: () => true,
        captureScope: () => ({ isCurrent: () => true }) }) } as never);
    },
  };
  const f = fixture(t, { vault: () => vault, agentNet: () => { throw new Error('bare vault context'); } });
  await commit(await f.prepare({ action: 'withdraw', requestId: 'request-1' }));
  assert.deepEqual(journal, ['withRoutes']);
  assert.deepEqual(f.state.calls.map(call => call.path), ['/api/device-link/provider-shares/requests/request-1/withdraw']);
  const held = await f.prepare({ action: 'withdraw', requestId: 'request-1' });
  f.state.held = true;
  await assert.rejects(commit(held), code('PRECONDITION_FAILED'));
  f.state.held = false;
  const moved = await f.prepare({ action: 'withdraw', requestId: 'request-1' });
  f.state.generation++;
  await assert.rejects(commit(moved), code('PRECONDITION_FAILED'));
  assert.deepEqual([journal, f.state.calls.length], [['withRoutes'], 1]);
});

test('a background poll through the share writer saves nothing once the hold generation moved during its relay request', async t => {
  const journal: string[] = [];
  const target = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.fixture.invalid', networkId: 'public:test',
    rootPublicKey: 'root', hostDeviceId: 'host-device', region: 'global', guest: true, aliases: { requests: ['request-1'] } } as AgentNetSharingRoute;
  let f!: ReturnType<typeof fixture>;
  const vault: ProviderShareGuestLocalVault = {
    open: check => {
      check();
      return { device: () => 'device-a', allowsLegacy: () => true, known: () => [target], async request(_route, requestPath) {
        check();
        journal.push(`relay ${requestPath}`);
        f.state.generation++;
        return { requestId: 'request-1', status: 'approved', shareId: 'share-1', memberId: 'member-1', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' };
      } };
    },
    commit: async (check, change) => { check(); journal.push('commit'); return change({ known: () => [target], rememberGuest: () => target, rememberAliases() {} }); },
    withRoutes: async () => { throw new Error('not used'); },
  };
  f = fixture(t, { vault: () => vault });
  await assert.rejects(f.prepare({ action: 'get-request', requestId: 'request-1' }), code('PRECONDITION_FAILED'));
  assert.deepEqual([journal, f.state.calls], [['relay /api/device-link/provider-shares/requests/request-1'], []]);
});

test('a share writer dependency with no writer right now never falls back to the bare vault context', async t => {
  const f = fixture(t, { vault: () => null, agentNet: () => { throw new Error('bare vault context'); } });
  await commit(await f.prepare({ action: 'withdraw', requestId: 'request-1' }));
  assert.deepEqual(f.state.calls.map(call => call.path), ['/api/device-link/provider-shares/requests/request-1/withdraw']);
});
