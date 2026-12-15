import { expect, it } from 'vitest';
import { withAtResourceRequest } from '../atResourceRequests.js';

it('supersedes only pending requests from the same panel and sender', async () => {
  const sender = {};
  const signals: AbortSignal[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const hold = (signal?: AbortSignal) => { signals.push(signal!); return gate; };
  const calls = [withAtResourceRequest(sender, 'panel', hold), withAtResourceRequest({}, 'panel', hold),
    withAtResourceRequest(sender, 'other', hold), withAtResourceRequest(sender, 'panel', hold)];
  expect(signals.map(signal => signal.aborted)).toEqual([true, false, false, false]);
  finish();
  await Promise.all(calls);
});
