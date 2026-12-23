import { describe, expect, it } from 'vitest';
import {
  createFeishuRegistrationPushDelivery,
  isDocumentScopedImPushChannel,
  type DocumentScopedImPushStream,
} from '../feishuRegistrationPushDelivery.js';

function makeStream(id: string): { stream: DocumentScopedImPushStream; abort: AbortController } {
  const abort = new AbortController();
  return { stream: { id, signal: abort.signal }, abort };
}

function makeTarget() {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let destroyed = false;
  let frameDestroyed = false;
  let detached = false;
  let page = 1;
  let onGone: (() => void) | undefined;
  const frame = {
    get detached() { return detached; },
    isDestroyed: () => frameDestroyed,
    send(channel: string, payload: unknown) { sent.push({ channel, payload }); },
  };
  const contents = {
    isDestroyed: () => destroyed,
    mainFrame: frame,
  };
  return {
    sent,
    contents,
    frame,
    target: {
      contents,
      frame,
      pageGeneration: () => page,
      watchGone(cb: () => void) {
        onGone = cb;
        return () => { if (onGone === cb) onGone = undefined; };
      },
    },
    navigate() { page += 1; },
    destroy() { destroyed = true; onGone?.(); },
    detach() { detached = true; },
    destroyFrame() { frameDestroyed = true; },
  };
}

describe('feishuRegistrationPushDelivery', () => {
  it('recognizes only document-scoped Feishu registration push channel', () => {
    expect(isDocumentScopedImPushChannel('feishuBot:registration-status')).toBe(true);
    expect(isDocumentScopedImPushChannel('wecomBot:registration-status')).toBe(false);
    expect(isDocumentScopedImPushChannel('dingtalkBot:status-change')).toBe(false);
    expect(isDocumentScopedImPushChannel('wechatBot:state-changed')).toBe(false);
  });

  it('delivers only to originating document, owner, stream, and live frame', () => {
    let owner: { dataOwnerId: string | null; ownerGeneration: number } | null = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    let boundaryPending = false;
    let trusted = true;
    const s1 = makeStream('stream-1');
    const s2 = makeStream('stream-2');
    let currentStream: DocumentScopedImPushStream | undefined = s1.stream;
    const delivery = createFeishuRegistrationPushDelivery({
      currentStream: () => currentStream,
      owner: () => owner,
      boundaryPending: () => boundaryPending,
      isTrustedWindow: () => trusted,
    });

    const winA = makeTarget();
    const winB = makeTarget();
    const regA = delivery.register(s1.stream, 'doc-a', owner, winA.target);
    expect(regA).not.toBeNull();
    expect(delivery.size()).toBe(1);

    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-a', value: { status: 'pending', runId: 1 } }, owner)).toBe(true);
    expect(winA.sent).toEqual([{ channel: 'feishuBot:registration-status', payload: { status: 'pending', runId: 1 } }]);
    expect(winB.sent).toEqual([]);

    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-2', document: 'doc-a', value: { status: 'pending', runId: 2 } }, owner)).toBe(false);
    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-b', value: { status: 'pending', runId: 3 } }, owner)).toBe(false);
    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-a', value: { status: 'pending', runId: 4 } }, { dataOwnerId: 'owner-2', ownerGeneration: 1 })).toBe(false);

    boundaryPending = true;
    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-a', value: { status: 'pending', runId: 5 } }, owner)).toBe(false);
    boundaryPending = false;

    trusted = false;
    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-a', value: { status: 'pending', runId: 6 } }, owner)).toBe(false);
    expect(delivery.size()).toBe(0);

    trusted = true;
    currentStream = s2.stream;
    expect(delivery.register(s1.stream, 'doc-a', owner, winA.target)).toBeNull();
    s2.abort.abort();
    expect(delivery.register(s2.stream, 'doc-a', owner, winA.target)).toBeNull();
    owner = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
    delivery.close();
  });

  it('reuses registration idempotently only for the same live window, frame, owner, and page', () => {
    const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const s1 = makeStream('stream-1');
    const delivery = createFeishuRegistrationPushDelivery({
      currentStream: () => s1.stream,
      owner: () => owner,
      boundaryPending: () => false,
    });
    const winA = makeTarget();
    const winB = makeTarget();
    const first = delivery.register(s1.stream, 'doc-a', owner, winA.target);
    const second = delivery.register(s1.stream, 'doc-a', owner, winA.target);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(delivery.register(s1.stream, 'doc-a', owner, winB.target)).toBeNull();
    winA.navigate();
    expect(delivery.register(s1.stream, 'doc-a', owner, winA.target)).toBeNull();
    expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-a', value: { status: 'success', runId: 1 } }, owner)).toBe(false);
    expect(delivery.size()).toBe(0);
  });

  it('registers before invokeBegin, rolls back on new failure, and enforces trusted main frame', async () => {
    const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const s1 = makeStream('stream-1');
    let trusted = true;
    const delivery = createFeishuRegistrationPushDelivery({
      currentStream: () => s1.stream,
      owner: () => owner,
      boundaryPending: () => false,
      isTrustedWindow: () => trusted,
    });
    const win = makeTarget();
    const doc = new AbortController();

    await expect(delivery.invokeBegin(
      { sender: win.contents, senderFrame: win.frame },
      { id: 'doc-fail', signal: doc.signal },
      async () => { throw new Error('begin failed'); },
    )).rejects.toThrow('begin failed');
    expect(delivery.size()).toBe(0);

    const result = await delivery.invokeBegin(
      { sender: win.contents, senderFrame: win.frame },
      { id: 'doc-live', signal: doc.signal },
      async () => {
        expect(delivery.receive('feishuBot:registration-status', { streamId: 'stream-1', document: 'doc-live', value: { status: 'pending', runId: 7 } }, owner)).toBe(true);
        return { ok: true, runId: 7 };
      },
    );
    expect(result).toEqual({ ok: true, runId: 7 });
    expect(delivery.size()).toBe(1);
    expect(win.sent).toEqual([{ channel: 'feishuBot:registration-status', payload: { status: 'pending', runId: 7 } }]);

    await expect(delivery.invokeBegin(
      { sender: win.contents, senderFrame: win.frame },
      { id: 'doc-live', signal: doc.signal },
      async () => { throw new Error('re-entry rejected'); },
    )).rejects.toThrow('re-entry rejected');
    expect(delivery.size()).toBe(1);

    const subframe = { detached: false, isDestroyed: () => false, send() {} };
    await expect(delivery.invokeBegin(
      { sender: win.contents, senderFrame: subframe },
      { id: 'doc-sub', signal: doc.signal },
      async () => ({ ok: true }),
    )).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    trusted = false;
    await expect(delivery.invokeBegin(
      { sender: win.contents, senderFrame: win.frame },
      { id: 'doc-untrusted', signal: doc.signal },
      async () => ({ ok: true }),
    )).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    doc.abort();
    expect(delivery.size()).toBe(0);
  });
});
