import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { mobilePageRelayScript } from '../runtime/mobilePageRelay.js';

describe('mobile page relay', () => {
  it('preserves page context, acknowledges by cursor and closes one page without affecting another', () => {
    const channels: Array<{
      name: string;
      onmessage?: (e: { data: unknown }) => void;
      sent: unknown[];
      closed: boolean;
    }> = [];
    class Channel {
      sent: unknown[] = [];
      closed = false;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage(data: unknown) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
      }
    }
    const context = { BroadcastChannel: Channel, TextEncoder };
    const run = (op: Parameters<typeof mobilePageRelayScript>[0]) =>
      runInNewContext(mobilePageRelayScript(op), context);
    run({ op: 'connect', pageId: 'a', channels: ['practice'] });
    run({ op: 'connect', pageId: 'b', channels: ['practice'] });
    run({
      op: 'post',
      pageId: 'a',
      channel: 'practice',
      data: { op: 'delete', mobilePageId: 'forged' },
    });
    expect(channels[0].sent).toEqual([{ op: 'delete', mobilePageId: 'a' }]);
    run({ op: 'post', pageId: 'a', sourceId: 'document-a', channel: 'practice', data: { mobilePageId: 'forged' } });
    expect(channels[0].sent[1]).toEqual({ mobilePageId: 'document-a' });
    channels[0].onmessage?.({ data: { saved: true } });
    expect(run({ op: 'poll', pageId: 'a', after: 0 })).toHaveLength(1);
    expect(run({ op: 'poll', pageId: 'a', after: 0 })).toHaveLength(1);
    expect(run({ op: 'poll', pageId: 'a', after: 1 })).toHaveLength(0);
    run({ op: 'connect', pageId: 'a', channels: ['practice', 'next'] });
    expect(channels).toHaveLength(3);
    channels[0].onmessage?.({ data: { removed: true } });
    channels[2].onmessage?.({ data: { current: true } });
    run({ op: 'connect', pageId: 'a', channels: ['next'] });
    expect(channels[0].closed).toBe(true);
    expect(channels[1].closed).toBe(false);
    expect(channels[2].closed).toBe(false);
    expect(run({ op: 'poll', pageId: 'a', after: 1 })).toEqual([
      { sequence: 3, channel: 'next', data: { current: true } },
    ]);
    expect(() =>
      run({ op: 'post', pageId: 'a', channel: 'practice', data: {} }),
    ).toThrow('PLUGIN_CHANNEL_UNAVAILABLE');
    expect(run({ op: 'poll', pageId: 'a', after: 3 })).toHaveLength(0);
    run({ op: 'disconnect', pageId: 'a' });
    expect(channels[0].closed).toBe(true);
    expect(channels[1].closed).toBe(false);
    expect(channels[2].closed).toBe(true);
  });

  const harness = () => {
    const channels: Array<{ onmessage?: (e: { data: unknown }) => void }> = [];
    class Channel {
      onmessage?: (e: { data: unknown }) => void;
      constructor() {
        channels.push(this);
      }
      postMessage() {}
      close() {}
    }
    const context = { BroadcastChannel: Channel, TextEncoder };
    const run = (op: Parameters<typeof mobilePageRelayScript>[0]) =>
      runInNewContext(mobilePageRelayScript(op), context);
    return { channels, run };
  };

  it('skips a single message over 48 KiB and keeps delivering later messages', () => {
    const { channels, run } = harness();
    run({ op: 'connect', pageId: 'settings', channels: ['wechat'] });
    channels[0].onmessage?.({ data: { type: 'response', id: 'avatar', dataUrl: 'x'.repeat(200 * 1024) } });
    channels[0].onmessage?.({ data: { type: 'state', state: { connection: 'online' } } });
    expect(run({ op: 'poll', pageId: 'settings', after: 0 })).toEqual([
      { sequence: 1, channel: 'wechat', data: { type: 'state', state: { connection: 'online' } } },
    ]);
  });

  it('still asks for a resync once the queued backlog is full', () => {
    const { channels, run } = harness();
    run({ op: 'connect', pageId: 'settings', channels: ['wechat'] });
    for (let i = 0; i < 257; i++) channels[0].onmessage?.({ data: { i } });
    expect(() => run({ op: 'poll', pageId: 'settings', after: 0 })).toThrow('PLUGIN_PAGE_RESYNC_REQUIRED');
  });
});
