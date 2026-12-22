import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createTerraFrames } from '../terraFrames.js';

async function picture(background: string, width = 512) {
  return sharp({create:{width,height:220,channels:3,background}}).png().toBuffer();
}

async function fixture(mode: 'push' | 'requested' = 'push') {
  let now = 100;
  let current = true;
  let code = 12345677;
  const feed = createTerraFrames(() => current, () => now, () => String(++code));
  const signal = new AbortController();
  const steer = vi.fn(async (_:string, _image:Buffer) => {});
  const observe = vi.fn();
  const frame = await picture('#fff');
  const other = await picture('#222');
  const turn = await feed.begin(frame, signal.signal, steer, observe, mode);
  turn.start();
  const next = () => { now += 500; };
  return {feed, turn, frame, other, signal, next, steer, observe, invalidate: () => {current=false;}};
}

it('uses the newest sample on request even if the scene returned to the initial view', async () => {
  const {feed, turn, other, frame, next, steer, observe} = await fixture('requested');
  feed.pushFrame(other);
  next();
  feed.pushFrame(frame);
  expect(steer).not.toHaveBeenCalled();
  expect(turn.instruction).not.toContain('12345678');
  await turn.refresh();
  expect(steer).toHaveBeenCalledTimes(1);
  expect(steer.mock.calls[0][0]).not.toContain('12345678');
  expect(feed.pushFrame(other)).toBe(false);
  expect(await turn.finish('{"action":"done","frameId":"12345678"}')).toBe('{"action":"done"}');
  expect(observe).toHaveBeenCalledWith(frame, 600);
});

it.each(['missing', 'duplicate', 'size', 'closed', 'aborted'])('rejects %s frame requests', async reason => {
  const {feed, turn, other, signal, steer, observe} = await fixture('requested');
  if (reason !== 'missing') feed.pushFrame(reason === 'size' ? await picture('#333', 511) : other);
  if (reason === 'duplicate') await turn.refresh();
  if (reason === 'closed') turn.seal();
  if (reason === 'aborted') signal.abort();
  await expect(turn.refresh()).rejects.toThrow();
  await expect(turn.finish('{"action":"done","frameId":"12345678"}')).rejects.toThrow();
  expect(steer).toHaveBeenCalledTimes(reason === 'duplicate' ? 1 : 0);
  expect(observe).not.toHaveBeenCalled();
});

it('cannot act without the requested image or on an incorrect receipt', async () => {
  for (const request of [false, true]) {
    const {feed, turn, other, observe} = await fixture('requested');
    feed.pushFrame(other);
    if (request) await turn.refresh();
    await expect(turn.finish('{"action":"click","frameId":"12345670"}')).rejects.toThrow('CINDY_TEST_TERRA_STALE');
    expect(feed.metrics.stale).toBe(1);
    expect(observe).not.toHaveBeenCalled();
  }
});

it('uses an image-only receipt and preserves the original input coordinate space',async () => {
  const {feed,turn,other,steer,observe} = await fixture();
  expect(feed.pushFrame(other)).toBe(true);
  await vi.waitFor(() => expect(feed.metrics.accepted).toBe(1));
  expect(steer.mock.calls[0][0]).not.toContain('12345678');
  expect(await sharp(steer.mock.calls[0][1]).metadata()).toMatchObject({width:512,height:280});
  const reply = await turn.finish('{"action":"click","frameId":"12345678","x":2,"y":5}');
  expect(JSON.parse(reply)).toEqual({action:"click",x:2,y:5});
  expect(observe).toHaveBeenCalledWith(other,100);
  expect(feed.metrics).toEqual({sent:1,accepted:1,confirmed:1,stale:0});
  expect(feed.pushFrame(other)).toBe(false);
});

it('does not accept a previous receipt even after transport acknowledged both images', async () => {
  const {feed,turn,frame,other,next,observe} = await fixture();
  feed.pushFrame(other);
  await vi.waitFor(()=>expect(feed.metrics.accepted).toBe(1));
  next();
  feed.pushFrame(frame);
  await vi.waitFor(()=>expect(feed.metrics.accepted).toBe(2));
  await expect(turn.finish('{"action":"done","frameId":"12345678"}')).rejects.toThrow('CINDY_TEST_TERRA_STALE');
  expect(feed.metrics).toEqual({sent:2,accepted:2,confirmed:0,stale:1});
  expect(observe).not.toHaveBeenCalled();
});

it('drops same-scene noise, changed geometry and pending frames after session invalidation',async () => {
  const {feed,turn,other,frame,next,steer,invalidate} = await fixture();
  feed.pushFrame(frame);
  next();
  feed.pushFrame(await picture('#111',600));
  next();
  feed.pushFrame(other);
  invalidate();
  await expect(turn.finish('{"action":"stop"}')).rejects.toThrow('SESSION_CHANGED');
  expect(steer).not.toHaveBeenCalled();
});

it('seals the turn on abort and never treats a failed steer as an observed frame',async () => {
  const {feed,turn,signal,other,steer} = await fixture();
  steer.mockRejectedValueOnce(Error('not delivered'));
  feed.pushFrame(other);
  await vi.waitFor(()=>expect(feed.metrics.sent).toBe(1));
  await expect(turn.finish('{"action":"done","frameId":"12345678"}')).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  expect(feed.metrics.accepted).toBe(0);
  signal.abort();
  expect(feed.pushFrame(other)).toBe(false);
});
