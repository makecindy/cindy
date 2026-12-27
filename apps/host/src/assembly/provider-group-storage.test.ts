import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { withDesktopSubscriptionWriter } from '../../../desktop/src/main/subscription-accounts/quotaWriterCore.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { createHostGroupStorage, type HostGroupWriterPolicy } from './provider-group-storage.js';

const profile = mkdtempSync(path.join(os.tmpdir(), 'host-group-writer-'));
const ownerId = 'group-writer-owner';
configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
test.after(() => rmSync(profile, { recursive: true, force: true }));

const local = { members: [{ kind: 'local' }] } as unknown as ProviderGroupConfig;
const lock = () => ownerScopedUserDataPath('subscription-dispatch.lock');

function policy(events: string[] = []) {
  let valid = true;
  const value: HostGroupWriterPolicy & { revoke(): void } = {
    check() { if (!valid) throw new Error('[PRECONDITION_FAILED] Host writer revoked'); },
    async withAvailabilityPolicyMutation(providerId, task) {
      events.push('policy ' + providerId);
      assert.equal(existsSync(lock()), true);
      return task();
    },
    revoke() { valid = false; },
  };
  return value;
}

test('Host refuses provider group writes exactly as before while no writer policy is installed', async () => {
  const { groups, bindings } = createHostGroupStorage(() => null);
  await assert.rejects(groups.writeProviderGroup('openai', local), /\[UNSUPPORTED_CAPABILITY\] Host cannot change provider groups/);
  await assert.rejects(groups.updateProviderGroup('openai', () => null), /Host cannot change provider groups/);
  assert.equal(groups.readProviderGroup('openai'), null);
  assert.equal(bindings.readProviderGroupBinding('session'), null);
  assert.equal(existsSync(lock()), false);
});

test('Host writes go through the installed policy under the exclusive subscription writer', async () => {
  const events: string[] = [];
  const active = policy(events);
  const { groups } = createHostGroupStorage(() => active);
  const written = await groups.writeProviderGroup('openai', local);
  assert.deepEqual(written?.members.map(member => member.kind), ['local']);
  assert.equal(existsSync(lock()), false);
  const [first, second] = await Promise.all([
    groups.updateProviderGroup('openai', current => current && { ...current, autoSwitch: false }),
    groups.updateProviderGroup('openai', current => current && { ...current, autoSwitch: true }),
  ]);
  assert.equal(first?.autoSwitch, false);
  assert.equal(second?.autoSwitch, true);
  assert.deepEqual(events, ['policy openai', 'policy openai', 'policy openai']);
  await groups.writeProviderGroup('openai', null);
});

test('Host reports a write whose policy was replaced or revoked mid-flight and releases the writer', async () => {
  let current: ReturnType<typeof policy> | null = policy();
  const { groups } = createHostGroupStorage(() => current);
  const held = current!;
  await assert.rejects(groups.updateProviderGroup('openai', value => {
    held.revoke();
    return value ?? local;
  }), /Host writer revoked/);
  current = policy();
  const swapped = current;
  await assert.rejects(groups.updateProviderGroup('openai', value => {
    current = null;
    return value ?? local;
  }), /Host cannot change provider groups/);
  current = swapped;
  assert.equal(existsSync(lock()), false);
  await groups.writeProviderGroup('openai', null);
  assert.equal(groups.readProviderGroup('openai'), null);
});

test('without a writer policy Host keeps writing bindings and cleanups as before, without the writer lock', async () => {
  const { groups, bindings } = createHostGroupStorage(() => null);
  await bindings.writeProviderGroupBinding('plain-session', { providerId: 'openai', memberKey: 'local' });
  assert.equal(bindings.readProviderGroupBinding('plain-session')?.memberKey, 'local');
  await bindings.markProviderGroupReleased('plain-released', { providerId: 'openai' });
  await bindings.pruneProviderGroupBindings('openai', null);
  await groups.completeProviderGroupBindingCleanup('openai', 'no-such-token');
  assert.equal(existsSync(lock()), false);
});

test('with a writer policy Host binding writes and the cleanups they finish run inside one exclusive writer', async () => {
  const events: string[] = [];
  const active = policy(events);
  const { groups, bindings } = createHostGroupStorage(() => active);
  await groups.writeProviderGroup('openai', local);
  await groups.writeProviderGroup('openai', null);
  assert.equal(Object.keys(groups.listProviderGroupBindingCleanups()).length, 1);
  await bindings.writeProviderGroupBinding('locked-session', { providerId: 'openai', memberKey: 'local' });
  assert.deepEqual(groups.listProviderGroupBindingCleanups(), {});
  assert.equal(bindings.readProviderGroupBinding('locked-session')?.memberKey, 'local');
  await bindings.pruneProviderGroupBindings('openai', null);
  assert.equal(bindings.readProviderGroupBinding('locked-session'), null);
  assert.equal(existsSync(lock()), false);
  active.revoke();
  await assert.rejects(bindings.writeProviderGroupBinding('revoked-session', { providerId: 'openai', memberKey: 'local' }), /Host writer revoked/);
  await assert.rejects(groups.completeProviderGroupBindingCleanup('openai', 'token'), /Host writer revoked/);
  assert.equal(bindings.readProviderGroupBinding('revoked-session'), null);
});

