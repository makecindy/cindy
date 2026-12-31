import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import path from 'node:path';
import { after, test } from 'node:test';
import type { DelegationScope } from '../agent/wave4/providerShareDelegationCore.js';
import type { DirectAllocationPorts } from '../agent/wave4/providerShareDirectAllocationCore.js';
import type { ShareDirectJournalScope } from '../agent/wave4/providerShareDirectJournalCore.js';
import { createHostShareDelegation } from './provider-share-delegation.js';

const input = { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-1', executorDeviceId: 'worker-1' };
const target = { ...input, ownerScope: 'login', ownerDeviceId: 'host-1' };
const route = { server: 'https://relay.example', networkId: 'account:1', rootPublicKey: 'root', hostDeviceId: 'host-1' };
const generation = '12345678-1234-1234-1234-123456789abc';
const other = generation.replace('a', 'f');
const linked = { linkedShareAgentNet: true };
type Binding = Parameters<DelegationScope['writer']>[0];
type Saved = Parameters<DelegationScope['cleanup']>[0];

// real-wait: 共用请求队列的调度器使用 unref，保活至本文件完成并清除
const timer = setTimeout(() => {}, 60_000);
after(() => clearTimeout(timer));

function fixture(executor = false) {
  const lease = { generation, expiresAt: Date.now() + 60_000 };
  const active = { ...lease, active: true as const, ownerDeviceId: target.ownerDeviceId, proofId: 'proof' };
  const proof = { ...active, delegation: { id: active.proofId } };
  const trace: string[] = [];
  const cleaned: Saved[] = [];
  const controller = new AbortController();
  const state = { valid: true, held: false, legacy: true, connected: true,
    private: true, linked: true, sends: 0, writable: true, enabled: true };
  const guard = {
    signal: controller.signal,
    current() { if (!state.enabled) throw Error('member'); },
    check() { if (!state.writable) throw Error('policy'); },
  };
  function grant(binding: Binding, kind: 'private' | 'linked') {
    trace.push(kind);
    if (!state[kind]) return null;
    const token = binding.reserve({ route, input, ...lease });
    binding.admit();
    state.sends++;
    token.settle('delivered');
    return lease;
  }
  const scope = {
    owner: target.ownerScope, revision: 1, device: executor ? input.executorDeviceId : target.ownerDeviceId,
    allowLegacy: () => state.legacy,
    legacyEndpoint: () => 'service-1',
    origin: () => route,
    capture: () => ({
      current: () => state.valid,
      admit() { if (state.held) throw Error('hold'); },
    }),
    writer: (binding: Binding): ReturnType<DelegationScope['writer']> => ({
      private: {
        grant: async () => grant(binding, 'private'),
        async revoke(row) { binding.admit(); trace.push('private:' + row.generation); return state.private; },
      },
      linked: {
        grant: async () => grant(binding, 'linked'),
        async revoke(row) { binding.admit(); trace.push('linked:' + row.generation); return state.linked; },
      },
    }),
    legacy: {
      async grant(row, gate) {
        assert.deepEqual(row, input);
        gate.beforeSend();
        trace.push('legacy');
        return lease;
      },
      async revoke(row, gate) {
        assert.deepEqual(row, { ...input, generation });
        gate.beforeSend();
        trace.push('legacy:' + row.generation);
      },
      async check(row, gate) {
        gate.beforeSend();
        assert.deepEqual(row, input);
        trace.push('legacy');
        return active;
      },
    } as DelegationScope['legacy'],
    private: {
      proof: () => null,
      async wait() { trace.push('wait'); return null; },
    } as DelegationScope['private'],
    linked: {
      connected: () => state.connected,
      proof: () => null,
      async wait() { trace.push('linked'); return active; },
    } as DelegationScope['linked'],
    routes: {
      proof: () => null,
      async check() { trace.push('check'); return state.private ? active : null; },
    } as DelegationScope['routes'],
    async cleanup(task: Saved, beforeSend: () => void) {
      beforeSend();
      cleaned.push(task);
    },
  };
  const context: { live: DelegationScope | null } = { live: scope };
  const api = createHostShareDelegation(() => context.live);
  const direct: Pick<DirectAllocationPorts, 'authorize'> & Pick<ShareDirectJournalScope['transport'], 'revoke'> = api;
  return { api, direct, context, scope, state, lease, active, proof, guard, controller, trace, cleaned };
}

test('dispatch is loaded only by the shared execution, without a writer registration of its own', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-delegation|providerShareDelegationCore|createShareDelegationCore|createHostShareDelegation/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareDelegationCore.ts', 'agent/wave4/providerShareDirectSourcesCore.ts',
    'agent/wave4/providerShareExecutorSourcesCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-delegation.ts',
    'assembly/provider-share-executor-guest.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|registerHost|hostIpcEntries|hostIpcDomains/);
  assert.doesNotThrow(() => createHostShareDelegation(() => { throw Error('eager'); }));
});

