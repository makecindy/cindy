import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => logger }));

import type { ProviderShareActivity } from '../../device-link/providerShareActivityCore.js';
import type { SelfHostedRelayActivity } from '../../device-link/selfHostedRelayActivityCore.js';
import type { ProfileCheck } from '../../managedProfileCheckCore.js';
import { todoCheckRoutineId } from '../../bot-autonomy/todoCheckRoutine.js';
import {
  buddiesWithUnconvertedRoutines, createRoutineHandoverGate, mayHaveUnconvertedRoutines,
  type RoutineHandoverPostponeReason, v1RoutinesFile,
} from '../v1RoutineHandoverCore.js';

let root: string;
const ada = { id: 'ada', name: 'Ada' }, ben = { id: 'ben', name: 'Ben' };
beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-routine-handover-'));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function save(content: string | Array<Record<string, unknown>>) {
  await fs.mkdir(path.dirname(v1RoutinesFile(root)), { recursive: true });
  await fs.writeFile(v1RoutinesFile(root), typeof content === 'string' ? content : JSON.stringify({ routines: content, runs: [], next: {} }));
}
async function receipt(id: string) {
  await fs.mkdir(path.join(root, 'bots', id), { recursive: true });
  await fs.writeFile(path.join(root, 'bots', id, 'v2-migration.json'), '{}');
}
function gate(buddies = [ada, ben], handingOver = true) {
  const retire = vi.fn(() => true), tell = vi.fn(), notify = vi.fn(), postpone = vi.fn(), hinted = vi.fn();
  const check = vi.fn(async (): Promise<ProfileCheck | undefined> => undefined);
  const watchers = new Set<() => void>();
  const state = { root, busy: false, window: true, notifications: true, handingOver };
  const unsent = vi.fn(async (): Promise<readonly string[]> => []);
  const notInApplications = vi.fn(() => false);
  const sharing = vi.fn(async (): Promise<ProviderShareActivity> => 'none');
  const stayNow = vi.fn((): RoutineHandoverPostponeReason | null => null);
  const selfHostedRelay = vi.fn((): SelfHostedRelayActivity => 'none');
  const waiting = vi.fn(async () => buddiesWithUnconvertedRoutines(root, buddies));
  return { retire, tell, notify, watchers, state, waiting, check, unsent, notInApplications, sharing, selfHostedRelay, stayNow, postpone, hinted, ...createRoutineHandoverGate({
    unsent, notInApplications, sharing, selfHostedRelay, stayNow, handingOver: () => state.handingOver, working: async () => state.busy ? ['session-in-turn'] : [], ownerRoot: () => state.root, waiting, retire, check, postpone,
    hint(reason) { if (state.window) hinted(reason); return state.window; },
    show(names) { if (state.window) tell(names); return state.window; },
    notify(names) { if (state.notifications) notify(names); return state.notifications; },
    onShowable(watcher) { watchers.add(watcher); return () => { watchers.delete(watcher); }; } }) };
}

it('hands over at sign-in when only retired built-in routines remain', async () => {
  const empty = gate();
  await empty.signedIn();
  expect(empty.retire).toHaveBeenCalledOnce();
  await save([{ id: 'a', botId: 'ada', builtin: 'nightly-learning' }, { id: 'b', botId: 'ada', builtin: 'follow-up' },
    { id: todoCheckRoutineId('ada'), botId: 'ada' }]);
  expect(await mayHaveUnconvertedRoutines(root)).toBe(false);
  const retired = gate();
  await retired.signedIn();
  expect(retired.retire).toHaveBeenCalledOnce();
  expect(await retired.blocked()).toBe(false);
  expect(retired.waiting).not.toHaveBeenCalled();
});

it('waits for the upgrade, then hands over once every routine is converted', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const run = gate();
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(await run.blocked()).toBe(true);
  await save([]);
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.tell).not.toHaveBeenCalled();
  expect(await run.blocked()).toBe(false);
});

