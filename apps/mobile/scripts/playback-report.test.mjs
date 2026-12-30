import { test } from 'vitest';
import assert from 'node:assert/strict';
import { playbackReport } from './playback-report.mjs';

const line = (event, args) => JSON.stringify({ at: 5, args: [event, args] });
const video = (stage, extra) => line('message video open', { stage, openId: 1, ...extra });
test('keeps cold starts separate and counts a frame with no playing record as incomplete', async () => {
  const result = await playbackReport(['{', line('runtime identity', { build: '123', token: 'private' }),
    video('tap'), video('firstFrame', { tapToFrameMs: 12 }), video('left'),
    line('app started'), video('tap', { frameBeforeTap: true }),
    video('playing', { trace: 4, tapToPlayingMs: 4000 }),
    line('playback block', { trace: 4, size: 256, offset: 128, path: 'direct', quality: 'mobile' }),
    line('playback block', { trace: 4, size: 256, offset: 128, path: 'relay', quality: 'mobile' }),
    line('message image open', { stage: 'full', openId: 2, elapsedMs: 127 }),
  ]);
  assert.equal(result.video.taps, 2);
  assert.equal(result.video.noPlayingRecord, 1);
  assert.equal(result.video.leftBeforePlaying, 1);
  assert.equal(result.video.tapToFrameMs.p50, 0);
  assert.equal(result.video.tapToPlayingMs.p95, 4000);
  assert.equal(result.byObservedPathAndQuality['mixed/mobile'].playing, 1);
  assert.equal(result.duplicateBlocks, 1);
  assert.equal(result.imageOpenToFullMs.p95, 127);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
test('does not count a prefetched frame or a truncated log as a tap', async () => {
  const result = await playbackReport([video('prefetch'), video('firstFrame'), video('playing', { tapToPlayingMs: 1 })]);
  assert.equal(result.video.taps, 0);
  assert.equal(result.video.tapToPlayingMs.n, 0);
});

test('separates embedded and updated code using the identity at tap, including unknown launches', async () => {
  const updateId = '12345678-1234-1234-1234-123456789abc';
  const result = await playbackReport([
    line('runtime identity', { build: 123, commit: 'abcdef0', embedded: true }),
    video('tap'), video('firstFrame', { tapToFrameMs: 111 }), video('left'),
    line('app started'), video('tap'), line('app started'),
    line('runtime identity', { build: 123, commit: 'defabcd', updateId }),
    video('tap'), video('playing', { tapToPlayingMs: 520 }),
  ]);
  assert.equal(result.videoByBuildCommitUpdate['123/abcdef0/embedded'].leftBeforePlaying, 1);
  assert.equal(result.videoByBuildCommitUpdate.unknown.noPlayingRecord, 1);
  assert.equal(result.videoByBuildCommitUpdate['123/defabcd/' + updateId].tapToPlayingMs.p95, 520);
});
