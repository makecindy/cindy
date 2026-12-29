import assert from 'node:assert/strict';
import fs from 'node:fs';
import { claimProxiedChannels } from '../../../../../desktop/src/main/host-delegation.js';
import { attached, createHandoffHarness } from './contributionHandoff.fixture.js';

const PREPARE = 'plugin-contributions:prepare';
const SUBMIT = 'plugin-contributions:submit';
const DISCARD = 'plugin-contributions:discard';
const STATUS = 'plugin-contributions:status';

type Harness = Awaited<ReturnType<typeof createHandoffHarness>>;
type Window = Awaited<ReturnType<Harness['desktop']>>;

const outcome = (work: Promise<unknown>) => work.then(
  value => ({ ok: true as const, value: value as Record<string, any> }),
  (error: { code?: string }) => ({ ok: false as const, code: error?.code }),
);
const prepare = (f: Harness, win: Window) => outcome(win.call(PREPARE, { instanceId: f.instanceId }));

async function settled(f: Harness) {
  const deadline = Date.now() + 15_000;
  const done = () => fs.readdirSync(f.tempDir).length === 0 && fs.existsSync(f.journal()) && fs.readFileSync(f.journal(), 'utf8') === '[]';
  while (!done() && Date.now() < deadline) await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(done(), 'Expected the accepted submission to finish without leftovers');
}

const commits = (f: Harness) => f.backend.hits.filter(hit => hit.path.endsWith('/commit')).length;

attached('the original window prepares, discards and submits once through the Desktop proxy, and Desktop never registers its own handler', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { publicExecution: true, windowAttach });
  const win = await f.desktop();
  for (const channel of [PREPARE, SUBMIT, DISCARD]) assert.ok(win.routed.includes(channel), channel);
  claimProxiedChannels(win.ipcMain, () => {}, win.routed);
  win.ipcMain.handle(PREPARE, async () => assert.fail('Desktop must keep the Host handler'));

  assert.deepEqual(await outcome(win.call(PREPARE, { instanceId: '' })), { ok: false, code: 'INVALID_PARAMS' });
  assert.deepEqual(await outcome(win.call(PREPARE, { instanceId: f.instanceId, extra: true })), { ok: false, code: 'INVALID_PARAMS' });
  assert.deepEqual(await outcome(win.call(PREPARE, { instanceId: 'missing' })), { ok: false, code: 'NOT_FOUND' });
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.deepEqual(f.backend.hits, []);
  f.state.afterFetch = async route => { if (route.endsWith('/preflight')) throw new Error('socket hang up at /private/profile'); };
  await assert.rejects(win.call(PREPARE, { instanceId: f.instanceId }),
    (error: Error & { code?: string }) => error.code === 'INTERNAL' && error.message === '[INTERNAL] Community contribution request failed');
  f.state.afterFetch = async () => {};
  await f.waitTempEmpty();

  const first = await prepare(f, win);
  assert.ok(first.ok);
  f.sealed();
  assert.equal(fs.readdirSync(f.tempDir).length, 1);
  assert.equal(await win.call(DISCARD, first.value.preparedId), undefined);
  await f.waitTempEmpty();
  assert.equal((await outcome(win.call(SUBMIT, first.value.preparedId))).ok, false, 'a discarded draft cannot be submitted');

  const second = await prepare(f, win);
  assert.ok(second.ok);
  const submitted = await win.call(SUBMIT, second.value.preparedId) as { localId: string };
  assert.equal(submitted.localId, second.value.preparedId);
  await settled(f);
  const replay = await outcome(win.call(SUBMIT, second.value.preparedId));
  assert.equal(replay.ok && replay.value.localId, second.value.preparedId, 'a replayed submit answers with the same transfer');
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(commits(f), 1);
});

attached('AI tasks and phones cannot write before the original window hands over, and use the same executor afterwards', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { publicExecution: true, windowAttach });
  const refusedTask = await f.ai({ action: 'prepare', ghostId: 'sample', namespace: 'local' });
  assert.deepEqual([refusedTask.ok, refusedTask.errorCode], [false, 'PRECONDITION_FAILED']);
  await assert.rejects(f.phonePrepare(), /Update Cindy on the target computer/);
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.deepEqual(f.backend.hits, []);
  f.open();

  const win = await f.desktop();
  const fromWindow = await prepare(f, win);
  assert.ok(fromWindow.ok);
  f.sealed();
  const fromTask = await f.ai({ action: 'prepare', ghostId: 'sample', namespace: 'local' });
  assert.equal(fromTask.ok, true, JSON.stringify(fromTask));
  const fromPhone = (await f.phonePrepare()).preview;
  assert.ok(fromPhone.preparedId, JSON.stringify(fromPhone));
  assert.equal(fs.readdirSync(f.tempDir).length, 3);
  assert.equal((await outcome(win.call(DISCARD, fromTask.result.preparedId))).ok, false, 'the window cannot discard a task draft');

  await win.call(DISCARD, fromWindow.value.preparedId);
  assert.deepEqual(await f.phone('management:publish-discard', { preparedId: fromPhone.preparedId }), { discarded: true });
  assert.equal(fs.readdirSync(f.tempDir).length, 1, 'only the task draft is left');
  await f.boot.owners.retire();
  await f.waitTempEmpty();
  assert.equal(f.backend.uploads.length, 0);
});