for (const [hasPrivate, allowLinked, hasLinked, order] of [
  [true, true, true, ['private']],
  [false, true, true, ['private', 'linked']],
  [false, false, true, ['private', 'legacy']],
  [false, true, false, ['private', 'linked', 'legacy']],
] as const) {
  test('dispatch order ' + order.join('/') + ' stops at the first grant', async () => {
    const { api, guard, state, lease, trace, cleaned } = fixture();
    state.private = hasPrivate;
    state.linked = hasLinked;
    const receipt = await api.authorize(target, allowLinked, guard);
    const { delegationSource, settleRegistration, ...grant } = receipt;
    settleRegistration(true);
    assert.equal(delegationSource.split(':')[0], order.at(-1));
    assert.deepEqual(grant, order.at(-1) === 'linked' ? { ...lease, ...linked } : lease);
    assert.deepEqual(trace, order);
    await api.retry();
    assert.deepEqual(cleaned, []);
  });
}

for (const key of ['private', 'linked'] as const) {
  test(key + ' grant failure never falls through', async () => {
    const { api, state, scope, trace, guard } = fixture();
    state.private = key === 'private';
    const writer = scope.writer;
    scope.writer = binding => {
      const result = writer(binding);
      result[key].grant = async () => { throw Error('unavailable'); };
      return result;
    };
    await assert.rejects(api.authorize(target, true, guard), /unavailable/);
    assert.ok(!trace.includes('legacy'));
  });

  test(key + ' revoke respects original path and generation', async () => {
    const { api, trace, guard, state } = fixture();
    state.private = key === 'private';
    const grant = await api.authorize(target, true, guard);
    trace.length = 0;
    await api.revoke({ ...target, ...grant }, guard);
    assert.deepEqual(trace, [key + ':' + generation]);
  });
}

test('missing linked revoke cannot use private or legacy', async () => {
  const { api, state, guard, trace } = fixture();
  state.private = false;
  const grant = await api.authorize(target, true, guard);
  trace.length = 0;
  state.linked = false;
  await assert.rejects(api.revoke({ ...target, ...grant }, guard));
  assert.deepEqual(trace, ['linked:' + generation]);
});

test('legacy revoke strips routing and task fields', async () => {
  const { api, state, guard, trace, scope: fixtureForRevoke } = fixture();
  state.private = false;
  const grant = await api.authorize(target, false, guard);
  trace.length = 0;
  await createHostShareDelegation(() => fixtureForRevoke).revoke({ ...target, ...grant }, guard);
  assert.deepEqual(trace, ['legacy:' + generation]);
});

test('empty generation never revokes', async () => {
  const { api, guard, trace } = fixture();
  const grant = await api.authorize(target, false, guard);
  trace.length = 0;
  await assert.rejects(api.revoke({ ...target, ...grant, generation: '' }, guard));
  assert.deepEqual(trace, []);
});

for (const action of ['grant', 'revoke', 'check'] as const) {
  test('disabled legacy blocks ' + action, async () => {
    const { api, state, guard, trace } = fixture(action === 'check');
    state.private = false;
    const grant = action === 'revoke' ? await api.authorize(target, false, guard) : undefined;
    trace.length = 0;
    state.legacy = false;
    await assert.rejects(action === 'grant' ? api.authorize(target, false, guard) :
      grant ? api.revoke({ ...target, ...grant }, guard) : api.check(input));
    assert.equal(trace.some(item => item.startsWith('legacy')), false);
  });
}

