import { expect, it } from 'vitest';
import { markPeerPlaybackReporting, reportPeerPlaybackRange, watchPeerPlaybackStart } from '@/device-link/peerPlaybackStart';

const url = (letter: string) => 'http://127.0.0.1:5678/' + letter.repeat(43);
const watch = (target: string) => watchPeerPlaybackStart(target, () => 10, () => false);

it('does not credit either watcher when two watch the same stream at once', () => {
  const target = url('a');
  const unmark = markPeerPlaybackReporting(target);
  const first = watch(target);
  const second = watch(target);
  try {
    reportPeerPlaybackRange(target, 0, 99, 1000, 100);
    expect([first.stage(), second.stage()]).toEqual(['unknown', 'unknown']);
  } finally {
    first.stop();
    second.stop();
    unmark();
  }
});

it('does not credit a later watcher with bytes an earlier watcher may have asked for', () => {
  const target = url('b');
  const unmark = markPeerPlaybackReporting(target);
  const first = watch(target);
  try {
    reportPeerPlaybackRange(target, 0, 99, 1000, 100);
    reportPeerPlaybackRange(target, 500, 599, 1000, 100);
    expect(first.stage()).toBe('gap');
    const second = watch(target);
    reportPeerPlaybackRange(target, 0, 99, 1000, 100);
    expect([first.stage(), second.stage()]).toEqual(['unknown', 'unknown']);
    second.stop();
  } finally {
    first.stop();
    unmark();
  }
});

it('starts clean for a fresh stream and stops claiming anything once the stream closes', () => {
  const target = url('c');
  const unmark = markPeerPlaybackReporting(target);
  const watcher = watch(target);
  try {
    expect(watcher.stage()).toBe('none');
    reportPeerPlaybackRange(target, 0, 99, 1000, 100);
    expect(watcher.stage()).toBe('opening');
    reportPeerPlaybackRange(target, 100, 199, 1000, 100);
    expect(watcher.stage()).toBe('beyond');
  } finally {
    watcher.stop();
    unmark();
  }
  expect(watcher.stage()).toBe('unwatched');
});