attached('closing the window before the Host answers cancels the upload, the reply stays unknown and a successor window takes over', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { publicExecution: true, windowAttach });
  const a = await f.desktop();
  const prepared = await prepare(f, a);
  assert.ok(prepared.ok);
  const original = f.writers.current().receipt?.handoffId;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.state.beforeReply = async () => { reached.resolve(); await release.promise; };
  const late = outcome(a.call(SUBMIT, prepared.value.preparedId));
  await reached.promise;
  a.close();
  release.resolve();
  assert.deepEqual(await late, { ok: false, code: 'RESULT_UNKNOWN' });
  f.state.beforeReply = async () => {};
  await f.waitTempEmpty();
  f.sealed();
  assert.equal(f.backend.uploads.length, 0, 'the closed window cancelled the submission before any upload');

  const b = await f.desktop();
  assert.equal((await outcome(b.call(SUBMIT, prepared.value.preparedId))).ok, false, 'a retry from the next window is refused');
  const next = await prepare(f, b);
  assert.ok(next.ok, JSON.stringify(next));
  assert.notEqual(f.writers.current().receipt?.handoffId, original, 'the successor window holds a new handoff');
  await b.call(DISCARD, next.value.preparedId);
  await f.waitTempEmpty();
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(commits(f), 0);
});

attached('a hold, a moved hold generation, a lost connection or an exited Host stop public writes without reopening Desktop', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { publicExecution: true, windowAttach });
  const a = await f.desktop();
  const prepared = await prepare(f, a);
  assert.ok(prepared.ok);

  f.state.held = true;
  f.state.generation++;
  assert.deepEqual(await outcome(a.call(SUBMIT, prepared.value.preparedId)), { ok: false, code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await prepare(f, a), { ok: false, code: 'PRECONDITION_FAILED' });
  f.state.held = false;
  assert.deepEqual(await prepare(f, a), { ok: false, code: 'PRECONDITION_FAILED' }, 'the receipt of the previous hold generation is refused');
  assert.equal(f.writers.current().state, 'open', 'the refusal hands the writers back to Desktop');
  const recovered = await prepare(f, a);
  assert.ok(recovered.ok, 'the retry hands the writers over again');
  f.sealed();
  assert.equal(f.backend.hits.filter(hit => hit.path.endsWith('/preflight')).length, 2);

  a.disconnect();
  assert.deepEqual(await outcome(a.call(DISCARD, recovered.value.preparedId)), { ok: false, code: 'CONNECTION_CANCELLED' });
  const b = await f.desktop();
  assert.equal((await outcome(b.call(SUBMIT, recovered.value.preparedId))).ok, false, 'a draft stays with the window that made it');
  assert.ok((await prepare(f, b)).ok);

  await f.boot.owners.retire();
  assert.deepEqual(await prepare(f, b), { ok: false, code: 'PRECONDITION_FAILED' });
  f.sealed();
  assert.equal(f.writers.hostExited(), false, 'a Host whose process is still alive cannot reopen Desktop writes');
  assert.deepEqual(fs.readdirSync(f.tempDir), [], 'retiring the Host releases every unsubmitted draft');
  assert.equal(f.backend.uploads.length, 0);
});

attached('the original window polls its submission status through the Desktop proxy; other windows, reloads, holds and generation moves are refused', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { publicExecution: true, windowAttach });
  const poll = async (win: Window, id: string) => {
    const deadline = Date.now() + 15_000;
    let view = await outcome(win.call(STATUS, id));
    while (view.ok && view.value.stage !== 'complete' && Date.now() < deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
      view = await outcome(win.call(STATUS, id));
    }
    return view;
  };
  const a = await f.desktop();
  const first = await prepare(f, a);
  assert.ok(first.ok);
  assert.deepEqual(await outcome(a.call(STATUS, first.value.preparedId)), { ok: false, code: 'PRECONDITION_FAILED' }, 'a draft has no transfer yet');
  await a.call(SUBMIT, first.value.preparedId);
  const done = await poll(a, first.value.preparedId);
  assert.equal(done.ok && done.value.operation?.status, 'succeeded');

  const b = await f.desktop();
  assert.deepEqual(await outcome(b.call(STATUS, first.value.preparedId)), { ok: false, code: 'PRECONDITION_FAILED' });
  a.reload();
  assert.deepEqual(await outcome(a.call(STATUS, first.value.preparedId)), { ok: false, code: 'PRECONDITION_FAILED' },
    'a rebuilt document does not inherit the transfer');

  const second = await prepare(f, b);
  assert.ok(second.ok);
  await b.call(SUBMIT, second.value.preparedId);
  assert.equal((await poll(b, second.value.preparedId)).ok, true);
  f.state.held = true;
  assert.deepEqual(await outcome(b.call(STATUS, second.value.preparedId)), { ok: false, code: 'PRECONDITION_FAILED' });
  f.state.held = false;
  assert.equal((await outcome(b.call(STATUS, second.value.preparedId))).ok, true);
  f.state.generation++;
  assert.deepEqual(await outcome(b.call(STATUS, second.value.preparedId)), { ok: false, code: 'OWNER_CHANGED' });
  assert.equal(f.backend.uploads.length, 2);
  assert.equal(commits(f), 2);
});
