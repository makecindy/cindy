import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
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
    ...runtime,
  };
  const state = { owner: owner as ProviderShareOwnerWriteRuntime | null, active: false, legacy: true, selected: null as unknown, aliases: new Set<string>() };
  const sources: ProviderShareOwnerWriteLocalSources = {
    owner: () => state.owner,
    api: {
      createLink: async input => { calls.push(`api:create:${input.providerLabel}`); return { invitation: 'inv', expiresAt: '2026-12-22T00:00:00.000Z', linkId: 'l1' }; },
      revokeLink: async id => { calls.push(`api:revoke:${id.slice(0, 4)}`); return {}; },
      approve: async id => { calls.push(`api:approve:${id}`); return {}; },
      reject: async id => { calls.push(`api:reject:${id}`); return {}; },
      setMember: async (id, status) => { calls.push(`api:member:${id}:${status}`); return { status: status === 'remove' ? 'removed' : status === 'pause' ? 'paused' : 'active', authorityCommit: { member: undefined, isCurrent: () => true, allowsResume: () => true } }; },
    },
    agentNet: {
      active: () => state.active,
      allowsLegacy: () => state.legacy,
      selectedRoute: () => state.selected,
      alias: (category, id) => state.aliases.has(`${category}:${id}`) ? { category } : null,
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
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)
        && fs.readFileSync(file, 'utf8').includes('providerShareOwnerWriteLocalCore')) importers.push(path.relative(src, file));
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
    [state => { state.active = true; }, { action: 'create-link', providerId: 'openai' }],
    [state => { state.selected = { v: 3 }; }, { action: 'create-link', providerId: 'openai' }],
    [state => { state.legacy = false; }, { action: 'create-link', providerId: 'openai' }],
    [state => { state.aliases.add(`invitations:${linkId}`); }, { action: 'revoke-link', linkId }],
    [state => { state.aliases.add('requests:r1'); }, { action: 'approve', requestId: 'r1' }],
    [state => { state.aliases.add('requests:r1'); }, { action: 'reject', requestId: 'r1' }],
    [state => { state.aliases.add('members:m1'); }, { action: 'set-member', memberId: 'm1', status: 'remove' }],
    [state => { state.legacy = false; }, { action: 'approve', requestId: 'r1' }],
  ];
  for (const [setup, raw] of setups) {
    const { local, state, calls } = harness();
    setup(state);
    await assert.rejects(local(registration, String(raw.action))!.prepare(raw, scope), code('UNSUPPORTED_CAPABILITY'), JSON.stringify(raw));
    assert.deepEqual(calls, []);
  }
  const { local, state, calls } = harness();
  state.aliases.add('requests:r9');
  await commit(local, { action: 'approve', requestId: 'r1' });
  assert.ok(calls.includes('api:approve:r1'));
  const late = harness();
  const prepared = await late.local(registration, 'approve')!.prepare({ action: 'approve', requestId: 'r1' }, scope);
  late.state.active = false;
  late.state.aliases.add('requests:r1');
  assert.ok('commit' in prepared);
  await assert.rejects(prepared.commit(() => undefined), code('UNSUPPORTED_CAPABILITY'));
  assert.deepEqual(late.calls, []);
});

test('an Agent-Net route that appears during the admission refresh, provider listing or identity-card fetch still keeps the write off the legacy server', async () => {
  const routes: Array<[Record<string, unknown>, (state: ReturnType<typeof harness>['state']) => void]> = [
    [{ action: 'approve', requestId: 'r1' }, state => { state.aliases.add('requests:r1'); }],
    [{ action: 'reject', requestId: 'r1' }, state => { state.aliases.add('requests:r1'); }],
    [{ action: 'set-member', memberId: 'm1', status: 'pause' }, state => { state.aliases.add('members:m1'); }],
    [{ action: 'approve', requestId: 'r1' }, state => { state.legacy = false; }],
  ];
  for (const [raw, appear] of routes) {
    const f = harness({}, { refresh: async reason => { f.calls.push(`refresh:${reason}`); appear(f.state); } });
    await assert.rejects(commit(f.local, raw), code('UNSUPPORTED_CAPABILITY'), JSON.stringify(raw));
    assert.ok(!f.calls.some(call => call.startsWith('api:')), JSON.stringify(raw));
  }
  for (const appear of [(state: ReturnType<typeof harness>['state']) => { state.active = true; }, (state: ReturnType<typeof harness>['state']) => { state.selected = { v: 3 }; }]) {
    let state: ReturnType<typeof harness>['state'] | undefined;
    const f = harness({ link: {
      remoteControlEnabled: () => true, remoteInvocationAllowed: () => true, pluginEngineOffered: () => false, pluginEngineView: () => undefined,
      listProviders: async () => { appear(state!); return [provider]; }, deviceId: () => 'device-1', linkFor: invitation => invitation,
    } });
    state = f.state;
    await assert.rejects(commit(f.local, { action: 'create-link', providerId: 'openai' }), code('UNSUPPORTED_CAPABILITY'));
    assert.ok(!f.calls.some(call => call.startsWith('api:')));
    let cardState: ReturnType<typeof harness>['state'] | undefined;
    const card = harness();
    cardState = card.state;
    const posted: string[] = [];
    const api = { ...card.sources.api!, createLink: async (input: { providerLabel: string }, check?: () => void) => {
      await Promise.resolve();
      appear(cardState!);
      check?.();
      posted.push(input.providerLabel);
      return { invitation: 'inv', expiresAt: '2026-12-22T00:00:00.000Z', linkId: 'l1' };
    } };
    const late = harness({ api: api as typeof card.sources.api });
    cardState = late.state;
    await assert.rejects(commit(late.local, { action: 'create-link', providerId: 'openai' }), code('UNSUPPORTED_CAPABILITY'));
    assert.deepEqual(posted, []);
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
    const f = harness({ api: {
      createLink: async (_input, check) => { throw new Error(dispatch('create-link sent', check)); },
      revokeLink: async (_id, check) => { throw new Error(dispatch('revoke sent', check)); },
      approve: async (_id, check) => { throw new Error(dispatch('approve sent', check)); },
      reject: async (_id, check) => { throw new Error(dispatch('reject sent', check)); },
      setMember: async (_id, _status, check) => { throw new Error(dispatch('member sent', check)); },
    } });
    await assert.rejects(commit(f.local, raw, () => { if (gone) throwIpcErrorForTest('PRECONDITION_FAILED'); }),
      code('PRECONDITION_FAILED'), JSON.stringify(raw));
  }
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
  assert.deepEqual(calls, ['api:create:OpenAI', 'active', 'refresh:link', 'quiet:openai']);
  const off = harness({ link: {
    remoteControlEnabled: () => false, remoteInvocationAllowed: () => true, pluginEngineOffered: () => false, pluginEngineView: () => undefined,
    listProviders: async () => [provider], deviceId: () => 'device-1', linkFor: invitation => invitation,
  } });
  await assert.rejects(commit(off.local, { action: 'create-link', providerId: 'openai' }), code('PRECONDITION_FAILED'));
  assert.deepEqual(off.calls, []);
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
    createLink: async () => { throw Error('unused'); },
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