test('a Desktop process holding the writer keeps Host out until it releases', { timeout: 60000 }, async t => {
  const child = fork(fileURLToPath(new URL('../test-support/subscription-writer-holder.ts', import.meta.url)), [profile, ownerId], {
    execArgv: ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit'); child.kill(); await stopped;
    }
  });
  assert.equal((await once(child, 'message'))[0], 'held');
  const events: string[] = [];
  const active = policy(events);
  const { groups, bindings } = createHostGroupStorage(() => active);
  await assert.rejects(groups.writeProviderGroup('openai', local), /Subscription writer unavailable/);
  await assert.rejects(bindings.writeProviderGroupBinding('held-session', { providerId: 'openai', memberKey: 'local' }), /Subscription writer unavailable/);
  await assert.rejects(groups.completeProviderGroupReshareCleanup('device-a', 'token'), /Subscription writer unavailable/);
  assert.equal(bindings.readProviderGroupBinding('held-session'), null);
  assert.deepEqual(events, []);
  const released = once(child, 'message');
  child.send('release');
  assert.equal((await released)[0], 'released');
  const written = await groups.writeProviderGroup('openai', local);
  assert.deepEqual(written?.members.map(member => member.kind), ['local']);
  assert.deepEqual(events, ['policy openai']);
});

test('the Host writer handle stays the same for one policy and refuses once that policy is replaced or revoked', () => {
  const first = policy();
  let active: HostGroupWriterPolicy | null = first;
  const { writer } = createHostGroupStorage(() => active);
  const handle = writer();
  assert.ok(handle);
  assert.equal(writer(), handle);
  handle.assertCurrent();
  handle.assertDeliveryCurrent();
  first.revoke();
  assert.throws(() => handle.assertCurrent(), /Host writer revoked/);
  active = policy();
  assert.notEqual(writer(), handle);
  assert.throws(() => handle.assertDeliveryCurrent(), /UNSUPPORTED_CAPABILITY/);
  active = null;
  assert.equal(writer(), null);
});

test('subscription writes inside the Host writer reuse it and the next one is refused once it is revoked', async () => {
  const none = createHostGroupStorage(() => null);
  await assert.rejects(none.withWriter(async () => 'no'), /UNSUPPORTED_CAPABILITY/);
  const active = policy();
  const { withWriter } = createHostGroupStorage(() => active);
  assert.equal(await withWriter(() => withDesktopSubscriptionWriter(async () => {
    assert.equal(existsSync(lock()), true);
    return 'reused';
  })), 'reused');
  let late = false;
  await assert.rejects(withWriter(async () => {
    await withDesktopSubscriptionWriter(async () => { active.revoke(); });
    return withDesktopSubscriptionWriter(async () => { late = true; });
  }), /Host writer revoked/);
  assert.equal(late, false);
  assert.equal(existsSync(lock()), false);
});

test('work started inside a finished Host writer section takes the writer again instead of nesting into the released one', async () => {
  const events: string[] = [];
  const active = policy(events);
  const { groups, withWriter } = createHostGroupStorage(() => active);
  let later!: Promise<unknown>;
  await withWriter(async () => {
    later = new Promise(resolve => setTimeout(resolve, 0)).then(async () => {
      const saved = await groups.writeProviderGroup('openai', local);
      const again = await withWriter(async () => { assert.equal(existsSync(lock()), true); return 'again'; });
      return [saved?.members.length, again];
    });
  });
  assert.equal(existsSync(lock()), false);
  assert.deepEqual(await later, [1, 'again']);
  assert.equal(existsSync(lock()), false);
  assert.deepEqual(events, ['policy openai']);
  await groups.writeProviderGroup('openai', null);
});

test('only the Host group storage may enter the Host subscription writer scope', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const users = ['host/src', 'desktop/src'].flatMap(dir => readdirSync(path.join(root, dir), { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]sx?)$/.test(file) && !/\.test\./.test(file) && !file.includes('__tests__'))
    .filter(file => readFileSync(path.join(root, dir, file), 'utf8').includes('runInHostSubscriptionWriter'))
    .map(file => path.join(dir, file)));
  assert.deepEqual(users.sort(), [path.join('desktop/src', 'main/subscription-accounts/quotaWriterCore.ts'), path.join('host/src', 'assembly/provider-group-storage.ts')].sort());
});
