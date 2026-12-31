import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProviderShareScopeChangedError, type ProviderShareApi } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import {
  createProviderShareOwnerWriteLocal,
  type ProviderShareOwnerWriteLocalSources,
  type ProviderShareOwnerWriteRuntime,
} from './providerShareOwnerWriteLocalCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const linkId = 'a'.repeat(64);
const provider = { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], auth: { method: 'oauth', native: 'codex' } } as unknown as ProviderView;

const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };

function throwIpcErrorForTest(code: string): never {
  throw Object.assign(new Error('caller closed'), { code });
}

function sha(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function harness(overrides: Partial<ProviderShareOwnerWriteLocalSources> = {}, runtime: Partial<ProviderShareOwnerWriteRuntime> = {}) {
  const calls: string[] = [];
  const owner: ProviderShareOwnerWriteRuntime = {
    running: () => true,
    refresh: async reason => { calls.push(`refresh:${reason}`); },
    requireComplete: () => { calls.push('complete'); },
    markActive: () => { calls.push('active'); },
    captureMemberWrite: memberId => { calls.push(`capture:${memberId}`); return () => { calls.push(`member-check:${memberId}`); }; },
    applyLinkRevocation: id => { calls.push(`apply-link:${id.slice(0, 4)}`); },
    applyRequestDecision: id => { calls.push(`apply-request:${id}`); },
    applyMemberChange: (id, status, proof) => { calls.push(`apply-member:${id}:${status}:${proof ? 'proof' : 'none'}`); },
    captureMemberCommit: (id, route) => {
      calls.push(`commit:${id}:${route ? route.resourceId : 'legacy'}`);
      return () => ({ member: undefined, isCurrent: () => true, allowsResume: () => true });
    },
    ownedShareOf: (category, id) => state.owned.get(`${category}:${id}`) ?? null,
    ...runtime,
  };
  const state = { owner: owner as ProviderShareOwnerWriteRuntime | null, active: false, legacy: true, selected: null as unknown, aliases: new Set<string>(),
    stored: new Map<string, AgentNetSharingRoute>(), invitations: [] as string[], approvedShare: undefined as string | undefined,
    owned: new Map<string, string>() };
  const sources: ProviderShareOwnerWriteLocalSources = {
    owner: () => state.owner,
    api: {
      revokeLink: async id => { calls.push(`api:revoke:${id.slice(0, 4)}`); return {}; },
      approve: async id => { calls.push(`api:approve:${id}`); return {}; },
      reject: async id => { calls.push(`api:reject:${id}`); return {}; },
      setMember: async (id, status) => { calls.push(`api:member:${id}:${status}`); return { status: status === 'remove' ? 'removed' : status === 'pause' ? 'paused' : 'active', authorityCommit: { member: undefined, isCurrent: () => true, allowsResume: () => true } }; },
    },
    agentNet: {
      active: () => state.active,
      allowsLegacy: () => state.legacy,
      selectedRoute: () => state.selected,
      alias: (category, id) => [...state.stored.values()].find(route => route.aliases?.[category]?.includes(id))
        ?? (state.aliases.has(`${category}:${id}`) ? { category } : null),
      route: resourceId => state.stored.get(resourceId) ?? null,
    },
    link: {
      remoteControlEnabled: () => true,
      remoteInvocationAllowed: () => true,
      pluginEngineOffered: () => false,
      pluginEngineView: () => undefined,
      listProviders: async () => [provider],
      deviceId: () => 'device-1',
      linkFor: invitation => `https://share.example/${invitation}`,
    },
    ownerLinks: {
      aliasPorts: check => ({
        legacy: { createLink: async input => {
          calls.push(`api:create:${input.providerLabel}:${input.identityCard}`);
          return { invitation: 'inv', expiresAt: '2026-12-22T00:00:00.000Z', linkId: 'l1' };
        } } as Partial<ProviderShareApi> as ProviderShareApi,
        scoped: route => ({ createLink: async (input: Parameters<ProviderShareApi['createLink']>[0]) => {
          calls.push(`route:create:v${route.v}:${input.providerLabel}:${input.identityCard}`);
          const invitation = state.invitations.shift() ?? 'enc-inv';
          return { shareId: 'share-9', invitation, expiresAt: '2026-12-22T00:00:00.000Z', linkId: sha(invitation) };
        },
        revokeLink: async (id: string) => { calls.push(`route:revoke:${route.resourceId}:${id.slice(0, 4)}`); return {}; },
        approve: async (id: string) => { calls.push(`route:approve:${route.resourceId}:${id}`); return { shareId: state.approvedShare ?? route.resourceId, memberId: 'm-new' }; },
        reject: async (id: string) => { calls.push(`route:reject:${route.resourceId}:${id}`); return {}; },
        setMember: async (id: string, action: string) => {
          calls.push(`route:member:${route.resourceId}:${id}:${action}`);
          return { status: action === 'remove' ? 'removed' : action === 'pause' ? 'paused' : 'active' };
        },
        }) as unknown as ProviderShareApi,
        active: () => state.active,
        allowsLegacy: () => state.legacy,
        selectedRoute: () => state.selected as AgentNetSharingRoute | null,
        alias: (category, id) => [...state.stored.values()].find(route => route.aliases?.[category]?.includes(id)) ?? null,
        route: resourceId => state.stored.get(resourceId) ?? null,
        rememberService: route => { check(); calls.push(`service:v${route.v}`); },
        rememberHost: (resourceId, route) => {
          check();
          calls.push(`host:${resourceId}:v${route.v}`);
          state.stored.set(resourceId, { ...route, resourceId, aliases: state.stored.get(resourceId)?.aliases });
        },
        rememberAliases: (route, aliases) => {
          check();
          calls.push(`aliases:${route.resourceId}:${aliases.invitations?.join(',')}`);
          state.stored.set(route.resourceId, { ...route, aliases: { ...route.aliases, ...aliases } });
        },
        rememberGuest: () => { throw new Error('unused'); },
        retireGuest: () => { throw new Error('unused'); },
        forgetMember: () => { throw new Error('unused'); },
        captureMemberCommit: () => { throw new Error('unused'); },
        identityCard: async (purpose, nonce) => { check(); calls.push(`card:${purpose}:${nonce.slice(0, 8)}`); return 'card-legacy'; },
        deviceId: () => 'device-1',
        sha256Hex: sha,
        captureScope: () => ({ isCurrent: () => { try { check(); return true; } catch { return false; } } }),
      }),
      linkFor: (route, invitation) => `agent-net://${route.resourceId}/${invitation}`,
    },
    approvalWindows: { clearRequestQuiet: async providerId => { calls.push(`quiet:${providerId}`); } },
    memberNotes: { set: async (memberId, note, check) => { check(); calls.push(`note:${memberId}:${note}`); } },
    captureOwner: () => { calls.push('owner'); return () => undefined; },
    assertCurrent() {},
    ...overrides,
  };
  return { calls, state, owner, sources, local: createProviderShareOwnerWriteLocal(sources) };
}

async function commit(local: ReturnType<typeof harness>['local'], raw: Record<string, unknown>, check: () => void = () => undefined) {
  const prepared = await local(registration, String(raw.action))!.prepare(raw, scope);
  assert.ok('commit' in prepared);
  return prepared.commit(check);
}

test('only the dormant Host assembly loads the owner write port and it stays out of the Host registry', () => {
  const importers: string[] = [];
  const localPorts = path.join('assembly', 'provider-share-local-ports.ts');
  const localPortsImport = "import { createProviderShareOwnerWriteLocal } from '../agent/wave4/providerShareOwnerWriteLocalCore.js';";
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)
        && fs.readFileSync(file, 'utf8').replace(path.relative(src, file) === localPorts ? localPortsImport : '', '').includes('providerShareOwnerWriteLocalCore')) importers.push(path.relative(src, file));
    }
  };
  walk(src);
  assert.deepEqual(importers.sort(), [path.join('agent', 'wave4', 'providerShareOwnerWriteHostCore.ts'), path.join('assembly', 'provider-share-owner-write.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('refuses share link creation for local-only Google AI Ultra even when remoteInvocationAllowed is stubbed true', async () => {
  const ultraProvider = { id: 'google-ai-ultra', name: 'Google AI Ultra (Pi)', connected: true, agents: ['pi'], auth: { method: 'oauth' } } as unknown as ProviderView;
  const { local, calls } = harness({
    link: {
      remoteControlEnabled: () => true,
      remoteInvocationAllowed: () => true,
      pluginEngineOffered: () => false,
      pluginEngineView: () => undefined,
      listProviders: async () => [ultraProvider],
      deviceId: () => 'device-1',
      linkFor: invitation => `https://share.example/${invitation}`,
    },
  });
  await assert.rejects(
    commit(local, { action: 'create-link', providerId: 'google-ai-ultra' }),
    code('PRECONDITION_FAILED'),
  );
  assert.deepEqual(calls, []);
});

test('writes always return a commit and leave other actions to the next port', async () => {
  const { local, calls } = harness();
  assert.equal(local(registration, 'owned'), undefined);
  const prepared = await local(registration, 'approve')!.prepare({ action: 'approve', requestId: 'r1' }, scope);
  assert.ok('commit' in prepared);
  assert.deepEqual(calls, []);
  await assert.rejects(local(registration, 'revoke-link')!.prepare({ action: 'revoke-link', linkId: 'short' }, scope), code('INVALID_PARAMS'));
  await assert.rejects(local(registration, 'set-member')!.prepare({ action: 'set-member', memberId: 'm1', status: 'ban' }, scope), code('INVALID_PARAMS'));
  await assert.rejects(local(registration, 'set-member-note')!.prepare({ action: 'set-member-note', memberId: 'm1', note: 'x'.repeat(10_000) }, scope), code('INVALID_PARAMS'));
});

test('missing sources refuse before any server or local write', async () => {
  const cases: Array<[Partial<ProviderShareOwnerWriteLocalSources>, Record<string, unknown>, string]> = [
    [{ owner: undefined }, { action: 'approve', requestId: 'r1' }, 'PRECONDITION_FAILED'],
    [{ owner: () => null }, { action: 'reject', requestId: 'r1' }, 'PRECONDITION_FAILED'],
    [{ api: undefined }, { action: 'revoke-link', linkId }, 'PRECONDITION_FAILED'],
    [{ link: undefined }, { action: 'create-link', providerId: 'openai' }, 'PRECONDITION_FAILED'],
    [{ approvalWindows: undefined }, { action: 'create-link', providerId: 'openai' }, 'PRECONDITION_FAILED'],
    [{ memberNotes: undefined }, { action: 'set-member-note', memberId: 'm1', note: 'hi' }, 'PRECONDITION_FAILED'],
    [{ agentNet: undefined }, { action: 'set-member', memberId: 'm1', status: 'pause' }, 'UNSUPPORTED_CAPABILITY'],
  ];
  for (const [overrides, raw, expected] of cases) {
    const { local, calls } = harness(overrides);
    await assert.rejects(local(registration, String(raw.action))!.prepare(raw, scope), code(expected), JSON.stringify(raw));
    assert.deepEqual(calls, [], JSON.stringify(raw));
  }
  const { local } = harness({ agentNet: undefined });
  assert.ok('commit' in await local(registration, 'set-member-note')!.prepare({ action: 'set-member-note', memberId: 'm1', note: 'hi' }, scope));
});

test('Agent-Net routes, aliases and encrypted-only policy refuse instead of falling back to the legacy server', async () => {
  const setups: Array<[(state: ReturnType<typeof harness>['state']) => void, Record<string, unknown>]> = [
    [state => { state.legacy = false; }, { action: 'create-link', providerId: 'openai' }],
    [state => { state.legacy = false; }, { action: 'approve', requestId: 'r1' }],
    [state => { state.legacy = false; }, { action: 'revoke-link', linkId }],
  ];
  for (const [setup, raw] of setups) {
    const { local, state, calls } = harness();
    setup(state);
    await assert.rejects(local(registration, String(raw.action))!.prepare(raw, scope), code('UNSUPPORTED_CAPABILITY'), JSON.stringify(raw));
    assert.deepEqual(calls, []);
  }
  for (const raw of [{ action: 'revoke-link', linkId }, { action: 'approve', requestId: 'r1' }, { action: 'reject', requestId: 'r1' },
    { action: 'set-member', memberId: 'm1', status: 'remove' }] as Array<Record<string, unknown>>) {
    const { local, state, calls } = harness({ ownerLinks: undefined });
    state.aliases.add(`invitations:${linkId}`).add('requests:r1').add('members:m1');
    await assert.rejects(local(registration, String(raw.action))!.prepare(raw, scope), code('UNSUPPORTED_CAPABILITY'), JSON.stringify(raw));
    assert.deepEqual(calls, []);
  }
  const { local, state, calls } = harness();
  state.aliases.add('requests:r9');
  await commit(local, { action: 'approve', requestId: 'r1' });
  assert.ok(calls.includes('api:approve:r1'));
  const late = harness();
  const prepared = await late.local(registration, 'approve')!.prepare({ action: 'approve', requestId: 'r1' }, scope);
  late.state.legacy = false;
  assert.ok('commit' in prepared);
  await assert.rejects(prepared.commit(() => undefined), code('UNSUPPORTED_CAPABILITY'));
  assert.deepEqual(late.calls, []);
});

test('an Agent-Net route that appears during the admission refresh, provider listing or identity-card fetch still keeps the write off the legacy server', async () => {
  const routes: Array<[Record<string, unknown>, (state: ReturnType<typeof harness>['state']) => void]> = [
    [{ action: 'set-member', memberId: 'm1', status: 'pause' }, state => { state.aliases.add('members:m1'); }],
    [{ action: 'approve', requestId: 'r1' }, state => { state.legacy = false; }],
  ];
  for (const [raw, appear] of routes) {
    const f = harness({}, { refresh: async reason => { f.calls.push(`refresh:${reason}`); appear(f.state); } });
    await assert.rejects(commit(f.local, raw), code('UNSUPPORTED_CAPABILITY'), JSON.stringify(raw));
    assert.ok(!f.calls.some(call => call.startsWith('api:')), JSON.stringify(raw));
  }
  const changes: Array<[string, (state: ReturnType<typeof harness>['state']) => void]> = [
    ['agent-net became active', state => { state.active = true; }],
    ['route selected', state => { state.selected = { v: 2, resourceId: 'share-late' }; }],
  ];
  for (const [label, appear] of changes) {
    const base = harness();
    let late: ReturnType<typeof harness> | undefined;
    late = harness({ ownerLinks: {
      aliasPorts: check => ({ ...base.sources.ownerLinks!.aliasPorts(check), identityCard: async () => {
        await Promise.resolve();
        appear(late!.state);
        return 'card-legacy';
      } }),
      linkFor: base.sources.ownerLinks!.linkFor,
    } });
    await assert.rejects(commit(late.local, { action: 'create-link', providerId: 'openai' }), ProviderShareScopeChangedError, label);
    assert.ok(!base.calls.some(call => call.startsWith('api:create') || call.startsWith('route:create')), label);
  }
});

test('a caller that goes away while admission yields never reaches the server, including revoke-link without a refresh', async () => {
  for (const raw of [
    { action: 'revoke-link', linkId },
    { action: 'approve', requestId: 'r1' },
    { action: 'reject', requestId: 'r1' },
    { action: 'set-member', memberId: 'm1', status: 'pause' },
    { action: 'create-link', providerId: 'openai' },
  ] as Array<Record<string, unknown>>) {
    const f = harness();
    const prepared = await f.local(registration, String(raw.action))!.prepare(raw, scope);
    assert.ok('commit' in prepared);
    let gone = false;
    const pending = prepared.commit(() => { if (gone) throwIpcErrorForTest('PRECONDITION_FAILED'); });
    gone = true;
    await assert.rejects(pending, code('PRECONDITION_FAILED'), JSON.stringify(raw));
    assert.ok(!f.calls.some(call => call.startsWith('api:')), JSON.stringify(raw));
  }
});

test('every server write hands the caller, lease and route check to the dispatch, not only to the pre-send check', async () => {
  for (const raw of [
    { action: 'revoke-link', linkId },
    { action: 'approve', requestId: 'r1' },
    { action: 'reject', requestId: 'r1' },
    { action: 'set-member', memberId: 'm1', status: 'pause' },
    { action: 'create-link', providerId: 'openai' },
  ] as Array<Record<string, unknown>>) {
    let gone = false;
    const dispatch = (label: string, check?: () => void) => { gone = true; check?.(); return label; };
    const links = harness().sources.ownerLinks!;
    const f = harness({ api: {
      revokeLink: async (_id, check) => { throw new Error(dispatch('revoke sent', check)); },
      approve: async (_id, check) => { throw new Error(dispatch('approve sent', check)); },
      reject: async (_id, check) => { throw new Error(dispatch('reject sent', check)); },
      setMember: async (_id, _status, check) => { throw new Error(dispatch('member sent', check)); },
    }, ownerLinks: { ...links, aliasPorts: check => ({
      ...links.aliasPorts(() => undefined),
      legacy: { createLink: async () => { throw new Error(dispatch('create-link sent', check)); } } as Partial<ProviderShareApi> as ProviderShareApi,
    }) } });
    await assert.rejects(commit(f.local, raw, () => { if (gone) throwIpcErrorForTest('PRECONDITION_FAILED'); }),
      code('PRECONDITION_FAILED'), JSON.stringify(raw));
  }
});

test('switching to another relay of the same version while the identity card is fetched does not sign a link for the old relay', async () => {
  const relay = (server: string) => ({ v: 2, kind: 'provider-share', resourceId: '', server, networkId: 'n', rootPublicKey: 'k' });
  const base = harness();
  let late: ReturnType<typeof harness> | undefined;
  late = harness({ ownerLinks: {
    aliasPorts: check => ({ ...base.sources.ownerLinks!.aliasPorts(check), identityCard: async () => {
      await Promise.resolve();
      late!.state.selected = base.state.selected = relay('https://relay-b.example');
      return 'card-v2';
    } }),
    linkFor: base.sources.ownerLinks!.linkFor,
  } });
  late.state.selected = base.state.selected = relay('https://relay-a.example');
  await assert.rejects(commit(late.local, { action: 'create-link', providerId: 'openai' }), ProviderShareScopeChangedError);
  assert.ok(!base.calls.some(call => call.startsWith('service:') || call.startsWith('route:create') || call.startsWith('api:create')), base.calls.join());
});

test('an encrypted create-link hands the caller, lease and route check to the Agent-Net dispatch', async () => {
  let gone = false;
  const base = harness();
  const links = base.sources.ownerLinks!;
  const f = harness({ ownerLinks: { ...links, aliasPorts: check => ({
    ...links.aliasPorts(() => undefined),
    scoped: () => ({ createLink: async () => { gone = true; check(); throw new Error('encrypted create-link sent'); } }) as Partial<ProviderShareApi> as ProviderShareApi,
    rememberService: () => undefined,
  }) } });
  f.state.selected = base.state.selected = { v: 3, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  await assert.rejects(commit(f.local, { action: 'create-link', providerId: 'openai' }, () => { if (gone) throwIpcErrorForTest('PRECONDITION_FAILED'); }),
    code('PRECONDITION_FAILED'));
});

test('approve admits against a refreshed complete snapshot, then writes, applies and refreshes in the desktop order', async () => {
  const { local, calls } = harness();
  assert.deepEqual(await commit(local, { action: 'approve', requestId: 'r1' }), { ok: true });
  assert.deepEqual(calls, ['owner', 'refresh:management', 'complete', 'api:approve:r1', 'apply-request:r1', 'refresh:approve']);
});

test('set-member hands the authority proof to the local member change', async () => {
  const { local, calls } = harness();
  await commit(local, { action: 'set-member', memberId: 'm1', status: 'remove' });
  assert.deepEqual(calls.slice(-3), ['api:member:m1:remove', 'apply-member:m1:removed:proof', 'refresh:member']);
});

test('create-link labels the provider, clears the quiet window and returns the share link', async () => {
  const { local, calls } = harness();
  const created = await commit(local, { action: 'create-link', providerId: 'openai' });
  assert.deepEqual(created, { link: 'https://share.example/inv', expiresAt: '2026-12-22T00:00:00.000Z', linkId: 'l1' });
  assert.deepEqual(calls, [`card:share-link:${sha('device-1:openai').slice(0, 8)}`, 'api:create:OpenAI:card-legacy', 'active', 'refresh:link', 'quiet:openai']);
  const off = harness({ link: {
    remoteControlEnabled: () => false, remoteInvocationAllowed: () => true, pluginEngineOffered: () => false, pluginEngineView: () => undefined,
    listProviders: async () => [provider], deviceId: () => 'device-1', linkFor: invitation => invitation,
  } });
  await assert.rejects(commit(off.local, { action: 'create-link', providerId: 'openai' }), code('PRECONDITION_FAILED'));
  assert.deepEqual(off.calls, []);
});

test('with a selected Agent-Net route create-link makes an encrypted link and records the invitation alias (O2)', async () => {
  const { local, calls, state } = harness();
  state.selected = { v: 3, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  state.legacy = false;
  const created = await commit(local, { action: 'create-link', providerId: 'openai' });
  assert.deepEqual(created, { link: 'agent-net://share-9/enc-inv', expiresAt: '2026-12-22T00:00:00.000Z', linkId: sha('enc-inv') });
  assert.deepEqual(calls, [
    'service:v3',
    'route:create:v3:OpenAI:private-device',
    'host:share-9:v3',
    `aliases:share-9:${sha('enc-inv')}`,
    'active', 'refresh:link', 'quiet:openai',
  ]);
});

test('a second encrypted link for the same share keeps the first invitation alias, so revoking it never falls back to the legacy server', async () => {
  const { local, calls, state } = harness();
  state.selected = { v: 2, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  state.invitations = ['enc-1', 'enc-2'];
  await commit(local, { action: 'create-link', providerId: 'openai' });
  await commit(local, { action: 'create-link', providerId: 'openai' });
  assert.deepEqual(state.stored.get('share-9')?.aliases?.invitations, [sha('enc-1'), sha('enc-2')]);
  assert.ok(calls.includes(`aliases:share-9:${sha('enc-1')},${sha('enc-2')}`));
  state.invitations = ['enc-1'];
  await commit(local, { action: 'create-link', providerId: 'openai' });
  assert.deepEqual(state.stored.get('share-9')?.aliases?.invitations, [sha('enc-1'), sha('enc-2')]);
  calls.length = 0;
  state.legacy = false;
  await commit(local, { action: 'revoke-link', linkId: sha('enc-1') });
  assert.ok(calls.includes(`route:revoke:share-9:${sha('enc-1').slice(0, 4)}`), calls.join());
  assert.ok(!calls.some(call => call.startsWith('api:')), calls.join());
});

test('revoke, approve and reject on an Agent-Net alias go to that route, and an approval alias that appears during the admission refresh is honoured', async () => {
  const shareRoute = (aliases: NonNullable<AgentNetSharingRoute['aliases']>): AgentNetSharingRoute =>
    ({ v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k', aliases }) as AgentNetSharingRoute;
  for (const [raw, expected] of [
    [{ action: 'revoke-link', linkId }, `route:revoke:share-1:${linkId.slice(0, 4)}`],
    [{ action: 'approve', requestId: 'r1' }, 'route:approve:share-1:r1'],
    [{ action: 'reject', requestId: 'r1' }, 'route:reject:share-1:r1'],
  ] as Array<[Record<string, unknown>, string]>) {
    const f = harness({}, { refresh: async reason => {
      f.calls.push(`refresh:${reason}`);
      f.state.stored.set('share-1', shareRoute({ invitations: [linkId], requests: ['r1'] }));
    } });
    if (raw.action === 'revoke-link') f.state.stored.set('share-1', shareRoute({ invitations: [linkId] }));
    await commit(f.local, raw);
    assert.ok(f.calls.includes(expected), f.calls.join());
    assert.ok(!f.calls.some(call => call.startsWith('api:')), f.calls.join());
  }
  const approved = harness();
  approved.state.stored.set('share-1', shareRoute({ requests: ['r1'] }));
  await commit(approved.local, { action: 'approve', requestId: 'r1' });
  assert.deepEqual(approved.state.stored.get('share-1')?.aliases?.members, ['m-new']);
  const conflict = harness();
  conflict.state.stored.set('share-1', shareRoute({ requests: ['r1'] }));
  conflict.state.approvedShare = 'share-other';
  await assert.rejects(commit(conflict.local, { action: 'approve', requestId: 'r1' }), /AGENT_NET_SHARING_ROUTE_CONFLICT/);
});

test('an aliased write refuses when the alias API sees no alias or a different route, and never falls back to the legacy server', async () => {
  const route = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k', aliases: { requests: ['r1'], invitations: [linkId] } } as AgentNetSharingRoute;
  for (const seen of [null, { ...route, server: 'https://relay-b.example' }]) {
    for (const raw of [{ action: 'revoke-link', linkId }, { action: 'approve', requestId: 'r1' }, { action: 'reject', requestId: 'r1' }] as Array<Record<string, unknown>>) {
      const base = harness();
      const f = harness({ ownerLinks: { ...base.sources.ownerLinks!, aliasPorts: check => ({
        ...base.sources.ownerLinks!.aliasPorts(check),
        alias: () => seen,
        legacy: new Proxy({}, { get: (_target, name) => async () => { base.calls.push(`legacy:${String(name)}`); return {}; } }) as ProviderShareApi,
      }) } });
      f.state.stored.set('share-1', route);
      await assert.rejects(commit(f.local, raw), code('UNSUPPORTED_CAPABILITY'), JSON.stringify([raw, seen?.server]));
      assert.ok(!base.calls.some(call => call.startsWith('legacy:') || call.startsWith('route:')), base.calls.join());
      assert.ok(!f.calls.some(call => call.startsWith('api:')), f.calls.join());
    }
  }
});

test('set-member on an Agent-Net member goes to its route with a member commit captured for that route', async () => {
  const route = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k',
    aliases: { members: ['m1'] } } as AgentNetSharingRoute;
  const f = harness();
  f.state.stored.set('share-1', route);
  assert.deepEqual(await commit(f.local, { action: 'set-member', memberId: 'm1', status: 'pause' }), { ok: true });
  assert.deepEqual(f.calls.filter(call => /^(commit|route|api|apply-member):/.test(call)),
    ['commit:m1:share-1', 'route:member:share-1:m1:pause', 'apply-member:m1:paused:proof']);
  const legacy = harness();
  await commit(legacy.local, { action: 'set-member', memberId: 'm2', status: 'pause' });
  assert.ok(legacy.calls.includes('api:member:m2:pause') && !legacy.calls.some(call => call.startsWith('route:')), legacy.calls.join());
});

test('an object whose alias is missing but whose share has an Agent-Net host route never falls back to the legacy server', async () => {
  const route = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k' } as AgentNetSharingRoute;
  for (const [raw, key] of [
    [{ action: 'set-member', memberId: 'm1', status: 'remove' }, 'members:m1'],
    [{ action: 'approve', requestId: 'r1' }, 'requests:r1'],
    [{ action: 'reject', requestId: 'r1' }, 'requests:r1'],
    [{ action: 'revoke-link', linkId }, `invitations:${linkId}`],
  ] as Array<[Record<string, unknown>, string]>) {
    const f = harness();
    f.state.stored.set('share-1', route);
    f.state.owned.set(key, 'share-1');
    await assert.rejects(commit(f.local, raw), code('UNSUPPORTED_CAPABILITY'), JSON.stringify(raw));
    assert.ok(!f.calls.some(call => call.startsWith('api:') || call.startsWith('route:')), f.calls.join());
    const legacyShare = harness();
    legacyShare.state.owned.set(key, 'share-legacy');
    await commit(legacyShare.local, raw);
    assert.ok(legacyShare.calls.some(call => call.startsWith('api:')), legacyShare.calls.join());
  }
  const healed = harness({}, { refresh: async reason => {
    healed.calls.push(`refresh:${reason}`);
    healed.state.stored.set('share-1', { ...route, aliases: { members: ['m1'] } });
  } });
  healed.state.stored.set('share-1', route);
  healed.state.owned.set('members:m1', 'share-1');
  await commit(healed.local, { action: 'set-member', memberId: 'm1', status: 'pause' });
  assert.ok(healed.calls.includes('route:member:share-1:m1:pause'), healed.calls.join());
});

test('with the list source wired, an unaliased object falls back to the legacy server only when its share was listed by the legacy server', async () => {
  for (const [raw, key] of [
    [{ action: 'set-member', memberId: 'm1', status: 'pause' }, 'members:m1'],
    [{ action: 'approve', requestId: 'r1' }, 'requests:r1'],
    [{ action: 'reject', requestId: 'r1' }, 'requests:r1'],
    [{ action: 'revoke-link', linkId }, `invitations:${linkId}`],
  ] as Array<[Record<string, unknown>, string]>) {
    for (const source of ['agent-net', 'unknown'] as const) {
      const f = harness({ listSource: shareId => shareId === 'share-1' ? source : 'legacy' });
      f.state.owned.set(key, 'share-1');
      await assert.rejects(commit(f.local, raw), code('UNSUPPORTED_CAPABILITY'), `${source} ${JSON.stringify(raw)}`);
      assert.ok(!f.calls.some(call => call.startsWith('api:') || call.startsWith('route:')), f.calls.join());
    }
    const legacy = harness({ listSource: () => 'legacy' });
    legacy.state.owned.set(key, 'share-1');
    await commit(legacy.local, raw);
    assert.ok(legacy.calls.some(call => call.startsWith('api:')), legacy.calls.join());
    const unlisted = harness({ listSource: () => 'unknown' });
    await commit(unlisted.local, raw);
    assert.ok(unlisted.calls.some(call => call.startsWith('api:')), unlisted.calls.join());
  }
});

test('revoking an unaliased link refreshes a missing owner list first and never treats an unknown list as a legacy share', async () => {
  const route = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k' } as AgentNetSharingRoute;
  const key = `invitations:${linkId}`;
  for (const owned of ['share-1', 'share-legacy', null] as const) {
    let loaded = false;
    const f = harness({}, {
      ownedShareOf: (category, id) => loaded ? f.state.owned.get(`${category}:${id}`) ?? null : undefined,
      refresh: async reason => { f.calls.push(`refresh:${reason}`); loaded = true; },
    });
    f.state.stored.set('share-1', route);
    if (owned) f.state.owned.set(key, owned);
    const run = commit(f.local, { action: 'revoke-link', linkId });
    if (owned === 'share-1') await assert.rejects(run, code('UNSUPPORTED_CAPABILITY'));
    else await run;
    assert.equal(f.calls.filter(call => call === 'refresh:management').length, 1, f.calls.join());
    assert.equal(f.calls.some(call => call.startsWith('api:revoke')), owned !== 'share-1', f.calls.join());
  }
  const stuck = harness({}, { ownedShareOf: () => undefined });
  stuck.state.stored.set('share-1', route);
  await assert.rejects(commit(stuck.local, { action: 'revoke-link', linkId }), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.ok(!stuck.calls.some(call => call.startsWith('api:') || call.startsWith('route:')), stuck.calls.join());
  const aliased = harness({}, { ownedShareOf: () => undefined });
  aliased.state.stored.set('share-1', { ...route, aliases: { invitations: [linkId] } });
  await commit(aliased.local, { action: 'revoke-link', linkId });
  assert.ok(!aliased.calls.includes('refresh:management') && aliased.calls.some(call => call.startsWith('route:revoke')), aliased.calls.join());
});

test('an aliased write hands the caller, lease and route check to the Agent-Net dispatch', async () => {
  for (const [raw, swap] of [
    [{ action: 'approve', requestId: 'r1' }, false],
    [{ action: 'approve', requestId: 'r1' }, true],
  ] as Array<[Record<string, unknown>, boolean]>) {
    let gone = false;
    const base = harness();
    const route = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k', aliases: { requests: ['r1'] } } as AgentNetSharingRoute;
    const f = harness({ ownerLinks: { ...base.sources.ownerLinks!, aliasPorts: check => ({
      ...base.sources.ownerLinks!.aliasPorts(() => undefined),
      alias: () => route,
      scoped: () => ({ approve: async () => {
        if (swap) f.state.stored.set('share-1', { ...route, server: 'https://relay-b.example' });
        else gone = true;
        check();
        throw new Error('aliased approve sent');
      } }) as Partial<ProviderShareApi> as ProviderShareApi,
    }) } });
    f.state.stored.set('share-1', route);
    await assert.rejects(commit(f.local, raw, () => { if (gone) throwIpcErrorForTest('PRECONDITION_FAILED'); }),
      code(swap ? 'UNSUPPORTED_CAPABILITY' : 'PRECONDITION_FAILED'));
  }
});

test('a write through the Agent-Net alias store reports the caller, lease or owner failure itself, not a scope change', async () => {
  const route = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example', networkId: 'n', rootPublicKey: 'k', aliases: { requests: ['r1'], invitations: [linkId], members: ['m1'] } } as AgentNetSharingRoute;
  const encrypted = { v: 3, kind: 'provider-share', resourceId: '', server: 'https://relay.example' } as AgentNetSharingRoute;
  const cases: Array<[string, Record<string, unknown>, AgentNetSharingRoute | null]> = [
    ['aliased revoke-link', { action: 'revoke-link', linkId }, null],
    ['aliased approve', { action: 'approve', requestId: 'r1' }, null],
    ['aliased reject', { action: 'reject', requestId: 'r1' }, null],
    ['aliased set-member', { action: 'set-member', memberId: 'm1', status: 'pause' }, null],
    ['encrypted create-link', { action: 'create-link', providerId: 'openai' }, encrypted],
    ['legacy create-link card', { action: 'create-link', providerId: 'openai' }, null],
  ];
  for (const [label, raw, selected] of cases) {
    for (const lost of ['lease', 'owner'] as const) {
      let gone = false;
      const base = harness();
      const sent: string[] = [];
      let f: ReturnType<typeof harness> | undefined;
      const lose = () => {
        if (lost === 'lease') gone = true;
        else f!.state.owner = { ...f!.owner };
      };
      f = harness({ ownerLinks: { ...base.sources.ownerLinks!, aliasPorts: check => {
        const ports = base.sources.ownerLinks!.aliasPorts(check);
        const dispatch = (name: string) => async () => {
          lose();
          if (!ports.captureScope().isCurrent()) throw new ProviderShareScopeChangedError();
          sent.push(name);
          return {};
        };
        return {
          ...ports,
          alias: () => route,
          identityCard: async () => {
            if (label === 'legacy create-link card') lose();
            return 'card-legacy';
          },
          scoped: () => ({ createLink: dispatch('create'), revokeLink: dispatch('revoke'), approve: dispatch('approve'), reject: dispatch('reject'),
            setMember: dispatch('member') }) as unknown as ProviderShareApi,
          rememberService: () => undefined,
        };
      } } });
      if (raw.action !== 'create-link') f.state.stored.set('share-1', route);
      f.state.selected = base.state.selected = selected;
      const failure = lost === 'lease'
        ? code('WRITE_LEASE_LOST')
        : (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /Provider share scope changed/.test(error.message ?? '');
      await assert.rejects(commit(f.local, raw, () => { if (gone) throwIpcErrorForTest('WRITE_LEASE_LOST'); }), failure, `${label} ${lost}`);
      assert.deepEqual(sent, [], `${label} ${lost}`);
      assert.ok(!base.calls.some(call => call.startsWith('api:create')), `${label} ${lost}`);
    }
  }
});

test('create-link refuses rather than guessing when Agent-Net is not ready or link routes are missing', async () => {
  const notReady = harness();
  notReady.state.active = true;
  await assert.rejects(notReady.local(registration, 'create-link')!.prepare({ action: 'create-link', providerId: 'openai' }, scope), code('DEVICE_LINK_NOT_CONNECTED'));
  const noRoutes = harness({ ownerLinks: undefined });
  noRoutes.state.selected = { v: 2 };
  await assert.rejects(noRoutes.local(registration, 'create-link')!.prepare({ action: 'create-link', providerId: 'openai' }, scope), code('UNSUPPORTED_CAPABILITY'));
  const noCards = harness({ ownerLinks: undefined });
  await assert.rejects(noCards.local(registration, 'create-link')!.prepare({ action: 'create-link', providerId: 'openai' }, scope), code('PRECONDITION_FAILED'));
  const late = harness();
  const prepared = await late.local(registration, 'create-link')!.prepare({ action: 'create-link', providerId: 'openai' }, scope);
  late.state.active = true;
  assert.ok('commit' in prepared);
  await assert.rejects(prepared.commit(() => undefined), code('DEVICE_LINK_NOT_CONNECTED'));
  for (const run of [notReady, noRoutes, noCards, late]) assert.deepEqual(run.calls, []);
  const lockedWhileListing = harness({ link: {
    remoteControlEnabled: () => true, remoteInvocationAllowed: () => true, pluginEngineOffered: () => false, pluginEngineView: () => undefined,
    deviceId: () => 'device-1', linkFor: invitation => invitation,
    listProviders: async () => { lockedWhileListing.state.legacy = false; return [provider]; },
  } });
  await assert.rejects(commit(lockedWhileListing.local, { action: 'create-link', providerId: 'openai' }), code('UNSUPPORTED_CAPABILITY'));
  assert.equal(lockedWhileListing.calls.some(call => call.startsWith('api:') || call.startsWith('card:')), false);
});

test('a v2 route signs with the device identity card, and a stale scope after the card stops before the server creates a link', async () => {
  const signed = harness();
  signed.state.selected = { v: 2, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  await commit(signed.local, { action: 'create-link', providerId: 'openai' });
  assert.deepEqual(signed.calls.slice(0, 3), [`card:share-link:${sha('device-1:openai').slice(0, 8)}`, 'service:v2', 'route:create:v2:OpenAI:card-legacy']);
  const { local, calls, state } = harness();
  state.selected = { v: 2, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  let live = true;
  const prepared = await local(registration, 'create-link')!.prepare({ action: 'create-link', providerId: 'openai' }, scope);
  assert.ok('commit' in prepared);
  const pending = prepared.commit(() => { if (!live) throw Object.assign(Error('stale'), { code: 'PRECONDITION_FAILED' }); });
  live = false;
  await assert.rejects(pending);
  assert.equal(calls.some(call => call.startsWith('route:create') || call.startsWith('service:')), false);
});

test('a stopped share host refuses server writes after admission', async () => {
  const { local, calls } = harness({}, { running: () => false });
  await assert.rejects(commit(local, { action: 'revoke-link', linkId }), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(calls, []);
});

test('a share runtime swapped during the server write is not updated locally', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const slow = harness({ api: {
    revokeLink: async () => ({}), approve: async () => ({}), reject: async () => ({}),
    setMember: async () => { await gate; return { status: 'paused' }; },
  } });
  const ready = await slow.local(registration, 'set-member')!.prepare({ action: 'set-member', memberId: 'm1', status: 'pause' }, scope);
  assert.ok('commit' in ready);
  const pending = ready.commit(() => undefined);
  await new Promise(resolve => setImmediate(resolve));
  slow.state.owner = { ...slow.owner };
  release();
  await assert.rejects(pending, code('PRECONDITION_FAILED'));
  assert.equal(slow.calls.some(call => call.startsWith('apply-member')), false);
});

test('member notes are written only while the captured member is still current', async () => {
  const { local, calls } = harness();
  assert.deepEqual(await commit(local, { action: 'set-member-note', memberId: 'm1', note: ' hello ' }), { ok: true });
  assert.deepEqual(calls, ['owner', 'refresh:management', 'capture:m1', 'member-check:m1', 'note:m1:hello']);
  const stale = harness({}, { captureMemberWrite: () => () => { throw Object.assign(Error('gone'), { code: 'PRECONDITION_FAILED' }); } });
  await assert.rejects(commit(stale.local, { action: 'set-member-note', memberId: 'm1', note: 'x' }), code('PRECONDITION_FAILED'));
  assert.equal(stale.calls.some(call => call.startsWith('note:')), false);
});

test('custody-forced V1 create-link bypasses selected Agent-Net routes, formats a V1 link, and fails closed when legacy is disabled or discovery fails', async () => {
  const forced = harness({
    forceV1ForProvider: async (providerId, check) => {
      check();
      return providerId === 'openai';
    },
    forceLegacyProvider: providerId => providerId === 'openai',
  });
  forced.state.selected = { v: 3, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  const created = await commit(forced.local, { action: 'create-link', providerId: 'openai' });
  assert.deepEqual(created, {
    link: 'https://share.example/inv',
    expiresAt: '2026-12-22T00:00:00.000Z',
    linkId: 'l1',
  });
  assert.ok(forced.calls.some(call => call.startsWith('api:create:OpenAI:card-legacy')), forced.calls.join());
  assert.equal(forced.calls.some(call => call.startsWith('route:create') || call.startsWith('service:') || call.startsWith('aliases:')), false);

  const legacyDisabled = harness({
    forceV1ForProvider: async () => true,
  });
  legacyDisabled.state.selected = { v: 3, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  legacyDisabled.state.legacy = false;
  await assert.rejects(
    commit(legacyDisabled.local, { action: 'create-link', providerId: 'openai' }),
    code('REMOTE_AGENT_SHARE_LEGACY_DISABLED'),
  );
  assert.equal(legacyDisabled.calls.some(call => call.startsWith('route:create') || call.startsWith('api:create')), false);

  const failedDiscovery = harness({
    forceV1ForProvider: async () => {
      throw Object.assign(new Error('CUSTODY_UNAVAILABLE'), { code: 'SHARE_READ_FAILED' });
    },
  });
  failedDiscovery.state.selected = { v: 3, kind: 'provider-share', resourceId: '', server: 'https://relay.example' };
  await assert.rejects(
    commit(failedDiscovery.local, { action: 'create-link', providerId: 'openai' }),
    code('SHARE_READ_FAILED'),
  );
  assert.equal(failedDiscovery.calls.some(call => call.startsWith('route:create') || call.startsWith('api:create')), false);

  const pendingAgentNet = harness({
    forceV1ForProvider: async () => true,
    forceLegacyProvider: providerId => providerId === 'openai',
  });
  pendingAgentNet.state.active = true;
  pendingAgentNet.state.selected = null;
  pendingAgentNet.state.legacy = true;
  const legacyWhileConnecting = await commit(pendingAgentNet.local, { action: 'create-link', providerId: 'openai' });
  assert.equal((legacyWhileConnecting as { link: string }).link, 'https://share.example/inv');
});