it('postpones with a busy reason when work is already running at upgraded', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const run = gate();
  await run.signedIn();
  await save([]);
  run.state.busy = true;
  await run.upgraded();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('busy');
  run.state.busy = false;
  await run.upgraded();
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledOnce();
  expect(run.hinted).toHaveBeenCalledOnce();

  const turnedOff = gate();
  turnedOff.state.handingOver = false;
  turnedOff.state.busy = true;
  await turnedOff.upgraded();
  expect(turnedOff.postpone).not.toHaveBeenCalled();
  expect(turnedOff.hinted).not.toHaveBeenCalled();
});

it('stays on Desktop and names the buddies whose routines could not be converted', async () => {
  await save([{ id: 'own', botId: 'ada' }, { id: 'orphan', botId: 'deleted' }]);
  const run = gate();
  await run.upgraded();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.tell).toHaveBeenCalledExactlyOnceWith(['Ada']);
  const ordinary = gate([ada], false);
  await ordinary.upgraded();
  expect(ordinary.retire).not.toHaveBeenCalled();
  expect(ordinary.tell).not.toHaveBeenCalled();
});

it('does not let routines of deleted buddies hold up the handover', async () => {
  await save([{ id: 'orphan', botId: 'deleted' }]);
  const run = gate();
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(await run.blocked()).toBe(false);
});

it('treats a damaged routines file as waiting only for buddies that were never upgraded', async () => {
  await save('{"routines": [');
  await receipt('ada');
  const run = gate();
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  await run.upgraded();
  expect(run.tell).toHaveBeenCalledExactlyOnceWith(['Ben']);
  await receipt('ben');
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
});

it('holds the handover when buddies cannot be read and ignores a changed account', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const failed = gate();
  failed.waiting.mockRejectedValue(new Error('database closed'));
  expect(await failed.blocked()).toBe(true);
  await failed.upgraded();
  expect(failed.retire).not.toHaveBeenCalled();
  expect(failed.tell).toHaveBeenCalledExactlyOnceWith([]);
  const changed = gate();
  changed.waiting.mockImplementation(async () => { changed.state.root = 'another-account'; return []; });
  await changed.upgraded();
  expect(changed.retire).not.toHaveBeenCalled();
  expect(changed.tell).not.toHaveBeenCalled();
});

it('tells the user once a window can show it when notifications are off, unless the account changed', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const run = gate();
  Object.assign(run.state, { window: false, notifications: false });
  await run.upgraded();
  for (const watcher of run.watchers) watcher();
  expect(run.tell).not.toHaveBeenCalled();
  run.state.window = true;
  for (const watcher of run.watchers) watcher();
  expect(run.tell).toHaveBeenCalledExactlyOnceWith(['Ada']);
  expect(run.watchers.size).toBe(0);
  const changed = gate();
  Object.assign(changed.state, { window: false, notifications: false });
  await changed.upgraded();
  Object.assign(changed.state, { root: 'another-account', window: true });
  for (const watcher of changed.watchers) watcher();
  expect(changed.tell).not.toHaveBeenCalled();
  expect(changed.watchers.size).toBe(0);
  const notified = gate();
  notified.state.window = false;
  await notified.upgraded();
  expect(notified.notify).toHaveBeenCalledExactlyOnceWith(['Ada']);
  expect(notified.watchers.size).toBe(0);
});

const refused: ProfileCheck = { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'socket', path: '/private/x' };

it('hands over only after the profile check passed', async () => {
  const run = gate();
  const checked = Promise.withResolvers<ProfileCheck>();
  run.check.mockReturnValue(checked.promise);
  const signedIn = run.signedIn();
  await vi.waitFor(() => expect(run.check).toHaveBeenCalledOnce());
  expect(run.retire).not.toHaveBeenCalled();
  checked.resolve({ ok: true });
  await signedIn;
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.hinted).not.toHaveBeenCalled();
});

