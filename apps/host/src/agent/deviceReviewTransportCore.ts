import { AsyncLocalStorage } from 'node:async_hooks';
import type { PeerLinks } from '@cindy/agent-net';
import { GIT_REVIEW_REMOTE_OP_CHANNEL, parseInvokeTransferOptions, parseSharedTaskPeer,
  type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import type { createRemoteControlAccess } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { parseSessionId } from '../../../desktop/src/main/git-review/readCore.js';
import { isGitReviewReadOp, type GitReviewRemoteOpArgs,
  type GitReviewRemoteOpResult } from '../../../desktop/src/main/git-review/reviewWriteCommandsCore.js';
import { captureDeviceReview, captureReviewController, denyDeviceRead,
  type DeviceReviewAuthority, type DeviceReviewSource } from './deviceGitReviewCore.js';

type Transport = Pick<PeerLinks, 'onFrame' | 'sendInvokeResult' | 'onInboundPeerReleased'>;
type Request = {
  peer: string;
  id: string;
  input: GitReviewRemoteOpArgs;
  target: ReturnType<typeof captureDeviceReview>;
  signal: AbortSignal;
  assertInvocation(): void;
  registerReplyCheck(check: () => boolean): void;
};
type Entry = {
  request: Request;
  claimed: boolean;
  valid(): boolean;
  cancel(): void;
  done(): void;
};
const denied: InvokeResultPayload = {
  ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Git review access expired' },
};

export type ReviewAccess = DeviceReviewAuthority & {
  access: DeviceReviewAuthority['access'] & Pick<ReturnType<typeof createRemoteControlAccess>, 'onRemoteControlAccessChanged'>;
};

export function deviceReviewTransport<T extends Transport>(
  client: T, ports: ReviewAccess, resolve: () => DeviceReviewSource,
  read: (request: Request) => Promise<GitReviewRemoteOpResult>,
) {
  const incoming = new AsyncLocalStorage<{ peer: string; id: string; entry?: Entry }>();
  const links = new Map<string, object>();
  const pending = new Map<string, Entry>();
  const receipts = new WeakMap<object, Entry>();
  const key = (peer: string, id: string) => JSON.stringify([peer, id]);
  let closed = false;

  function open(peer: string, id: string, input: GitReviewRemoteOpArgs): Entry {
    const k = key(peer, id);
    if (closed || pending.size >= 128 || pending.has(k) || !isGitReviewReadOp(input?.op)) denyDeviceRead();
    const controller = captureReviewController(ports, peer, input);
    const abort = new AbortController();
    const { signal } = abort;
    const sessionId = parseSessionId(input.payload);
    if (!sessionId.trim() || sessionId.length > 256) denyDeviceRead();
    const target = captureDeviceReview(resolve(), controller.assertCurrent, signal, sessionId);
    const link = links.get(peer) ?? {};
    links.set(peer, link);
    const deadline = performance.now() + 60_000;
    const checks: (() => boolean)[] = [];
    const entry: Entry = {
      request: {
        peer, id, input, target, signal, assertInvocation: controller.assertInvocation,
        registerReplyCheck: check => checks.push(check),
      },
      claimed: false,
      valid() {
        if (closed || signal.aborted || links.get(peer) !== link || performance.now() >= deadline) return false;
        try {
          target.check();
          if (checks.every(check => check())) return true;
        } catch { entry.cancel(); return false; }
        entry.cancel();
        return false;
      },
      done() {
        clearTimeout(timer);
        if (pending.get(k) === entry) pending.delete(k);
      },
      cancel() {
        abort.abort();
        entry.done();
      },
    };
    const timer = setTimeout(entry.cancel, 60_000);
    timer.unref();
    pending.set(k, entry);
    return entry;
  }

  const retire = (peer: string) => {
    links.delete(peer);
    for (const entry of pending.values()) if (entry.request.peer === peer) entry.cancel();
  };
  const onFrame: Transport['onFrame'] = receive => {
    const offRelease = client.onInboundPeerReleased(retire);
    const offAccess = ports.access.onRemoteControlAccessChanged(scope => {
      for (const peer of links.keys()) {
        if (scope === 'all' || peer === scope.deviceId || parseSharedTaskPeer(peer)?.deviceId === scope.deviceId) retire(peer);
      }
    });
    const off = client.onFrame(env => {
      const { src: peer, id } = env;
      if (peer && env.kind === 'link-close') retire(peer);
      if (!peer || !id || env.kind !== 'invoke') return receive(env);
      const payload = env.payload as InvokePayload | undefined;
      if (payload?.transfer) {
        for (const old of parseInvokeTransferOptions(payload.transfer)?.retired ?? []) {
          if (old !== id) pending.get(key(peer, old))?.cancel();
        }
      }
      if (payload?.channel !== GIT_REVIEW_REMOTE_OP_CHANNEL) return receive(env);
      let entry: Entry | undefined;
      if (!env.providerShare && (!env.sharedTask || parseSharedTaskPeer(peer)) &&
          Array.isArray(payload.args) && payload.args.length === 1) {
        try { entry = open(peer, id, payload.args[0] as GitReviewRemoteOpArgs); }
        catch { entry = undefined; }
      }
      return incoming.run({ peer, id, entry }, () => receive(env));
    });
    return () => {
      closed = true;
      links.clear();
      for (const entry of pending.values()) entry.cancel();
      off();
      offAccess();
      offRelease();
    };
  };

  const sendInvokeResult: Transport['sendInvokeResult'] = (peer, id, payload, guard, legacy) => {
    const frame = incoming.getStore();
    const same = frame?.peer === peer && frame.id === id;
    const receipt = payload.ok && typeof payload.result === 'object' && payload.result !== null
      ? receipts.get(payload.result) : undefined;
    if (!receipt && !same) return client.sendInvokeResult(peer, id, payload, guard, legacy);
    if (same && !frame.entry?.claimed) frame.entry?.cancel();
    if (!payload.ok) return client.sendInvokeResult(peer, id, payload, guard, legacy);
    const isAuthorized = () => !!receipt && receipt.request.peer === peer && receipt.request.id === id &&
      receipt.valid() && (!guard || ('isAuthorized' in guard ? guard.isAuthorized() : !guard.authorizeSend || guard.authorizeSend()));
    if (!isAuthorized()) return client.sendInvokeResult(peer, id, denied, undefined, legacy);
    return client.sendInvokeResult(peer, id, payload, { isAuthorized, revokedPayload: denied }, legacy);
  };
  const transport = new Proxy(client, {
    get(target, prop) {
      if (prop === 'onFrame') return onFrame;
      if (prop === 'sendInvokeResult') return sendInvokeResult;
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  async function invoke(args: unknown[]) {
    const entry = incoming.getStore()?.entry;
    if (!entry || entry.claimed || args.length !== 1 || args[0] !== entry.request.input) denyDeviceRead();
    entry.claimed = true;
    try {
      const origin = getDeviceLinkInvokeContext();
      entry.request.assertInvocation();
      entry.request.target.before();
      const result = await read(entry.request);
      if (getDeviceLinkInvokeContext() !== origin || !entry.valid()) denyDeviceRead();
      receipts.set(result, entry);
      return result;
    } catch (error) {
      if (!entry.valid()) denyDeviceRead();
      throw error;
    } finally {
      entry.done();
    }
  }
  return { transport, invoke };
}