for (const field of ['ownerDeviceId', 'ownerScope', 'executorDeviceId', 'guestDeviceId'] as const) {
  test('wrong target ' + field + ' cannot send', async () => {
    const { api, guard, trace } = fixture();
    const value = { ...target, [field]: field.startsWith('owner') ? 'other' : target.ownerDeviceId };
    await assert.rejects(api.authorize(value, true, guard));
    assert.deepEqual(trace, []);
  });
}

test('guest cannot execute its own request', async () => {
  const { api, guard, trace } = fixture();
  await assert.rejects(api.authorize({ ...target, executorDeviceId: input.guestDeviceId }, true, guard));
  assert.deepEqual(trace, []);
});

for (const reason of ['login', 'owner', 'device', 'revision', 'policy', 'membership', 'abort', 'legacy'] as const) {
  test('lost grant after ' + reason + ' keeps exact cleanup', async () => {
    const { api, guard, context, scope, state, controller, cleaned, lease } = fixture();
    const pending = api.authorize(target, false, guard);
    if (reason === 'login') context.live = { ...scope };
    if (reason === 'owner') scope.owner = 'other';
    if (reason === 'device') scope.device = 'other';
    if (reason === 'revision') scope.revision++;
    if (reason === 'policy') state.valid = false;
    if (reason === 'membership') state.enabled = false;
    if (reason === 'abort') controller.abort();
    if (reason === 'legacy') state.legacy = false;
    await assert.rejects(pending);
    scope.owner = target.ownerScope;
    scope.device = target.ownerDeviceId;
    context.live = scope;
    state.valid = true;
    await api.retry();
    await api.retry();
    assert.deepEqual(cleaned, [{ ...lease, kind: 'private', route, input }]);
  });
}

test('hold after send does not drop a committed receipt', async () => {
  const { api, guard, state, lease } = fixture();
  const pending = api.authorize(target, false, guard);
  state.held = true;
  const { delegationSource, settleRegistration, ...result } = await pending;
  settleRegistration(true);
  assert.ok(delegationSource);
  assert.deepEqual(result, lease);
});

test('write policy changes before linked dispatch block admission', async () => {
  const { api, guard, state, trace } = fixture();
  state.private = false;
  const pending = api.authorize(target, true, guard);
  state.writable = false;
  await assert.rejects(pending);
  assert.deepEqual(trace, ['private']);
});

test('legacy transport rechecks hold before retrying', async () => {
  const { api, guard, state, scope } = fixture();
  state.private = false;
  scope.legacy.grant = async (_, gate) => {
    state.held = true;
    gate.beforeSend();
    return fixture().lease;
  };
  await assert.rejects(api.authorize(target, false, guard), /hold/);
});

test('legacy abort after commit preserves returned generation', async () => {
  const { api, guard, scope, state, controller, lease, cleaned } = fixture();
  state.private = false;
  scope.legacy.grant = async () => { controller.abort(); return lease; };
  await assert.rejects(api.authorize(target, false, guard));
  await api.retry();
  assert.deepEqual(cleaned, [{ input, ...lease, kind: 'legacy', endpoint: 'service-1' }]);
});

function intercept(change: (binding: Binding, lease: ReturnType<typeof fixture>['lease']) => void) {
  const f = fixture();
  const writer = f.scope.writer;
  f.scope.writer = binding => {
    const client = writer(binding);
    client.private.grant = async () => { change(binding, f.lease); return f.lease; };
    return client;
  };
  return f;
}

for (const reason of ['issuer', 'tuple', 'expiry', 'duplicate', 'hold'] as const) {
  test('reservation rejects ' + reason, async () => {
    const f = intercept((binding, lease) => {
      if (reason === 'hold') f.state.held = true;
      const task = { ...lease, route, input };
      if (reason === 'issuer') task.route = { ...route, hostDeviceId: 'wrong' };
      if (reason === 'tuple') task.input = { ...input, memberId: 'wrong' };
      if (reason === 'expiry') task.expiresAt = 0;
      binding.reserve(task);
      if (reason === 'duplicate') binding.reserve(task);
      throw Error('sent');
    });
    await assert.rejects(f.api.authorize(target, false, f.guard), reason === 'hold' ? /hold/ : /changed/);
  });
}