it('stays on Desktop for the rest of this run when the check did not pass, and says so once', async () => {
  const run = gate();
  run.check.mockResolvedValue(refused);
  run.state.window = false;
  await Promise.all([run.signedIn(), run.upgraded()]);
  for (const watcher of run.watchers) watcher();
  expect(run.hinted).not.toHaveBeenCalled();
  run.state.window = true;
  for (const watcher of run.watchers) watcher();
  const checks = run.check.mock.calls.length;
  run.check.mockResolvedValue({ ok: true });
  await run.signedIn();
  await run.upgraded();
  expect(run.check).toHaveBeenCalledTimes(checks);
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('check');
  expect(run.watchers.size).toBe(0);
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('check');
  expect(run.retire).not.toHaveBeenCalled();
});

it.each([
  ['the switch was turned off', { handingOver: false }],
  ['another account signed in', { root: 'another-account' }],
])('does not hand over when %s during the check', async (_, change) => {
  const run = gate();
  run.check.mockImplementation(async () => { Object.assign(run.state, change); return { ok: true }; });
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();
});

it.each([
  ['was already running and still runs', true, true],
  ['was already running and ended during the check', true, false],
  ['started during the check', false, true],
])('does not close Desktop under a task that %s', async (_, before, after) => {
  const run = gate();
  run.state.busy = before;
  run.check.mockImplementation(async () => { run.state.busy = after; return { ok: true }; });
  await run.signedIn();
  run.state.busy = false;
  await run.signedIn();
  await run.upgraded();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('busy');
});

it('hands over as before at sign-in where nothing is checked', async () => {
  const run = gate();
  run.state.busy = true;
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.hinted).not.toHaveBeenCalled();
});

it.each([
  ['after the profile check', { ok: true } as ProfileCheck],
  ['where nothing is checked', undefined],
])('keeps Desktop open for unsent work %s, and does not ask again in this run', async (_, checked) => {
  const run = gate();
  run.check.mockResolvedValue(checked);
  run.unsent.mockResolvedValue(['draft']);
  await run.signedIn();
  expect(run.unsent).toHaveBeenCalledOnce();
  expect(run.check.mock.invocationCallOrder[0]).toBeLessThan(run.unsent.mock.invocationCallOrder[0]);
  run.unsent.mockResolvedValue([]);
  await run.signedIn();
  await run.upgraded();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('unsent');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('unsent');
});

it('postpones with check reason when a window does not respond', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.unsent.mockResolvedValue(['window-not-responding']);
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('check');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('check');
});

it('does not ask windows about unsent work once the check has already failed', async () => {
  const run = gate();
  run.check.mockResolvedValue(refused);
  await run.signedIn();
  expect(run.unsent).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('check');
});

it.each([
  ['a task started', { busy: true }, 1, 'busy'],
  ['the switch was turned off', { handingOver: false }, 0, undefined],
  ['another account signed in', { root: 'another-account' }, 0, undefined],
] as const)('does not hand over when %s while windows were answering', async (_, change, hints, reason) => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.unsent.mockImplementation(async () => { Object.assign(run.state, change); return []; });
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.hinted).toHaveBeenCalledTimes(hints);
  if (reason) {
    expect(run.postpone).toHaveBeenCalledExactlyOnceWith(reason);
    expect(run.hinted).toHaveBeenCalledExactlyOnceWith(reason);
  }
});

