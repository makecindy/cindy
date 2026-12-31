import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { createHostProviderPartyUsage } from './provider-party-usage.js';

const PROVIDER = 'provider-a';
const usageFile = () => ownerScopedUserDataPath('provider-usage-by-party.json');
const sample = (inputTokens: number) => ({
  model: 'model-a', turns: 1, inputTokens, outputTokens: 0, cacheReadTokens: 900, cacheCreateTokens: 900, sdkCostUsd: 0,
});
const usageOf = (tokens: number, providerId: string | null = PROVIDER) => ({
  kind: 'claude-code' as const, providerId, memberKey: 'local', samples: [sample(tokens)],
});

function setup(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-party-usage-')));
  configureUserDataDir(root);
  const signIn = (owner: string) => commitVolatileAppSession('cloud', owner, true);
  signIn('account-a');
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const hold = { active: false, generation: 0 };
  let onHoldCheck = () => {};
  const open = () => createHostProviderPartyUsage({
    isProfileHeld: () => { onHoldCheck(); return hold.active; }, holdGeneration: () => hold.generation, selfDeviceId: () => 'this-computer', bindingOf: () => null,
  });
  return {
    signIn, open,
    hold() { hold.active = true; hold.generation += 1; },
    release() { hold.active = false; },
    onHoldCheck(step: () => void) { onHoldCheck = step; },
  };
}

type Usage = ReturnType<typeof createHostProviderPartyUsage>;
const counted = (usage: Usage, provider = PROVIDER) =>
  usage.tokenSnapshot(provider).models.reduce((sum, row) => sum + row.tokens, 0);
const saved = (file = usageFile()) => {
  const { local, devices } = createProviderPartyUsageStore(file).query(PROVIDER, 'all');
  const tokens = (party: typeof local) => party?.models.reduce((sum, model) => sum + model.inputTokens, 0) ?? 0;
  return { local: tokens(local), devices: devices.map(party => [party.deviceId, tokens(party)]) };
};
const task = (id: string) => {
  setSessionProvider(id, PROVIDER);
  return { id, agentKind: 'pi', model: 'model-a', remoteHostId: null, agentDeviceId: null } as unknown as Session;
};
const finished = (inputTokens: number) => ({ type: 'done', source: 'pi', data: { usage: { inputTokens, outputTokens: 0 } } }) as unknown as AgentEvent;

test('counts what other computers and this computer used, once each, and the desktop reads the same totals', async t => {
  const usage = setup(t).open();
  usage.recordDevice('laptop', usageOf(30));
  usage.recordDevice('laptop', usageOf(5));
  usage.recordDevice('mini', usageOf(7));
  usage.recordDevice('mini', usageOf(1_000, null));
  usage.recordSession(task('own-task'), finished(11));
  assert.equal(counted(usage), 53);
  await usage.flush();
  assert.equal(counted(usage), 53);
  assert.deepEqual(saved().local, 11);
  assert.deepEqual(saved().devices.sort(), [['laptop', 35], ['mini', 7]]);
  assert.equal(counted(usage, 'provider-b'), 0);
});

test('keeps counting from the saved total after a restart', async t => {
  const f = setup(t);
  const before = f.open();
  before.recordDevice('laptop', usageOf(30));
  await before.flush();
  const after = f.open();
  assert.equal(counted(after), 30);
  after.recordDevice('laptop', usageOf(4));
  await after.flush();
  assert.deepEqual(saved().devices, [['laptop', 34]]);
});

test('never counts a sample twice while it is being saved', async t => {
  const usage = setup(t).open();
  usage.recordDevice('laptop', usageOf(30));
  const seen = new Set<number>();
  let saving = true;
  const done = usage.flush().then(() => { saving = false; });
  while (saving) {
    seen.add(counted(usage));
    await new Promise(resolve => setImmediate(resolve));
  }
  await done;
  seen.add(counted(usage));
  assert.deepEqual([...seen], [30]);
  assert.deepEqual(saved().devices, [['laptop', 30]]);
});