test('only latest reserved generation survives a conflict and a lost reply', async () => {
  const f = intercept((binding, lease) => {
    binding.reserve({ ...lease, route, input }).settle('superseded');
    const token = binding.reserve({ ...lease, route, input, generation: other });
    token.settle('cleanup');
    token.settle('superseded');
    throw Error('lost');
  });
  await assert.rejects(f.api.authorize(target, false, f.guard), /lost/);
  await f.api.retry();
  assert.deepEqual(f.cleaned, [{ ...f.lease, generation: other, kind: 'private', route, input }]);
});

for (const reason of ['unreserved', 'missing delivery', 'wrong generation', 'wrong expiry'] as const) {
  test('grant receipt rejects ' + reason, async () => {
    const f = intercept((binding, lease) => {
      if (reason === 'unreserved') return;
      const token = binding.reserve({ ...lease, route, input,
        generation: reason === 'wrong generation' ? other : generation,
        expiresAt: reason === 'wrong expiry' ? lease.expiresAt + 1 : lease.expiresAt });
      if (reason !== 'missing delivery') token.settle('delivered');
    });
    await assert.rejects(f.api.authorize(target, false, f.guard));
  });
}

async function lost() {
  const f = intercept((binding, lease) => {
    binding.reserve({ ...lease, route, input }).settle('cleanup');
    throw Error('lost');
  });
  await assert.rejects(f.api.authorize(target, false, f.guard), /lost/);
  return f;
}

test('cleanup belongs to original account and device only', async () => {
  const f = await lost();
  f.scope.owner = 'other';
  await f.api.retry();
  f.scope.owner = target.ownerScope;
  f.scope.device = 'other';
  await f.api.retry();
  assert.equal(f.cleaned.length, 0);
});

test('cleanup failure remains retryable without concurrent duplication', async () => {
  const f = await lost();
  f.state.held = true;
  await assert.rejects(f.api.retry());
  f.state.held = false;
  await Promise.all([f.api.retry(), f.api.retry()]);
  assert.equal(f.cleaned.length, 1);
});

test('unresolved grant is not cleaned early', async () => {
  const f = fixture();
  const pending = f.api.authorize(target, false, f.guard);
  await f.api.retry();
  await pending;
  assert.deepEqual(f.cleaned, []);
});

test('executor cannot prove another device', async () => {
  const { api, scope, proof } = fixture();
  scope.private.proof = () => proof;
  await assert.rejects(api.check(input));
});

for (const kind of ['private', 'linked', 'routes'] as const) {
  test(kind + ' immediate proof needs no queue', async () => {
    const f = fixture(true);
    if (kind === 'routes') f.scope.routes.proof = () => f.active;
    else f.scope[kind].proof = () => f.proof;
    assert.deepEqual(await f.api.check(input, generation, kind === 'linked' ? linked : {}), f.active);
    assert.equal(f.api.proof(input, other, kind === 'linked'), null);
    assert.deepEqual(f.trace, []);
  });
}

test('linked offline is distinct from revoked', async () => {
  const f = fixture(true);
  f.state.connected = false;
  await assert.rejects(f.api.check(input, generation, linked), /OFFLINE/);
  assert.deepEqual(f.trace, []);
});

test('linked background miss never falls through', async () => {
  const f = fixture(true);
  assert.deepEqual(await f.api.check(input, generation, { ...linked, background: true }), { active: false });
  assert.deepEqual(f.trace, []);
});

test('linked wait rejects disconnect at receipt', async () => {
  const f = fixture(true);
  const pending = f.api.check(input, generation, linked);
  f.state.connected = false;
  await assert.rejects(pending);
});

test('linked wait checks the requested generation', async () => {
  const f = fixture(true);
  assert.deepEqual(await f.api.check(input, other, linked), { active: false });
  assert.deepEqual(f.trace, ['linked']);
});

test('private foreground waits for local proof', async () => {
  const f = fixture(true);
  f.scope.private.wait = async () => f.proof;
  assert.deepEqual(await f.api.check(input, generation), f.active);
  assert.deepEqual(f.trace, []);
});

