import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DeviceLinkError, type DeviceLinkErrorCode } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, MakerDeps, UserMessage } from '@cindy/maker-core';
import { DEFAULT_REMOTE_AGENT_LIMITS } from '../../../shared/remoteAgentLimits.js';
import { remoteAgentInvoker } from '../controller/runClient.js';
import { startRemoteAgentSession } from '../controller/startRemote.js';
import { createRemoteAgentHost } from '../host/runHost.js';

export type RemoteCut = 'before-write' | 'after-write' | 'manual';
export type RemoteAnswer = 'accept' | 'silent' | 'reject' | 'too-old';
export type RemoteRoute = 'direct' | 'shared' | 'host' | 'daemon-maybe-written' | 'daemon-no-evidence';

const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLogger; } };

function eventQueue() {
  const items: AgentEvent[] = [];
  let wake = () => {};
  let ended = false;
  return {
    push(event: AgentEvent) { items.push(event); wake(); },
    end() { ended = true; wake(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) yield items.shift()!;
        else if (ended) return;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    },
  };
}

export function createDisconnectingRemote({ root, peer, cut, lossCode, answer: firstAnswer = 'accept', route = 'direct' }: {
  root: string; peer: string; cut: RemoteCut; lossCode: DeviceLinkErrorCode; answer?: RemoteAnswer; route?: RemoteRoute;
}) {
  const executed: string[] = [];
  let received = 0;
  let native = 0;
  let stops = 0;
  let finish = () => {};
  let say = (_text: string) => {};
  let handle: AgentSessionHandle | undefined;
  const startHost = () => createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const,
    readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS,
    isAgentAvailable: () => true,
    isControllerAuthorized: () => true,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: path.join(root, 'remote-runs'),
    startHosted: async input => {
      const events = eventQueue();
      let running = false;
      let interrupt = () => {};
      const complete = () => { running = false; events.push({ type: 'done', data: {}, source: input.kind }); };
      return {
        id: input.options.resumeSessionId ?? `0199ae4e-d6b0-7755-a755-66754cd7a84${native++}`,
        agentKind: input.kind, model: input.options.model,
        async send(message: UserMessage) {
          executed.push(JSON.stringify(message.content));
          if (executed.length > 1) { setTimeout(complete, 0); return; }
          if (firstAnswer === 'reject') throw new Error('invalid request: fixture');
          running = true;
          finish = complete;
          say = text => events.push({ type: 'text', data: { text }, source: input.kind });
          if (firstAnswer === 'silent') await new Promise<void>((_resolve, reject) => { interrupt = () => reject(new Error('interrupted')); });
        },
        async steer() {}, async abort() { stops += 1; running = false; interrupt(); }, async close() { stops += 1; events.end(); },
        events: () => events,
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {}, isTurnRunning: () => running,
      } as unknown as AgentSessionHandle;
    },
  });
  let host = startHost();
  let online = true;
  let cutDone = false;
  const waiting = new Set<(error: Error) => void>();
  const lost = (inFlight: boolean) => route === 'shared' && inFlight
    ? Object.assign(new Error('shared provider connection changed'), { code: 'PROVIDER_SHARE_OUTBOUND_UNAVAILABLE' })
    : Object.assign(
      new DeviceLinkError(lossCode, lossCode === 'NOT_CONNECTED' ? 'relay connection lost' : `Agent-Net session ${lossCode}`),
      { inFlight });
  const disconnect = () => {
    online = false;
    for (const reject of waiting) reject(lost(true));
    waiting.clear();
  };
  const copy = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
  const invoke = remoteAgentInvoker(peer, async (_peer, _channel, args, options) => {
    if (!online) throw lost(false);
    options?.preSend?.();
    options?.beforeDispatch?.();
    const request = args[0] as { op: string; method?: string };
    const send = request.op === 'call' && request.method === 'send';
    const first = send && !cutDone && cut !== 'manual';
    if (first) cutDone = true;
    if (first && cut === 'before-write') { disconnect(); throw lost(false); }
    if (send) received += 1;
    if (route === 'direct' || route === 'shared') options?.onRequestWritten?.();
    if (route === 'host' || route === 'daemon-maybe-written') options?.onWriteUncertain?.(true);
    if (send && firstAnswer === 'too-old') {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'maker:remote-agent:v1' not allowed" } };
    }
    const reply = Promise.resolve(host.handle('controller-device', copy(request)));
    if (first) { await reply; disconnect(); throw lost(true); }
    const result = await new Promise((resolve, reject) => {
      waiting.add(reject);
      reply.then(resolve, reject).finally(() => waiting.delete(reject));
    });
    return { ok: true, result: copy(result) };
  });
  const startDeviceAgentSession: NonNullable<MakerDeps['startDeviceAgentSession']> = async ({ agentKind, options }) => {
    handle = await startRemoteAgentSession(agentKind, options, {
      invoke, rgPath: 'rg', newId: randomUUID, log: silentLogger,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [], isGitRepo: async () => false,
    } as unknown as Parameters<typeof startRemoteAgentSession>[2]);
    return handle;
  };
  return {
    startDeviceAgentSession,
    received: () => received,
    executed,
    isOnline: () => online,
    disconnect,
    reconnect() { online = true; },
    restart() { host.dispose(); host = startHost(); },
    finish: () => finish(),
    say: (text: string) => say(text),
    stops: () => stops,
    revoke: () => handle!.close({ reason: 'account-boundary', sharedAccessEnd: 'shared-permission-changed' } as never),
    dispose: () => host.dispose(),
  };
}
