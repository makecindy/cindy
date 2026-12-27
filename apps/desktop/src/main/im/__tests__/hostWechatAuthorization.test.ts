import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors.js';
import {
  WECHAT_AUTHORIZATION_MAX_URL_LENGTH,
  createHostWechatAuthorizationDelivery,
  validateWechatAuthorizationUrl,
} from '../hostWechatAuthorization.js';
import {
  WECHAT_AUTHORIZATION_PUSH_CHANNEL,
  type RegionalPushDocumentTarget,
  type RegionalPushOwner,
} from '../regionalPushDelivery.js';

class FakeFrame {
  readonly sent: { channel: string; payload: unknown }[] = [];
  detached = false;
  destroyed = false;
  isDestroyed() { return this.destroyed; }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
}

class FakeContents extends EventEmitter {
  readonly mainFrame = new FakeFrame();
  readonly subframe = new FakeFrame();
  navigations = 0;
  destroyed = false;
  trusted = true;
  isDestroyed() { return this.destroyed; }
  navigate() { this.navigations += 1; this.emit('did-start-navigation'); }
  destroy() { this.destroyed = true; this.emit('destroyed'); }
}

function makeTarget(contents: FakeContents, frame: FakeFrame = contents.mainFrame): RegionalPushDocumentTarget {
  return {
    contents,
    frame,
    pageGeneration: () => contents.navigations,
    watchGone(onGone) {
      contents.on('did-start-navigation', onGone);
      contents.on('destroyed', onGone);
      return () => {
        contents.off('did-start-navigation', onGone);
        contents.off('destroyed', onGone);
      };
    },
  };
}

function setup() {
  const streamAbort = new AbortController();
  const state = {
    stream: { id: 'stream-1', signal: streamAbort.signal },
    owner: { dataOwnerId: 'acct-a', ownerGeneration: 2 } as RegionalPushOwner | null,
    boundary: false,
    opened: [] as string[],
    openErrors: [] as unknown[],
  };
  const delivery = createHostWechatAuthorizationDelivery({
    currentStream: () => state.stream,
    owner: () => state.owner,
    boundaryPending: () => state.boundary,
    isTrustedWindow: contents => (contents as FakeContents).trusted !== false,
    async openExternal(url) {
      state.opened.push(url);
    },
    onOpenError(error) {
      state.openErrors.push(error);
    },
  });
  return { state, streamAbort, delivery };
}