test('background checks use latest generation without waiting', async () => {
  const f = fixture(true);
  f.scope.routes.check = async (_, signal, expected) => {
    assert.equal(expected, undefined);
    signal?.throwIfAborted();
    return f.active;
  };
  assert.deepEqual(await f.api.check(input, other, { background: true }), f.active);
  assert.deepEqual(f.trace, []);
});

test('same generation joins one request and cancelling one waiter does not cancel the other', async () => {
  const f = fixture(true);
  const pending = f.api.check(input, generation, { signal: f.controller.signal });
  const joined = f.api.check(input, generation);
  f.controller.abort();
  await assert.rejects(pending);
  assert.deepEqual(await joined, f.active);
  assert.deepEqual(f.trace, ['wait', 'check']);
});

test('private inactive never downgrades', async () => {
  const f = fixture(true);
  f.scope.routes.check = async () => ({ active: false });
  assert.deepEqual(await f.api.check(input), { active: false });
  assert.deepEqual(f.trace, ['wait']);
});

test('signed replies without proof identity are rejected', async () => {
  const f = fixture(true);
  f.active.proofId = '';
  assert.deepEqual(await f.api.check(input, generation), { active: false });
});

test('confirmed legacy strips untrusted proof identity', async () => {
  const f = fixture(true);
  f.state.private = false;
  assert.deepEqual(await f.api.check(input, generation), { ...f.lease, active: true, ownerDeviceId: target.ownerDeviceId });
  assert.deepEqual(f.trace, ['wait', 'check', 'legacy']);
});

for (const [key, bad] of Object.entries({ active: 1, generation: 'bad', expiresAt: 0, ownerDeviceId: '' })) {
  test('invalid legacy field ' + key, async () => {
    const f = fixture(true);
    f.state.private = false;
    f.scope.legacy.check = async () => ({ ...f.active, [key]: bad });
    assert.deepEqual(await f.api.check(input), { active: false });
  });
}

test('legacy request may not use another login', async () => {
  const f = fixture(true);
  f.state.private = false;
  f.scope.legacy.check = async (_, gate) => {
    f.context.live = { ...f.scope };
    gate.beforeSend();
    assert.fail('sent');
  };
  await assert.rejects(f.api.check(input), /changed/);
});

test('queue rejects an outdated revision before a request starts', async () => {
  const f = fixture(true);
  const pending = f.api.check(input);
  f.scope.revision++;
  await assert.rejects(pending);
  assert.deepEqual(f.trace, []);
});

test('revocation during private wait prevents a new request', async () => {
  const f = fixture(true);
  f.scope.private.wait = async () => { f.state.valid = false; return null; };
  await assert.rejects(f.api.check(input));
  assert.deepEqual(f.trace, []);
});

for (const status of [403, 503]) {
  test('late proof after ' + status, async () => {
    const f = fixture(true);
    f.scope.routes.check = async () => {
      f.scope.private.proof = () => f.proof;
      throw Object.assign(Error('unavailable'), { status });
    };
    const pending = f.api.check(input, generation);
    if (status === 503) assert.deepEqual(await pending, f.active);
    else await assert.rejects(pending, /unavailable/);
  });
}

test('server throttle defers a different peer on the same owner', async () => {
  const f = fixture(true);
  const retryAt = Date.now() + 120_000;
  f.scope.routes.check = async () => { throw Object.assign(Error('busy'), { status: 429, retryAt }); };
  await assert.rejects(f.api.check(input), /busy/);
  assert.equal(f.api.retryAt(), retryAt);
  await assert.rejects(f.api.check({ ...input, memberId: 'other' }), /deferred/);
});

test('clearing queued work cancels before transport', async () => {
  const f = fixture(true);
  const pending = f.api.check(input);
  f.api.clear();
  await assert.rejects(pending);
  assert.deepEqual(f.trace, []);
});

