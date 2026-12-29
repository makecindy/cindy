import { describe, expect, it } from 'vitest';
import { computeVanishedQueueItems, mergeSettlingItems, settleEnqueueResult } from '@/session/queueSettling';

const NO_IDS: ReadonlySet<string> = new Set();

function item(clientId: string) {
  return { clientId };
}

function build(overrides: Partial<Parameters<typeof computeVanishedQueueItems>[0]> = {}) {
  return {
    previous: [],
    current: [],
    previousSteeringClientIds: NO_IDS,
    currentSteeringClientIds: NO_IDS,
    hiddenClientIds: NO_IDS,
    locallyRemovedClientIds: NO_IDS,
    ...overrides,
  };
}

describe('computeVanishedQueueItems', () => {
  const paused = { clientId: 'p', held: true as const };
  const sent = item('sent');

  it('settles an accepted send that dispatched behind a paused head before acknowledgement', () => {
    const input = { ...build(), previous: [paused, sent], current: [paused], queueHoldPerMessage: true };
    expect(settleEnqueueResult([], sent, true, input)).toEqual([sent]);
  });

  it('skips paused rows until the first remaining sendable row', () => {
    const middle = { ...paused, clientId: 'middle' };
    const input = {
      ...build(),
      previous: [paused, sent, middle, item('second'), item('waiting'), item('removed')],
      current: [paused, middle, item('waiting')],
      queueHoldPerMessage: true,
    };
    expect(computeVanishedQueueItems(input)).toEqual([sent, item('second')]);
    expect(computeVanishedQueueItems({
      ...input,
      hiddenClientIds: new Set(['sent']),
      locallyRemovedClientIds: new Set(['second']),
    })).toEqual([]);
    expect(computeVanishedQueueItems(build({ previous: input.previous, current: input.current }))).toEqual([]);
  });

  it('treats the vanished head prefix as settling (drain 恒从队首连续消费)', () => {
    const vanished = computeVanishedQueueItems(build({
      previous: [item('a'), item('b'), item('c')],
      current: [item('c')],
    }));
    expect(vanished.map((entry) => entry.clientId)).toEqual(['a', 'b']);
  });

  it('ignores mid-queue removals (远端取消,不渲染转圈幽灵)', () => {
    const vanished = computeVanishedQueueItems(build({
      previous: [item('a'), item('b'), item('c')],
      current: [item('a'), item('c')],
    }));
    expect(vanished).toEqual([]);
  });

  it('keeps steered items even when they are not the head prefix', () => {
    const vanished = computeVanishedQueueItems(build({
      previous: [item('a'), item('b'), item('c')],
      current: [item('a'), item('c')],
      previousSteeringClientIds: new Set(['b']),
    }));
    expect(vanished.map((entry) => entry.clientId)).toEqual(['b']);
  });

  it('excludes items whose real message already landed, and locally removed ones', () => {
    expect(computeVanishedQueueItems(build({
      previous: [item('a')],
      current: [],
      hiddenClientIds: new Set(['a']),
    }))).toEqual([]);
    expect(computeVanishedQueueItems(build({
      previous: [item('a')],
      current: [],
      locallyRemovedClientIds: new Set(['a']),
    }))).toEqual([]);
  });

  it('covers the new-session case: the only queued message gets drained', () => {
    const vanished = computeVanishedQueueItems(build({
      previous: [item('first')],
      current: [],
    }));
    expect(vanished.map((entry) => entry.clientId)).toEqual(['first']);
  });
});

describe('mergeSettlingItems', () => {
  it('returns the settled list untouched when nothing was derived', () => {
    const settled = [item('a')];
    expect(mergeSettlingItems(settled, [])).toBe(settled);
  });

  it('appends only clientIds the settled list does not already carry', () => {
    const settled = [item('a')];
    expect(mergeSettlingItems(settled, [item('a')])).toBe(settled);
    expect(mergeSettlingItems(settled, [item('b')]).map((entry) => entry.clientId))
      .toEqual(['a', 'b']);
  });
});
