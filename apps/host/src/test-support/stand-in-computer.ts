import fs from 'node:fs';
import path from 'node:path';
import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle } from '@cindy/maker-core';
import { createRemoteAgentHost, type HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.ts';
import type { createHostDeviceLink } from '../device-link.ts';

type Link = ReturnType<typeof createHostDeviceLink>;

export const STAND_IN_COMPUTER = 'mini';
export const STAND_IN_MEMBER = {
  key: 'device:mini:anthropic-1a2b3c4d', kind: 'device', agentDeviceId: STAND_IN_COMPUTER, providerId: 'anthropic-1a2b3c4d',
  limit: 4, weight: 1, paused: false,
};
export const THIS_COMPUTER = 'this-computer';
export const standInOffline = (log: string) => log + '.offline';

export function hostedAgent(input: Pick<HostedStartInput, 'hostSessionId' | 'kind'> & { options: { model: string } }, record: (text: string) => void): AgentSessionHandle {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null, ended = false;
  const push = (event?: AgentEvent) => { if (event) items.push(event); else ended = true; wake?.(); wake = null; };
  async function* events() {
    for (;;) {
      if (items.length) yield items.shift()!;
      else if (ended) return;
      else await new Promise<void>(resolve => { wake = resolve; });
    }
  }
  return {
    id: input.hostSessionId, agentKind: input.kind, model: input.options.model,
    async send(message: { content: unknown }) {
      record(typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
      push({ type: 'text', data: { text: 'ok', isFinal: true }, source: input.kind });
      push({ type: 'done', data: {}, source: input.kind });
    },
    async steer() {}, async abort() {}, async close() { push(); },
    events, getUsageSnapshot: () => ({ tokenUsage: 1, contextTokens: 2, contextWindow: 200_000, costUsd: 0 }),
    setInteractionResolver() {}, isTurnRunning: () => false, async setPermissionMode() {}, async setModel() {},
  } as unknown as AgentSessionHandle;
}

export function withStandInComputer(link: Link, options: { log: string; model: string; runsRoot: string }): Link {
  const note = (kind: string, seen: object) => fs.appendFileSync(options.log, JSON.stringify({ kind, host: STAND_IN_COMPUTER, ...seen }) + '\n');
  const remote = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const, isAgentAvailable: () => true,
    startHosted: async input => hostedAgent(input, text => note('answered', { text })),
    async fastPolicy(_controller, { group, revision, allowFast }) {
      note('fast', { group, allowFast });
      return { revision, allowFast };
    },
    isControllerAuthorized: controller => controller === THIS_COMPUTER,
    captureOwner: () => 'stand-in-owner', isOwnerCurrent: () => true, runsRoot: path.join(options.runsRoot, 'runs'),
  });
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
  const usage = { updatedAt: Date.now(), fiveHour: { utilization: 10, resetsAt: 1_900_000_000 }, sevenDay: { utilization: 10, resetsAt: 1_900_500_000 },
    scoped: [], rateLimitStatus: 'allowed', representativeClaim: null };
  const provider = { id: STAND_IN_MEMBER.providerId, name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' }, agents: ['claude-code'],
    connected: true, remoteInvocationEnabled: true, routing: { 'claude-code': {} },
    models: { 'claude-code': [{ id: options.model, name: 'Stand-in', contextWindow: 200_000, efforts: [], defaultEffort: null }] } };
  const only = (peer: string) => {
    if (peer !== STAND_IN_COMPUTER || fs.existsSync(standInOffline(options.log))) throw new Error('[DEVICE_LINK_NOT_CONNECTED] unknown computer');
  };
  const stand = {
    getSelfDeviceId: () => THIS_COMPUTER,
    getKnownDeviceName: () => 'Mini',
    captureRemoteAgentAccess(peer: string) {
      const check = () => only(peer);
      return Object.assign(check, { assertDeliveryCurrent: check });
    },
    async invokeRemoteAgent(peer: string, _channel: string, args: unknown[], guards?: { beforeDispatch?(): void }) {
      only(peer);
      guards?.beforeDispatch?.();
      return { ok: true as const, result: plain(await remote.handle(THIS_COMPUTER, plain(args[0]))) };
    },
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], check?: () => void) {
      only(peer);
      check?.();
      if (channel === REMOTE_AGENT_CHANNEL) return { ok: true, result: plain(await remote.handle(THIS_COMPUTER, plain(args[0]))) };
      if (channel === 'maker:provider:list') return { ok: true, result: { providers: [provider] } };
      if (channel === 'maker:usage:claude-subscription' && args[0] === provider.id) return { ok: true, result: { providerId: provider.id, ...usage } };
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not offered' } };
    },
    async listAccountDevices() {
      return { devices: [{ deviceId: STAND_IN_COMPUTER, name: 'Mini', platform: 'darwin', appVersion: '9.9.9', lastSeenAt: new Date().toISOString(),
        online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }] };
    },
    getRemoteLinkCloseEpoch: () => 0,
    onRemoteLinkClosed: () => () => {},
    onRemotePushChannel: () => () => {},
  };
  return new Proxy(link, { get: (target, key) => key in stand ? stand[key as keyof typeof stand] : Reflect.get(target, key) });
}