test('while the desktop holds the profile nothing is written, and both sides\' usage is kept afterwards', async t => {
  const f = setup(t);
  const usage = f.open();
  usage.recordDevice('laptop', usageOf(30));
  await usage.flush();
  f.hold();
  usage.recordDevice('laptop', usageOf(4));
  await usage.flush();
  assert.deepEqual(saved().devices, [['laptop', 30]]);

  const desktop = createProviderPartyUsageStore(usageFile());
  desktop.record({ kind: 'local' }, { kind: 'pi', providerId: PROVIDER, memberKey: 'local', samples: [sample(100)] });
  await desktop.flush();
  assert.equal(counted(usage), 134);
  desktop.record({ kind: 'local' }, { kind: 'pi', providerId: PROVIDER, memberKey: 'local', samples: [sample(1)] });
  await desktop.flush();
  assert.equal(counted(usage), 135);

  f.release();
  await usage.flush();
  assert.deepEqual(saved(), { local: 101, devices: [['laptop', 34]] });
  assert.equal(counted(usage), 135);
});

test('a hold that starts at any moment of a save leaves the desktop\'s file alone and loses nothing', async t => {
  const f = setup(t);
  let heldBeforeSaved = 0;
  let checks = 0;
  for (let holdAt = 1; holdAt <= checks + 1; holdAt++) {
    const usage = f.open();
    usage.recordDevice('laptop', usageOf(30));
    let savedAtHold: boolean | null = null;
    checks = 0;
    f.onHoldCheck(() => {
      if (++checks !== holdAt) return;
      savedAtHold = fs.existsSync(usageFile());
      f.hold();
    });
    await usage.flush();
    f.onHoldCheck(() => {});
    assert.equal(fs.existsSync(usageFile()), savedAtHold ?? true, `hold at check ${holdAt}`);
    if (savedAtHold === false) heldBeforeSaved += 1;
    f.release();
    await usage.flush();
    assert.deepEqual(saved().devices, [['laptop', 30]]);
    fs.rmSync(usageFile());
  }
  assert.ok(heldBeforeSaved >= 3, `${heldBeforeSaved}`);
});

test('usage the desktop added while it held the profile counts as soon as it gives the profile back', async t => {
  const f = setup(t);
  const usage = f.open();
  usage.recordDevice('laptop', usageOf(30));
  await usage.flush();
  assert.equal(counted(usage), 30);
  f.hold();
  const desktop = createProviderPartyUsageStore(usageFile());
  desktop.record({ kind: 'local' }, { kind: 'pi', providerId: PROVIDER, memberKey: 'local', samples: [sample(100)] });
  await desktop.flush();
  f.release();
  assert.equal(counted(usage), 130);
  usage.recordDevice('laptop', usageOf(4));
  await usage.flush();
  assert.deepEqual(saved(), { local: 100, devices: [['laptop', 34]] });
});

test('usage left over from one account is never saved to or counted for the next', async t => {
  const f = setup(t);
  const usage = f.open();
  const fileOfA = usageFile();
  usage.recordDevice('laptop', usageOf(30));
  f.signIn('account-b');
  await usage.flush();
  assert.equal(counted(usage), 0);
  assert.deepEqual([fs.existsSync(fileOfA), fs.existsSync(usageFile())], [false, false]);
  usage.recordDevice('laptop', usageOf(2));
  await usage.flush();
  assert.deepEqual(saved().devices, [['laptop', 2]]);
  f.signIn('account-a');
  assert.equal(counted(usage), 30);
  await usage.flush();
  assert.deepEqual(saved(fileOfA).devices, [['laptop', 30]]);
});

test('a file that cannot be read is refused and left as it is, and new usage is saved once it can be read again', async t => {
  const f = setup(t);
  const usage = f.open();
  fs.mkdirSync(usageFile(), { recursive: true });
  assert.throws(() => counted(usage), { code: 'EISDIR' });
  usage.recordDevice('laptop', usageOf(30));
  await usage.flush();
  assert.throws(() => counted(usage), { code: 'EISDIR' });
  assert.deepEqual(fs.readdirSync(usageFile()), []);
  fs.rmdirSync(usageFile());
  assert.equal(counted(usage), 30);
  await usage.flush();
  assert.deepEqual(saved().devices, [['laptop', 30]]);
});
