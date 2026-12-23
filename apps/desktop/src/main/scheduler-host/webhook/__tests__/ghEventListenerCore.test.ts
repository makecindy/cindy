import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { refreshGithubPrEvents } from '../../../git-context/githubPrEvents';
import { PrFollowWatch, type PrFollowWatchDeps } from '../../../git-context/prFollowWatch';
import { PrStatusService, type PrRemoteState } from '../../../git-context/prStatusService';
import { listenToGithubPr, type GhEventListenerDeps } from '../ghEventListenerCore';

const url = 'https://github.com/acme/app/pull/1';
const HOUR = 60 * 60_000;

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode = null;
  kill = vi.fn(() => true);
  finish(code: number | null) {
    this.exitCode = code;
    this.emit('exit', code);
    this.emit('close', code);
  }
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const flushPipes = async () => { await new Promise((resolve) => setImmediate(resolve)); await tick(); };

function listen(overrides: Partial<GhEventListenerDeps> = {}) {
  const children: FakeChild[] = [];
  const spawned = vi.fn<(...args: unknown[]) => FakeChild>(() => { children.push(new FakeChild()); return children.at(-1)!; });
  const refresh = vi.fn<GhEventListenerDeps['refresh']>(async () => {});
  const onFailed = vi.fn();
  const stop = listenToGithubPr(url, {
    binary: async () => '/managed/gh', env: () => ({}), refresh, onFailed, platform: 'darwin',
    spawn: spawned as unknown as GhEventListenerDeps['spawn'], ...overrides,
  });
  return {
    children, spawned, refresh, onFailed, stop,
    say: async (line: string) => { children.at(-1)!.stderr.write(`${line}\n`); await flushPipes(); },
    send: async (...types: string[]) => {
      for (const type of types) children.at(-1)!.stdout.write(`com.github.pull_request.${type}.v1\n`);
      await flushPipes();
    },
  };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it('turns the attach line and each known event into its refresh', async () => {
  const { spawned, refresh, say, send } = listen();
  await tick();
  expect(spawned.mock.calls[0]!.slice(0, 2)).toEqual(['/managed/gh', expect.arrayContaining(['listen', '--follow', '--resource', url])]);
  await say('Listening for events.');
  await send('unknown', 'comment.created', 'check_suite.status.changed', 'review.submitted', 'state.changed');
  expect(refresh.mock.calls.map(([, request]) => request)).toEqual([
    { reason: 'reconnect', notify: [url] },
    { reason: 'event', notify: [url] },
    { reason: 'event', notify: [] },
    { reason: 'event', notify: [url], reviews: [url] },
    { reason: 'event', notify: [url], closed: [url] },
  ]);
});

it('runs one trailing refresh for repeated events during a refresh, even after a failure', async () => {
  let fail!: (error: Error) => void;
  const { refresh, onFailed, send } = listen();
  refresh.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  await tick();
  await send('comment.created');
  await send('comment.created', 'comment.created', 'comment.created');
  expect(refresh).toHaveBeenCalledOnce();
  fail(new Error('offline'));
  await flushPipes();
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(onFailed).toHaveBeenCalledOnce();
});

it('renews a finished run at once and retries every kind of failure later', async () => {
  const binary = vi.fn(async () => '/managed/gh');
  const { children, spawned, onFailed } = listen({ binary });
  await tick();
  children[0]!.finish(8);
  await tick(1_000);
  expect(spawned).toHaveBeenCalledTimes(2);
  expect(onFailed).not.toHaveBeenCalled();

  children[1]!.finish(1);
  binary.mockRejectedValueOnce(new Error('offline'));
  await tick(10 * 60_000);
  spawned.mockImplementationOnce(() => { throw new Error('E2BIG'); });
  await tick(10 * 60_000);
  const pipeless = Object.assign(new FakeChild(), { stdout: undefined, stderr: undefined }) as unknown as FakeChild;
  spawned.mockImplementationOnce(() => pipeless);
  await tick(10 * 60_000);
  pipeless.emit('error', new Error('EMFILE'));
  pipeless.emit('close', -24);
  await tick(10 * 60_000);
  expect(spawned).toHaveBeenCalledTimes(5);
  expect(onFailed).toHaveBeenCalledTimes(4);
});

it('stops gh, repeating the signal if gh ignored it while renewing the login, then stays quiet', async () => {
  const { children, spawned, refresh, say, send, stop } = listen();
  await tick();
  stop();
  expect(children[0]!.kill).toHaveBeenCalledOnce();
  await say('Listening for events.');
  expect(children[0]!.kill.mock.calls).toEqual([[], []]);
  await send('comment.created');
  children[0]!.finish(null);
  await tick(HOUR);
  expect(spawned).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it('does not start gh when stopped while the binary is still being prepared', async () => {
  let ready!: (binary: string) => void;
  const { spawned, stop } = listen({ binary: () => new Promise((resolve) => { ready = resolve; }) });
  stop();
  ready('/managed/gh');
  await tick(HOUR);
  expect(spawned).not.toHaveBeenCalled();
});

it.each([
  { name: 'at once while connected', before: ['Listening for events.'], after: [], killedAtStop: 1 },
  { name: 'once the first connection is up', before: [], after: ['Listening for events.'], killedAtStop: 0 },
  { name: 'in the pause before a reconnect', before: ['Listening for events.', 'Subscription expired, creating it again.'],
    after: ['Could not create the subscription, retrying: timeout'], killedAtStop: 0 },
])('on Windows stops gh $name, never while it may be rotating the login', async ({ before, after, killedAtStop }) => {
  const { children, say, stop } = listen({ platform: 'win32' });
  await tick();
  for (const line of before) await say(line);
  stop();
  await tick(60_000);
  expect(children[0]!.kill).toHaveBeenCalledTimes(killedAtStop);
  for (const line of after) await say(line);
  expect(children[0]!.kill).toHaveBeenCalledOnce();
});

it.each([{ draft: true, wakesForChecks: 0 }, { draft: false, wakesForChecks: 1 }])(
  'wakes the task for failed checks only when the PR is ready, and always for a comment (draft: $draft)', async ({ draft, wakesForChecks }) => {
    let failed = 0;
    const runNow = vi.fn<PrFollowWatchDeps['runNow']>(async () => null);
    const follows = new PrFollowWatch({
      listActive: async () => [{ id: 'follow', status: 'active', recurring: true, createdAt: 0, prTrigger: { url, change: 'any' } }] as never,
      inflight: () => 0, autoRunAllowed: () => true, hasCapacity: () => true, runNow,
    });
    const service = new PrStatusService({
      readToken: async () => ({ ok: true, token: 'fixture' }),
      fetchPr: async () => ({
        state: 'open', draft, merged_at: null, head_sha: 'head',
        checks: { total: 1, failed, passed: 0, pending: 1 - failed, skipped: 0 },
      }) as unknown as PrRemoteState,
      onObserved: (query, result) => { follows.observe(query, result); },
    });
    const { say, send } = listen({ refresh: (target, request) => refreshGithubPrEvents(service, follows, [target], () => true, request) });
    await tick();
    await say('Listening for events.');
    await tick(120_000);
    runNow.mockClear();
    await send('check_suite.status.changed');
    await tick(5_000);
    expect(runNow).not.toHaveBeenCalled();
    failed = 1;
    await send('check_suite.status.changed');
    await tick(5_000);
    expect(runNow).toHaveBeenCalledTimes(wakesForChecks);
    await tick(120_000);
    runNow.mockClear();
    await send('comment.created');
    await tick(5_000);
    expect(runNow).toHaveBeenCalledOnce();
  });
