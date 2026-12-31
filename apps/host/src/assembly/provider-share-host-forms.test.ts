import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  PROVIDER_SHARE_HOST_COMMAND as COMMAND, PROVIDER_SHARE_HOST_EXPORT_ROSTER as ROSTER, PROVIDER_SHARE_IPC,
} from '@cindy/maker-shared/provider-share-host-contract';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { shareActivationFixture, type ShareActivationFixture } from '../test-support/provider-share-activation-fixture.ts';
import { openShareDesktop, type ShareDesktopWindow } from '../test-support/provider-share-desktop.ts';
import { until } from '../test-support/provider-share-relay.ts';
import { latch, PROVIDER, SAMPLE, type ShareHostForm } from '../test-support/provider-share-world.ts';

const FORMS: readonly ShareHostForm[] = ['unattended', 'standalone', 'desktop-attached'];
const WRITES = ['set-model-access', 'set-fast-policy', 'set-visibility', 'set-run-limits', 'approve', 'create-link'];
const SAVED_BY_THE_DESKTOP_APP = {
  'provider-fast-policy.json': { providers: { [PROVIDER]: false } },
  'provider-share-visibility.json': { providers: { [PROVIDER]: { usage: true, revision: 4 } } },
  'remote-agent-limits.json': { total: 21, perDevice: 5 },
};

async function open(t: TestContext, form: ShareHostForm) {
  const f = await shareActivationFixture(t, { form });
  const { shares } = await f.start();
  const desktop = await openShareDesktop(t, f.openWindow, { entries: [...HOST_IPC_ENTRIES, ...PROVIDER_SHARE_IPC] });
  const run = (win: ShareDesktopWindow, action: string, change: Record<string, unknown> = {}) =>
    desktop.invoke(win, COMMAND, { action, ...SAMPLE[action], ...change });
  return { f, shares, desktop, run };
}
const footprint = (f: ShareActivationFixture) => [[...f.seen.posts], f.files()];

for (const form of FORMS) {
  test(`${form} Host: a window without a signature changes and exports nothing, while the main and secondary windows work`, async t => {
    const { f, desktop, run } = await open(t, form);
    const unsigned = await f.openWindow({ unproven: true });
    const before = footprint(f);
    for (const action of WRITES) {
      const reply = await unsigned.send(COMMAND, [{ action, ...SAMPLE[action] }]);
      assert.deepEqual([reply.ok, reply.code], [false, 'PERMISSION_DENIED'], action);
    }
    assert.equal((await unsigned.send(ROSTER, [PROVIDER, getActiveDataOwnerPushStamp()])).code, 'PERMISSION_DENIED');
    assert.deepEqual(footprint(f), before);
    assert.deepEqual(await run(desktop.main, 'set-visibility'), { quota: false, usage: false, revision: 1 });
    assert.deepEqual(await run(desktop.secondary, 'set-visibility', { visibility: { usage: true } }), { quota: false, usage: true, revision: 2 });
    assert.notDeepEqual(f.files(), before[1]);
  });

  test(`${form} Host: the four sharing settings continue from the files the desktop app wrote, and save to the same files`, async t => {
    const { f, desktop, run } = await open(t, form);
    await run(desktop.main, 'set-model-access');
    const root = ownerScopedUserDataPath();
    const names = () => Object.keys(f.files()).map(file => path.basename(file)).sort();
    const modelFiles = names();
    assert.equal(modelFiles.length, 1);
    for (const [name, value] of Object.entries(SAVED_BY_THE_DESKTOP_APP)) fs.writeFileSync(path.join(root, name), JSON.stringify(value));
    const limits = async () => {
      const { total, perDevice } = (await run(desktop.secondary, 'get-run-limits') as { value: { total: number; perDevice: number } }).value;
      return [total, perDevice];
    };
    const models = async () => (await run(desktop.secondary, 'get-model-access') as { models: string[] | null }).models;
    assert.deepEqual([await run(desktop.secondary, 'get-visibility'), await limits(), await models()], [{ quota: false, usage: true, revision: 4 }, [21, 5], ['opus']]);
    assert.equal((await run(desktop.secondary, 'get-fast-policy') as { allowFast: boolean }).allowFast, false);

    await run(desktop.main, 'set-visibility', { visibility: { quota: true } });
    await run(desktop.main, 'set-run-limits');
    await run(desktop.main, 'set-fast-policy', { allowFast: true });
    await run(desktop.main, 'set-model-access', { models: null });
    assert.deepEqual([await run(desktop.secondary, 'get-visibility'), await limits(), await models()], [{ quota: true, usage: true, revision: 5 }, [32, 8], null]);
    assert.equal((await run(desktop.secondary, 'get-fast-policy') as { allowFast: boolean }).allowFast, true);
    assert.deepEqual(names().filter(name => !(name in SAVED_BY_THE_DESKTOP_APP) && !modelFiles.includes(name)), []);
  });
}

for (const form of ['standalone', 'unattended'] as const) {
  test(`${form} Host: a change allowed before writing was paused is refused when it arrives after writing resumes`, async t => {
    const { f, shares, desktop, run } = await open(t, form);
    const gate = latch();
    f.state.beforePost = gate.pass;
    const waiting = run(desktop.main, 'approve').then(() => 'saved', () => 'refused');
    await gate.reached;
    const queued = WRITES.slice(0, 4).map(action => run(desktop.secondary, action).then(() => 'saved', () => 'refused'));
    f.state.beforePost = async () => {};
    await until(() => WRITES.slice(0, 4).every(action => f.arrived.includes(action)), 'the changes to arrive');
    const before = f.files();
    f.hold();
    f.release();
    gate.release();
    assert.deepEqual(await Promise.all([waiting, ...queued]), Array(5).fill('refused'));
    assert.deepEqual(f.files(), before);
    await until(() => shares.current()?.reconciled() === true, 'sharing to resume');
    for (const action of WRITES.slice(0, 4)) assert.ok(await run(desktop.main, action), action);
  });
}
