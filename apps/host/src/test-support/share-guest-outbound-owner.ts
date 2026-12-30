import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { ShareOutboundReply, ShareOutboundSendOptions, ShareOutboundStart } from '../agent/wave4/providerShareGuestOutboundCore.js';

export type OutboundOp = { op: string; method?: string; runId?: string; callId?: string };

export function outboundPayload(sessionId: string) {
  return {
    sessionId, virtualWorkspace: true, options: { model: 'claude-opus' },
    workspace: { workingDir: '/Users/guest/proj', platform: 'darwin', shell: 'zsh' },
    projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
  };
}

export async function waitFor(read: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  while (!read()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export function shareOutboundOwner(t: TestContext, controller: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-outbound-')));
  const state = {
    grant: true, sends: [] as UserMessage[], aborts: 0, starts: 0,
    emit: null as ((event: AgentEvent) => void) | null,
    beforeWrite: async (_request: OutboundOp) => {}, beforeReply: async (_request: OutboundOp) => {},
    writes: [] as OutboundOp[],
  };
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true,
    async startHosted(input) {
      state.starts++;
      const queue: AgentEvent[] = [];
      let wake: (() => void) | null = null;
      state.emit = event => { queue.push(event); wake?.(); };
      const handle: AgentSessionHandle = {
        id: 'native-' + input.hostSessionId, agentKind: input.kind, model: input.options.model,
        async send(message) { state.sends.push(message); },
        async steer() {},
        async abort() { state.aborts++; },
        async close() {},
        async setVendorOptions() {}, async setExtraDirs() {}, async setWritableDirs() {},
        events: () => ({
          [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
            next: async () => {
              while (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
              return { value: queue.shift()!, done: false };
            },
          }),
        }),
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
      };
      return handle;
    },
    isControllerAuthorized: id => id === controller && state.grant,
    controllerTrust: () => 'guest',
    providerAccess: { resolve: async () => state.grant ? 'shared-provider' : null, isAllowed: () => state.grant },
    bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: ['claude-opus'], release: () => {} }),
    captureOwner: () => 'owner', isOwnerCurrent: () => true,
    runsRoot: path.join(root, 'runs'),
  });
  t.after(async () => {
    await host.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function send(args: unknown[], options: ShareOutboundSendOptions): Promise<ShareOutboundReply> {
    const request = args[0] as OutboundOp;
    options.beforeDispatch();
    await state.beforeWrite(request);
    options.cancelBeforeWrite.throwIfAborted();
    options.preSend();
    state.writes.push(request);
    options.onRequestWritten();
    let reply: ShareOutboundReply;
    try {
      reply = { ok: true, result: await host.handle(controller, request) };
    } catch (error) {
      const message = (error as Error).message;
      reply = { ok: false, error: { code: /\[([A-Z_]+)\]/.exec(message)?.[1] ?? 'REMOTE_AGENT_ERROR', message } };
    }
    await state.beforeReply(request);
    return reply;
  }
  const seen = { events: [] as unknown[], closed: [] as string[] };
  const input = (shareId: string, sessionId = 'guest-session'): ShareOutboundStart => ({
    shareId, sessionId, agentKind: 'claude-code', payload: outboundPayload(sessionId),
    handlers: {
      onEvent: event => { seen.events.push(event); },
      onState() {}, onWs() {},
      onRequest: async () => ({ ok: false, error: { code: 'UNSUPPORTED', message: 'no reverse requests' } }) as never,
      onClosed: reason => { seen.closed.push(reason); },
    },
  });
  const count = (op: string, method?: string) => state.writes.filter(w => w.op === op && w.method === method).length;
  return { host, state, send, seen, input, count };
}