it('prefers busy over unsent when both a running task and unsent content are present', async () => {
  const before = gate();
  before.state.busy = true;
  before.check.mockResolvedValue({ ok: true });
  before.unsent.mockResolvedValue(['draft']);
  await before.signedIn();
  expect(before.retire).not.toHaveBeenCalled();
  expect(before.unsent).not.toHaveBeenCalled();
  expect(before.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(before.hinted).toHaveBeenCalledExactlyOnceWith('busy');

  const during = gate();
  during.check.mockResolvedValue({ ok: true });
  during.unsent.mockImplementation(async () => { during.state.busy = true; return ['draft']; });
  await during.signedIn();
  expect(during.retire).not.toHaveBeenCalled();
  expect(during.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(during.hinted).toHaveBeenCalledExactlyOnceWith('busy');
});

it.each([['sharing', 'sharing'], ['unknown', 'check']] as const)('stays on Desktop while sharing is %s, and switches at the next start once it ended', async (sharing, reason) => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.sharing.mockResolvedValue(sharing);
  await run.signedIn();
  await run.upgraded();
  expect(run.check).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith(reason);
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith(reason);
  const next = gate();
  next.check.mockResolvedValue({ ok: true });
  await next.signedIn();
  expect(next.retire).toHaveBeenCalledOnce();
});

it.each([['nothing else is going on', false], ['a task is running too', true]])('names sharing when it begins during the profile check and %s', async (_, busy) => {
  const run = gate();
  run.state.busy = busy;
  run.check.mockImplementation(async () => {
    run.sharing.mockResolvedValue('sharing');
    run.stayNow.mockReturnValue('sharing');
    return { ok: true };
  });
  await run.signedIn();
  expect(run.unsent).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('sharing');
});

it.each([['nothing else is going on', []], ['something is not sent', ['draft']]])('stays on Desktop when sharing begins while windows are answering and %s', async (_, unsent) => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.unsent.mockImplementation(async () => { run.stayNow.mockReturnValue('sharing'); return unsent; });
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('sharing');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('sharing');
});

it('after an upgrade, names sharing first when a task is running too', async () => {
  const run = gate();
  run.state.busy = true;
  run.sharing.mockResolvedValue('sharing');
  await run.upgraded();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('sharing');
});

it('says nothing about a running task when the switch is turned off while sharing is being looked up', async () => {
  const run = gate();
  run.state.busy = true;
  run.sharing.mockImplementation(async () => { run.state.handingOver = false; return 'none'; });
  await run.upgraded();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
});

it('checks once when signing in and the end of the upgrade ask at the same time', async () => {
  const run = gate();
  const checked = Promise.withResolvers<ProfileCheck>();
  run.check.mockReturnValue(checked.promise);
  const signedIn = run.signedIn();
  await vi.waitFor(() => expect(run.check).toHaveBeenCalledOnce());
  const upgraded = run.upgraded();
  await vi.waitFor(() => expect(run.waiting).toHaveBeenCalledOnce());
  await run.waiting.mock.results[0].value;
  await new Promise(resolve => setImmediate(resolve));
  checked.resolve({ ok: true });
  await Promise.all([signedIn, upgraded]);
  expect(run.check).toHaveBeenCalledOnce();
  expect(run.unsent).toHaveBeenCalledOnce();
  expect(run.retire).toHaveBeenCalledOnce();
});

it.each([['has just ended', false], ['is still running', true]])('counts a link made while windows are answering when the upgrade ends meanwhile and a task %s', async (_, stillRunning) => {
  const run = gate();
  const answered = Promise.withResolvers<readonly string[]>(), slowCheck = Promise.withResolvers<ProviderShareActivity>();
  let openedSinceCheck = false;
  run.check.mockResolvedValue({ ok: true });
  run.stayNow.mockImplementation(() => openedSinceCheck ? 'sharing' : null);
  run.unsent.mockReturnValue(answered.promise);
  const signedIn = run.signedIn();
  await vi.waitFor(() => expect(run.unsent).toHaveBeenCalledOnce());
  openedSinceCheck = true;
  run.sharing.mockImplementation(() => { openedSinceCheck = false; return slowCheck.promise; });
  run.state.busy = true;
  const upgraded = run.upgraded();
  await vi.waitFor(() => expect(run.waiting).toHaveBeenCalledOnce());
  await run.waiting.mock.results[0].value;
  await new Promise(resolve => setImmediate(resolve));
  run.state.busy = stillRunning;
  answered.resolve([]);
  await signedIn;
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('sharing');
  slowCheck.resolve('sharing');
  await upgraded;
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('sharing');
});