describe('hostWechatAuthorization', () => {
  it('validates strict https weixin.qq.com URLs and rejects all non-allowlisted targets', () => {
    expect(validateWechatAuthorizationUrl('https://ilinkai.weixin.qq.com/qr?code=abc')).toBe(
      'https://ilinkai.weixin.qq.com/qr?code=abc',
    );
    expect(validateWechatAuthorizationUrl('https://weixin.qq.com/auth')).toBe('https://weixin.qq.com/auth');
    for (const invalid of [
      '',
      null,
      42,
      'http://ilinkai.weixin.qq.com/qr',
      'https://evil.example.invalid/qr',
      'https://weixin.qq.com.evil.example/qr',
      'https://user:pass@ilinkai.weixin.qq.com/qr',
      'javascript:alert(1)',
      'https://ilinkai.weixin.qq.com/qr with space',
      `https://ilinkai.weixin.qq.com/${'a'.repeat(WECHAT_AUTHORIZATION_MAX_URL_LENGTH)}`,
    ]) {
      expect(validateWechatAuthorizationUrl(invalid), String(invalid)).toBeNull();
    }
  });

  it('opens controlled QR URLs strictly in main process for originating document, dedupes repeats, and allows QR refresh', async () => {
    const { state, delivery } = setup();
    const doc = new AbortController();
    const winA = new FakeContents();
    const winB = new FakeContents();

    const result = await delivery.invokeAuthorize(
      { sender: winA, senderFrame: winA.mainFrame },
      { id: 'doc-a', signal: doc.signal },
      async () => ({ started: true as const }),
    );
    expect(result).toEqual({ started: true });
    expect(delivery.size()).toBe(1);

    const qr1 = 'https://ilinkai.weixin.qq.com/qr/first';
    const qr2 = 'https://ilinkai.weixin.qq.com/qr/refreshed';
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: qr1, attemptId: 'attempt-1', refreshed: false },
    }, state.owner)).toBe(true);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: qr1, attemptId: 'attempt-1', refreshed: false },
    }, state.owner)).toBe(true);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: qr2, attemptId: 'attempt-1', refreshed: true },
    }, state.owner)).toBe(true);

    expect(state.opened).toEqual([qr1, qr2]);
    expect(winA.mainFrame.sent).toEqual([]);
    expect(winB.mainFrame.sent).toEqual([]);

    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-b',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/other', attemptId: 'attempt-2', refreshed: false },
    }, state.owner)).toBe(false);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: 'https://evil.example.invalid/qr', attemptId: 'attempt-3', refreshed: false },
    }, state.owner)).toBe(false);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-other',
      document: 'doc-a',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/wrong-stream', attemptId: 'attempt-4', refreshed: false },
    }, state.owner)).toBe(false);
    expect(state.opened).toEqual([qr1, qr2]);
  });

  it('retires slot on definite Host rejection but preserves slot on lost HTTP receipt until cancel or terminal state', async () => {
    const { state, delivery } = setup();
    const docA = new AbortController();
    const winA = new FakeContents();

    await expect(delivery.invokeAuthorize(
      { sender: winA, senderFrame: winA.mainFrame },
      { id: 'doc-a', signal: docA.signal },
      async () => { throw createIpcError('PRECONDITION_FAILED', 'WECHAT_DISABLED_BY_POLICY'); },
    )).rejects.toThrow('WECHAT_DISABLED_BY_POLICY');
    expect(delivery.size()).toBe(0);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/spoof', attemptId: 'attempt-spoof', refreshed: false },
    }, state.owner)).toBe(false);

    await expect(delivery.invokeAuthorize(
      { sender: winA, senderFrame: winA.mainFrame },
      { id: 'doc-a', signal: docA.signal },
      async () => { throw createIpcError('CONNECTION_CANCELLED', 'Lost HTTP reply'); },
    )).rejects.toThrow('Lost HTTP reply');
    expect(delivery.size()).toBe(1);

    const qrLost = 'https://ilinkai.weixin.qq.com/qr/after-lost-reply';
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: qrLost, attemptId: 'attempt-lost', refreshed: false },
    }, state.owner)).toBe(true);
    expect(state.opened).toEqual([qrLost]);

    delivery.observeState({ streamId: 'stream-1', document: 'doc-a', value: { phase: 'waiting_confirmation' } }, state.owner);
    expect(delivery.size()).toBe(1);

    await delivery.invokeCancel(
      { sender: winA, senderFrame: winA.mainFrame },
      { id: 'doc-a', signal: docA.signal },
      async () => ({ ok: true as const }),
    );
    expect(delivery.size()).toBe(0);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-a',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/after-cancel', attemptId: 'attempt-after', refreshed: false },
    }, state.owner)).toBe(false);
  });

  it('enforces idempotency for same live document, rejects subframe/navigated/owner-switched targets, and clears on terminal state', async () => {
    const { state, streamAbort, delivery } = setup();
    const win = new FakeContents();
    const doc = new AbortController();

    await expect(delivery.invokeAuthorize(
      { sender: win, senderFrame: win.subframe },
      { id: 'doc-sub', signal: doc.signal },
      async () => ({ started: true as const }),
    )).rejects.toThrow('WeChat authorization window unavailable');

    const reg1 = delivery.register(state.stream, 'doc-nav', state.owner, makeTarget(win));
    expect(reg1).not.toBeNull();
    const reg2 = delivery.register(state.stream, 'doc-nav', state.owner, makeTarget(win));
    expect(reg2).not.toBeNull();
    expect(delivery.register(state.stream, 'doc-nav', state.owner, makeTarget(new FakeContents()))).toBeNull();

    win.navigate();
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-nav',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/nav', attemptId: 'attempt-nav', refreshed: false },
    }, state.owner)).toBe(false);
    expect(delivery.size()).toBe(0);

    await delivery.invokeAuthorize(
      { sender: win, senderFrame: win.mainFrame },
      { id: 'doc-term', signal: doc.signal },
      async () => ({ started: true as const }),
    );
    expect(delivery.size()).toBe(1);
    delivery.observeState({ phase: 'disconnected' }, state.owner);
    expect(delivery.size()).toBe(1);
    delivery.observeState({ streamId: 'stream-1', document: 'doc-term', value: { phase: 'waiting_confirmation' } }, state.owner);
    expect(delivery.size()).toBe(1);
    delivery.observeState({ streamId: 'stream-1', document: 'doc-term', value: { phase: 'disconnected' } }, state.owner);
    expect(delivery.size()).toBe(0);

    await delivery.invokeAuthorize(
      { sender: win, senderFrame: win.mainFrame },
      { id: 'doc-conn', signal: doc.signal },
      async () => ({ started: true as const }),
    );
    expect(delivery.size()).toBe(1);
    delivery.observeState({ streamId: 'stream-1', document: 'doc-conn', value: { phase: 'connected' } }, state.owner);
    expect(delivery.size()).toBe(0);

    await delivery.invokeAuthorize(
      { sender: win, senderFrame: win.mainFrame },
      { id: 'doc-disc', signal: doc.signal },
      async () => ({ started: true as const }),
    );
    state.boundary = true;
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-disc',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/boundary', attemptId: 'attempt-b', refreshed: false },
    }, state.owner)).toBe(false);
    state.boundary = false;
    state.owner = { dataOwnerId: 'acct-b', ownerGeneration: 3 };
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: 'stream-1',
      document: 'doc-disc',
      value: { url: 'https://ilinkai.weixin.qq.com/qr/owner', attemptId: 'attempt-o', refreshed: false },
    }, state.owner)).toBe(false);
    expect(delivery.size()).toBe(0);

    streamAbort.abort();
    delivery.close();
    expect(delivery.size()).toBe(0);
  });

  it('retires only the cancelled slot when a delayed cancel reply finishes after a new authorization starts', async () => {
    const streamAbort = new AbortController();
    const opened: string[] = [];
    const stream = { id: 'stream-cancel-race', signal: streamAbort.signal };
    const owner = { dataOwnerId: 'acct-a', ownerGeneration: 1 };
    const delivery = createHostWechatAuthorizationDelivery({
      currentStream: () => stream,
      owner: () => owner,
      boundaryPending: () => false,
      openExternal: async url => { opened.push(url); },
    });
    const win = new FakeContents();
    const doc = new AbortController();
    const event = { sender: win, senderFrame: win.mainFrame };
    const document = { id: 'doc-race', signal: doc.signal };

    await delivery.invokeAuthorize(event, document, async () => ({ started: true as const }));
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'waiting_confirmation' } }, owner);
    expect(delivery.size()).toBe(1);

    let resolveCancel!: (value: { ok: true }) => void;
    const cancelPromise = delivery.invokeCancel(
      event,
      document,
      () => new Promise<{ ok: true }>(resolve => { resolveCancel = resolve; }),
    );
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'disconnected' } }, owner);
    expect(delivery.size()).toBe(0);

    await delivery.invokeAuthorize(event, document, async () => ({ started: true as const }));
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'authorizing' } }, owner);
    expect(delivery.size()).toBe(1);

    resolveCancel({ ok: true });
    await expect(cancelPromise).resolves.toEqual({ ok: true });
    expect(delivery.size()).toBe(1);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: stream.id,
      document: document.id,
      value: { url: 'https://ilinkai.weixin.qq.com/qr/after-late-cancel', attemptId: 'attempt-new', refreshed: false },
    }, owner)).toBe(true);
    expect(opened).toEqual(['https://ilinkai.weixin.qq.com/qr/after-late-cancel']);

    let resolveReconnectingCancel!: (value: { ok: true }) => void;
    const reconnectingCancel = delivery.invokeCancel(
      event,
      document,
      () => new Promise<{ ok: true }>(resolve => { resolveReconnectingCancel = resolve; }),
    );
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'reconnecting' } }, owner);
    expect(delivery.size()).toBe(1);

    await delivery.invokeAuthorize(event, document, async () => ({ started: true as const }));
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'authorizing' } }, owner);
    resolveReconnectingCancel({ ok: true });
    await expect(reconnectingCancel).resolves.toEqual({ ok: true });
    expect(delivery.size()).toBe(1);
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: stream.id,
      document: document.id,
      value: { url: 'https://ilinkai.weixin.qq.com/qr/after-reconnecting-cancel', attemptId: 'attempt-reused', refreshed: false },
    }, owner)).toBe(true);
    expect(opened).toEqual([
      'https://ilinkai.weixin.qq.com/qr/after-late-cancel',
      'https://ilinkai.weixin.qq.com/qr/after-reconnecting-cancel',
    ]);

    let resolveDelayedAuth!: (value: { started: true }) => void;
    const delayedAuth = delivery.invokeAuthorize(
      event,
      document,
      () => new Promise<{ started: true }>(resolve => { resolveDelayedAuth = resolve; }),
    );
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'disconnected' } }, owner);
    expect(delivery.size()).toBe(1);
    resolveDelayedAuth({ started: true });
    await expect(delayedAuth).resolves.toEqual({ started: true });
    expect(delivery.receive(WECHAT_AUTHORIZATION_PUSH_CHANNEL, {
      streamId: stream.id,
      document: document.id,
      value: { url: 'https://ilinkai.weixin.qq.com/qr/after-stale-disconnected', attemptId: 'attempt-stale-disc', refreshed: false },
    }, owner)).toBe(true);
    expect(opened.at(-1)).toBe('https://ilinkai.weixin.qq.com/qr/after-stale-disconnected');

    let resolveCancelBeforeReject!: (value: { ok: true }) => void;
    const cancelBeforeReject = delivery.invokeCancel(
      event,
      document,
      () => new Promise<{ ok: true }>(resolve => { resolveCancelBeforeReject = resolve; }),
    );
    delivery.observeState({ streamId: stream.id, document: document.id, value: { phase: 'reconnecting' } }, owner);
    let rejectReplacement!: (error: Error) => void;
    const rejectedReplacement = delivery.invokeAuthorize(
      event,
      document,
      () => new Promise<{ started: true }>((_resolve, reject) => { rejectReplacement = reject; }),
    );
    resolveCancelBeforeReject({ ok: true });
    await expect(cancelBeforeReject).resolves.toEqual({ ok: true });
    expect(delivery.size()).toBe(1);
    rejectReplacement(new Error('[PRECONDITION_FAILED] WECHAT_DISABLED_BY_POLICY'));
    await expect(rejectedReplacement).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(delivery.size()).toBe(0);

    streamAbort.abort();
    delivery.close();
  });
});
