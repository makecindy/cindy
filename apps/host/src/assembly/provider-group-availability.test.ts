import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

let counter = 0;

function setup(t: TestContext, shares: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-availability-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'group-availability-owner-' + ++counter, true);
  const file = ownerScopedUserDataPath('provider-share-availability.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ shares }));
  const events: string[] = [];
  const failing = new Set<string>();
  const held: Array<() => void> = [];
  const firstHeld = Promise.withResolvers<void>();
  let hold = false;
  const policy = createAvailabilityPolicy(async shareId => {
    events.push('disable ' + shareId);
    if (hold) await new Promise<void>(resolve => { held.push(resolve); firstHeld.resolve(); });
    if (failing.has(shareId)) throw new Error('remote disable failed');
  });
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const registry = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { shares: Record<string, string> }).shares;
  return {
    policy, events, failing, registry, root,
    holdDisables(value: boolean) { hold = value; },
    release() { for (const resolve of held.splice(0)) resolve(); },
    firstHeld: firstHeld.promise,
  };
}

test('a group policy change disables the shared standby on the server first, then deletes the local registration, then runs the change', async t => {
  const f = setup(t, { s1: 'anthropic', s2: 'openai' });
  await f.policy.withAvailabilityPolicyMutation('anthropic', async () => {
    f.events.push('change: registry ' + JSON.stringify(f.registry()));
  });
  assert.deepEqual(f.events, ['disable s1', 'change: registry {"s2":"openai"}']);
  assert.deepEqual(f.registry(), { s2: 'openai' }, 'only the provider being changed is revoked');
});

test('when the server disable fails, the local registration stays and the change does not run', async t => {
  const f = setup(t, { s1: 'anthropic' });
  f.failing.add('s1');
  await assert.rejects(f.policy.withAvailabilityPolicyMutation('anthropic', async () => { f.events.push('change'); }), /remote disable failed/);
  assert.deepEqual(f.events, ['disable s1']);
  assert.deepEqual(f.registry(), { s1: 'anthropic' }, 'the registration is kept so the revoke can be retried');
  f.failing.clear();
  await f.policy.withAvailabilityPolicyMutation('anthropic', async () => { f.events.push('change'); });
  assert.deepEqual(f.events, ['disable s1', 'disable s1', 'change']);
  assert.deepEqual(f.registry(), {});
});

test('two policy changes run one after the other: the second waits for the first revoke and change to finish', async t => {
  const f = setup(t, { s1: 'anthropic', s2: 'anthropic', s3: 'openai' });
  f.holdDisables(true);
  const first = f.policy.withAvailabilityPolicyMutation('anthropic', async () => { f.events.push('change anthropic'); });
  const second = f.policy.withAvailabilityPolicyMutation(undefined, async () => { f.events.push('change all'); });
  await f.firstHeld;
  assert.deepEqual(f.events, ['disable s1'], 'the second change has not started while the first is revoking');
  f.holdDisables(false);
  f.release();
  await Promise.all([first, second]);
  assert.deepEqual(f.events, ['disable s1', 'disable s2', 'change anthropic', 'disable s3', 'change all']);
  assert.deepEqual(f.registry(), {});
});

test('the revoke chain publishes nothing: with no registration it runs the change without a single server call', async t => {
  const f = setup(t, {});
  const before = fs.readdirSync(f.root, { recursive: true }).map(String).sort();
  let ran = false;
  await f.policy.withAvailabilityPolicyMutation('anthropic', async () => { ran = true; });
  assert.equal(ran, true);
  assert.deepEqual(f.events, []);
  const after = fs.readdirSync(f.root, { recursive: true }).map(String).sort();
  assert.deepEqual(after.filter(name => !before.includes(name) && !name.endsWith('.lock')), [], 'nothing new besides the mutation lock');
});