it('says nothing about sharing after another account signed in', async () => {
  const run = gate();
  run.sharing.mockImplementation(async () => { run.state.root = 'another-account'; return 'sharing'; });
  await run.signedIn();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
});

it.each([['active', 'self-hosted-relay'], ['unknown', 'check']] as const)('stays on Desktop when self-hosted relay is %s, after sharing and before work or check', async (relay, reason) => {
  const run = gate();
  run.state.busy = true;
  run.check.mockResolvedValue({ ok: true });
  run.selfHostedRelay.mockReturnValue(relay);
  await run.signedIn();
  expect(run.sharing).toHaveBeenCalledOnce();
  expect(run.sharing.mock.invocationCallOrder[0]).toBeLessThan(run.selfHostedRelay.mock.invocationCallOrder[0]);
  expect(run.check).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith(reason);
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith(reason);
});

it('stays on Desktop when self-hosted relay is enabled during the profile check', async () => {
  const run = gate();
  run.check.mockImplementation(async () => { run.selfHostedRelay.mockReturnValue('active'); return { ok: true }; });
  await run.signedIn();
  expect(run.selfHostedRelay).toHaveBeenCalledTimes(2);
  expect(run.unsent).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('self-hosted-relay');
});

it('after an upgrade, names self-hosted relay when sharing is off and a task is running too', async () => {
  const run = gate();
  run.state.busy = true;
  run.selfHostedRelay.mockReturnValue('active');
  await run.upgraded();
  expect(run.sharing).toHaveBeenCalledOnce();
  expect(run.selfHostedRelay).toHaveBeenCalledOnce();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('self-hosted-relay');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('self-hosted-relay');
});

it.each([['nothing else is going on', []], ['something is not sent', ['draft']]])('stays on Desktop when stayNow reports self-hosted relay while waiting for windows to answer and %s', async (_, unsent) => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.unsent.mockImplementation(async () => { run.stayNow.mockReturnValue('self-hosted-relay'); return unsent; });
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('self-hosted-relay');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('self-hosted-relay');
});

it('ignores running work at upgraded once signedIn has already locked in retirement', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  logger.info.mockClear();
  logger.warn.mockClear();

  run.state.busy = true;
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});

it('ignores unsent work at upgraded once signedIn has already locked in retirement', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  logger.info.mockClear();
  logger.warn.mockClear();

  run.unsent.mockResolvedValue(['draft']);
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();

  const inFlight = gate();
  const answered = Promise.withResolvers<readonly string[]>();
  inFlight.check.mockResolvedValue({ ok: true });
  inFlight.unsent.mockReturnValueOnce(answered.promise).mockResolvedValue(['draft']);
  const first = inFlight.signedIn();
  await vi.waitFor(() => expect(inFlight.unsent).toHaveBeenCalledOnce());
  const second = inFlight.upgraded();
  await vi.waitFor(() => expect(inFlight.waiting).toHaveBeenCalledOnce());
  answered.resolve([]);
  await Promise.all([first, second]);
  expect(inFlight.unsent).toHaveBeenCalledOnce();
  expect(inFlight.retire).toHaveBeenCalledOnce();
  expect(inFlight.postpone).not.toHaveBeenCalled();
  expect(inFlight.hinted).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});

it('stops the in-flight peer path and retires only once when signedIn and upgraded race', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  const migrationDone = Promise.withResolvers<Array<{ id: string; name: string }>>();
  run.waiting.mockReturnValueOnce(migrationDone.promise);

  const upgrading = run.upgraded();
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  logger.info.mockClear();
  logger.warn.mockClear();

  run.state.busy = true;
  migrationDone.resolve([]);
  await upgrading;
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();

  const lookingUpSharing = gate();
  const slowSharing = Promise.withResolvers<ProviderShareActivity>();
  lookingUpSharing.check.mockResolvedValue({ ok: true });
  lookingUpSharing.sharing.mockReturnValueOnce(slowSharing.promise);
  lookingUpSharing.state.busy = true;
  const second = lookingUpSharing.upgraded();
  await vi.waitFor(() => expect(lookingUpSharing.sharing).toHaveBeenCalledOnce());
  lookingUpSharing.state.busy = false;
  await lookingUpSharing.signedIn();
  expect(lookingUpSharing.retire).toHaveBeenCalledOnce();
  slowSharing.resolve('sharing');
  await second;
  expect(lookingUpSharing.retire).toHaveBeenCalledOnce();
  expect(lookingUpSharing.postpone).not.toHaveBeenCalled();
  expect(lookingUpSharing.hinted).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});

