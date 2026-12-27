import { describe, expect, it } from 'vitest';
import {
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_ENTRIES,
  findHostIpcEntry,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, type HostIpcOwnerView } from '../../host-ipc-proxy.js';
import { localAgentRegistration, relayLocalAgentConfirmations } from '../attachedCore.js';

describe('attached local agent confirmation relay', () => {
  it.each(['missing', 'mismatched', 'compatible'])('selects the confirmation channel for a %s v2 contract', async state => {
    const v2 = findHostIpcEntry('local-agent:confirmation:answer:v2')!;
    const compatible = state === 'compatible';
    const legacy = findHostIpcEntry('local-agent:confirmation:answer')!;
    const offered = new Map(
      HOST_IPC_ENTRIES.filter((entry) =>
        entry.channel.startsWith('local-agent:') && entry.channel !== 'local-agent:confirmation:answer:v2')
        .map((entry) => [entry.channel, hostIpcFingerprint(entry)]),
    );
    if (state !== 'missing') offered.set(v2.channel, compatible ? hostIpcFingerprint(v2) : hostIpcFingerprint(legacy));
    const owner: HostIpcOwnerView = { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true };
    let alive = true;
    const calls: Array<{ headers: Record<string, string>; body: { args: unknown[] } }> = [];
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const fetch = async (url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal }) => {
      const path = new URL(url).pathname;
      if (path === '/control/attachment') return reply(200, { protocol: 1, instanceId: 'host-a', ready: true });
      if (path === '/control/ipc-manifest') {
        return reply(200, {
          protocol: 1,
          instanceId: 'host-a',
          entries: [...offered].map(([channel, fingerprint]) => ({ channel, fingerprint })),
        });
      }
      if (path === '/api/auth/state') return reply(200, owner);
      const body = JSON.parse(init.body) as { args?: unknown[]; operation?: string };
      if (body.operation) {
        return reply(200, { ok: true, result: body.operation === 'open' ? 'document-ticket' : {} });
      }
      const call = { headers: init.headers, body: { args: body.args ?? [] } };
      calls.push(call);
      const [command] = call.body.args;
      if (command && typeof command === 'object' && 'wait' in command) {
        return reply(200, {
          ok: true,
          result: {
            ticket: 'ticket-1',
            title: '连接本机应用',
            message: '允许使用 Cindy？',
            detail: '详情',
            confirmText: '永久授权',
            ...(compatible ? { tertiaryText: '仅本次' } : {}),
            cancelText: '拒绝授权',
          },
        });
      }
      alive = false;
      return reply(200, { ok: true, result: true });
    };
    const controller = new AbortController();
    const stream = { id: 'stream', instance: 'host-a', owner, signal: controller.signal };
    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok',
      instanceId: 'host-a',
      fetch: fetch as unknown as typeof globalThis.fetch,
      readOwner: () => owner,
      applyAuthState() {},
      modelConnection: () => stream,
    });
    const registration = localAgentRegistration(HOST_IPC_ENTRIES, true);
    const prompts: unknown[] = [];
    await relayLocalAgentConfirmations(proxy, registration.control!, { id: 'window', signal: controller.signal }, {
      current: () => alive,
      changed: () => {},
      confirm: async (copy, _signal, register) => {
        prompts.push(copy);
        register?.(() => alive);
        return compatible ? { decision: 'once' as const } : true;
      },
    });
    expect(prompts).toHaveLength(1);
    if (compatible) expect(prompts[0]).toHaveProperty('tertiaryText', '仅本次');
    else expect(prompts[0]).not.toHaveProperty('tertiaryText');
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.headers[HOST_IPC_CONTRACT_HEADER] === hostIpcFingerprint(compatible ? v2 : legacy))).toBe(true);
    expect(calls[1].body.args).toEqual([compatible ? { ticket: 'ticket-1', decision: 'once' } : { ticket: 'ticket-1', accepted: true }]);
  });
});