test('legacy grant after private binding still revokes the original legacy generation on restart', async t => {
  const f = fixture();
  f.state.private = false;
  const receipt = await f.api.authorize(target, false, f.guard);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => createProviderShareUsageStore(path.join(dir, 'usage.json'));
  const { shareId, memberId, ownerScope, ownerDeviceId } = target;
  const store = open();
  await store.reconcileMemberGenerations(ownerScope, ownerDeviceId, [{ shareId, members: [{ memberId, joinedAt: 'first' }] }]);
  const row = { ...target, ...receipt, sessionId: 'task-1', executorProviderId: 'local-openai', agentKind: 'codex',
    providerId: 'openai', memberKey: 'device:member-1', model: 'gpt', memberJoinedAt: 'first' };
  await store.registerDirectReceiptRoute(row);
  await store.commitDirectReceiptRoute(row);
  const [saved] = open().listActiveDirectReceiptRoutes(ownerScope);
  f.state.private = true;
  const restored = createHostShareDelegation(() => f.scope);
  await restored.revoke(saved, f.guard);
  assert.deepEqual(f.trace, ['private', 'legacy', 'legacy:' + generation]);
});

test('private revoke cannot report success after rebinding to another network', async () => {
  const f = fixture();
  const receipt = await f.api.authorize(target, false, f.guard);
  f.scope.origin = () => ({ ...route, networkId: 'new' });
  await assert.rejects(f.api.revoke({ ...target, ...receipt }, f.guard));
  assert.deepEqual(f.trace, ['private']);
});

test('private revoke cannot fall through on missing binding', async () => {
  const f = fixture();
  const receipt = await f.api.authorize(target, false, f.guard);
  f.state.private = false;
  await assert.rejects(f.api.revoke({ ...target, ...receipt }, f.guard));
  assert.equal(f.trace.includes('legacy:' + generation), false);
});

test('unknown grant origin cannot acknowledge a live revoke', async () => {
  const f = fixture();
  await assert.rejects(f.api.revoke({ ...target, ...f.lease }, f.guard));
  assert.deepEqual(f.trace, []);
});

test('linked flag mismatch refuses private revoke', async () => {
  const f = fixture();
  const grant = await f.api.authorize(target, false, f.guard);
  await assert.rejects(f.api.revoke({ ...target, ...grant, ...linked }, f.guard));
  assert.deepEqual(f.trace, ['private']);
});

test('endpoint change during legacy send retry rejects', async () => {
  const f = fixture();
  f.state.private = false;
  f.scope.legacy.grant = async (_, gate) => {
    f.scope.legacyEndpoint = () => 'service-2';
    gate.beforeSend();
    return f.lease;
  };
  await assert.rejects(f.api.authorize(target, false, f.guard));
});

test('legacy revoke refuses a different endpoint', async () => {
  const f = fixture();
  f.state.private = false;
  const grant = await f.api.authorize(target, false, f.guard);
  f.scope.legacyEndpoint = () => 'service-2';
  await assert.rejects(f.api.revoke({ ...target, ...grant }, f.guard));
});

test('revoke checks exact member and generation fingerprint before each send', async () => {
  const f = fixture();
  const grant = await f.api.authorize(target, false, f.guard);
  await assert.rejects(f.api.revoke({ ...target, ...grant, memberId: 'other' }, f.guard));
  await assert.rejects(f.api.revoke({ ...target, ...grant, generation: other }, f.guard));
  const writer = f.scope.writer;
  f.scope.writer = binding => {
    f.scope.origin = () => ({ ...route, rootPublicKey: 'replacement' });
    return writer(binding);
  };
  await assert.rejects(f.api.revoke({ ...target, ...grant }, f.guard));
  assert.deepEqual(f.trace, ['private']);
});

test('hold between delivery and journal admission retains the exact generation', async () => {
  const f = fixture();
  const grant = await f.api.authorize(target, false, f.guard);
  f.state.held = true;
  grant.settleRegistration(false);
  grant.settleRegistration(true);
  await assert.rejects(f.api.retry());
  f.state.held = false;
  await f.api.retry();
  assert.deepEqual(f.cleaned, [{ kind: 'private', ...f.lease, input, route }]);
});

test('registered receipts cannot be abandoned late', async () => {
  const f = fixture();
  const grant = await f.api.authorize(target, false, f.guard);
  grant.settleRegistration(true);
  grant.settleRegistration(false);
  await f.api.retry();
  assert.deepEqual(f.cleaned, []);
});