it('still postpones and hints for running work when retire did not lock in', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.retire.mockReturnValueOnce(false);
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();

  run.state.busy = true;
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('busy');
});

it('says nothing about self-hosted relay once the switch has been decided', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  run.selfHostedRelay.mockReturnValue('active');
  run.stayNow.mockReturnValue('self-hosted-relay');
  run.state.busy = true;
  await run.upgraded();
  await run.signedIn();
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();
  expect(run.retire).toHaveBeenCalledOnce();
});

it('says nothing about self-hosted relay when the switch is decided while the end of the upgrade is still looking at sharing', async () => {
  const run = gate();
  const slowSharing = Promise.withResolvers<ProviderShareActivity>();
  run.check.mockResolvedValue({ ok: true });
  run.state.busy = true;
  run.sharing.mockReturnValueOnce(slowSharing.promise);
  const upgraded = run.upgraded();
  await vi.waitFor(() => expect(run.sharing).toHaveBeenCalledOnce());
  run.state.busy = false;
  await run.signedIn();
  expect(run.retire).toHaveBeenCalledOnce();
  run.selfHostedRelay.mockReturnValue('active');
  slowSharing.resolve('none');
  await upgraded;
  expect(run.postpone).not.toHaveBeenCalled();
  expect(run.hinted).not.toHaveBeenCalled();
});

it('still names self-hosted relay when asking to switch did not go through', async () => {
  const run = gate();
  run.check.mockResolvedValue({ ok: true });
  run.retire.mockReturnValueOnce(false);
  await run.signedIn();
  run.selfHostedRelay.mockReturnValue('active');
  await run.signedIn();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('self-hosted-relay');
});

it.each(['signedIn', 'upgraded'] as const)('prioritizes not-in-applications ahead of sharing, self-hosted relay, busy and unsent (%s)', async event => {
  const run = gate();
  run.notInApplications.mockReturnValue(true);
  run.sharing.mockResolvedValue('sharing');
  run.selfHostedRelay.mockReturnValue('active');
  run.state.busy = true;
  run.unsent.mockResolvedValue(['draft']);
  await run[event]();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(run.sharing).not.toHaveBeenCalled();
  expect(run.selfHostedRelay).not.toHaveBeenCalled();
  expect(run.check).not.toHaveBeenCalled();
  expect(run.unsent).not.toHaveBeenCalled();
  expect(run.retire).not.toHaveBeenCalled();
});

it('shows not-in-applications on signedIn even when unconverted V1 routines exist, without later showing ROUTINES_WAITING', async () => {
  await save([{ id: 'r1', botId: 'ada' }]);
  const run = gate();
  run.notInApplications.mockReturnValue(true);
  await run.signedIn();
  await run.upgraded();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(run.tell).not.toHaveBeenCalled();
  expect(run.notify).not.toHaveBeenCalled();
});

it('shows not-in-applications on upgraded even before signedIn when unconverted V1 routines exist', async () => {
  await save([{ id: 'r1', botId: 'ada' }]);
  const run = gate();
  run.notInApplications.mockReturnValue(true);
  run.state.waiting = [{ name: 'Ada' }];
  await run.upgraded();
  await run.signedIn();
  expect(run.postpone).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(run.hinted).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(run.tell).not.toHaveBeenCalled();
  expect(run.notify).not.toHaveBeenCalled();
  expect(run.waiting).not.toHaveBeenCalled();
});
