// Production entry / gap: the authenticated Messages proxy must bind requests to the task's
// exact model, retry only before delivering a response, preserve SSE usage and cancel just
// the affected request. The generic host-model proxy does not cover these enterprise rules.
// Basis: plugin-security-and-authoring §4 and the enterprise BYOK model relay author contract.
// Tier: integration, real loopback socket and controllable upstream transport.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AcpConnectionClosedError, AgentStartupStoppedError, type AgentEvent, type Logger } from '@cindy/maker-core';
import { modelGroupFailureScope } from '../../maker-ipc/botCandidateRecovery.js';
import { isInterruptedTurnError } from '../../maker-ipc/interruptedTurnAutoResume.js';
import { classifyNetworkRecoveryReason } from '../../maker-ipc/networkRecoveryAutoResume.js';
import { buildAcpAgentCore } from '../acpHostCore.js';
import type { NodeWorkerProcess } from '../../cindy-brain/nodeRuntimeBroker.js';
import { describe, expect, it, vi } from 'vitest';
import { openByokModelRelay } from '../byokModelRelay.js';

type Ports = Parameters<typeof openByokModelRelay>[0];
type Handle = Awaited<ReturnType<typeof openByokModelRelay>>;
const model = 'example/chat';
const upstreamKey = 'invalid-fixture-key';

function fixture(outboundFetch: Ports['outboundFetch'], revokeAtListen = false) {
  const state = { current: true, upstreamReady: true, changed: () => {} };
  const recordUsage = vi.fn();
  const open = () => openByokModelRelay({
    metadata: { modelId: model, protocol: 'anthropic-messages', contextWindow: 10000 },
    current: () => state.current,
    resolveUpstream: () => state.upstreamReady ? { url: 'https://example.invalid/v1/messages', key: upstreamKey } : null,
    outboundFetch,
    beginUsage: () => recordUsage,
    watchAuthority: fn => { if (revokeAtListen) state.current = false; state.changed = fn; return () => { state.changed = () => {}; }; },
  });
  return { open, state, recordUsage };
}

function request(proxy: Handle, { selected = model, useToken = true, signal, pathname = '/v1/messages' }: {
  selected?: string; useToken?: boolean; signal?: AbortSignal; pathname?: string;
} = {}) {
  return fetch(`${proxy.url}${pathname}`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', ...(useToken ? { authorization: `Bearer ${proxy.token}` } : {}) },
    body: JSON.stringify({ model: selected, messages: [] }),
  });
}

describe('enterprise Messages relay over loopback', () => {
  it('refuses a caller who only knows the port and a valid credential used for a different model', async () => {
    const send = vi.fn<Ports['outboundFetch']>();
    const proxy = await fixture(send).open();
    try {
      const anonymous = await request(proxy, { useToken: false });
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ type: 'error', error: {
        type: 'authentication_error', code: 'byok_relay_auth_required',
        message: 'Enterprise BYOK model relay authentication failed.',
      } });
      const wrongPath = await request(proxy, { pathname: '/v1/responses' });
      expect(wrongPath.status).toBe(403);
      expect(await wrongPath.json()).toMatchObject({ type: 'error', error: {
        type: 'permission_error', code: 'byok_relay_invalid_target',
        message: 'The enterprise BYOK model relay accepts only local Anthropic Messages requests.',
      } });
      const wrongModel = await request(proxy, { selected: 'other/model' });
      expect(wrongModel.status).toBe(403);
      expect(await wrongModel.json()).toMatchObject({ type: 'error', error: { type: 'permission_error' } });
      expect(send).not.toHaveBeenCalled();
    } finally { await proxy.close(); }
  });

  // A wrapper must stop retrying only a confirmed lost grant. Exercise all three
  // boundaries via the real HTTP listener, without an actual upstream request.
  it.each(['admission', 'missing upstream', 'failed dispatch'] as const)(
    'returns a stable revocation code on %s',
    async (boundary) => {
      let loseAuthority: () => void;
      const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => {
        loseAuthority();
        throw new Error('fixture dispatch interrupted');
      });
      const { open, state } = fixture(send);
      loseAuthority = () => { state.current = false; };
      const proxy = await open();
      try {
        if (boundary === 'admission') loseAuthority();
        if (boundary === 'missing upstream') state.upstreamReady = false;
        const response = await request(proxy);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          type: 'error', error: {
            type: 'permission_error', code: 'byok_relay_revoked',
            message: boundary === 'missing upstream'
              ? 'The enterprise BYOK model is no longer available. Restart the task engine.'
              : 'Enterprise BYOK model permission has changed. Restart the task engine.',
          },
        });
        expect(send).toHaveBeenCalledTimes(boundary === 'failed dispatch' ? 1 : 0);
      } finally { await proxy.close(); }
    },
  );

  it('returns typed startup revocation after the loopback is listening but before approval recheck', async () => {
    const send = vi.fn<Ports['outboundFetch']>();
    const stopped = await fixture(send, true).open().catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(AgentStartupStoppedError);
    const cause = (stopped as AgentStartupStoppedError).cause;
    expect(cause).toBeInstanceOf(AcpConnectionClosedError);
    expect(cause).toMatchObject({ info: { hostStopReason: 'byok-model-relay-revoked' } });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([402, 403, 429])('does not classify an upstream %s as revocation', async (status) => {
    const send = vi.fn<Ports['outboundFetch']>().mockResolvedValue(new Response(null, { status }));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy);
      expect(response.status).toBe(status);
      expect((await response.json()).error).not.toHaveProperty('code');
      expect(proxy.byokRelay?.current()).toBe(true);
    } finally { await proxy.close(); }
  });

  it('retries pre-response overload, preserves SSE, and settles the cumulative usage once', async () => {
    const frames = [
      'event: message_start\ndata: {"message":{"usage":{"input_tokens":4,"cache_read_input_tokens":2}}}\n\n',
      'event: message_delta\ndata: {"usage":{"output_tokens":3}}\n\n',
      'event: message_delta\ndata: {"usage":{"output_tokens":7}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const send = vi.fn<Ports['outboundFetch']>().mockResolvedValueOnce(new Response(null, { status: 529 }))
      .mockImplementationOnce(async (_url, init, beforeDispatch) => {
        beforeDispatch();
        expect(init.headers).toMatchObject({ 'x-api-key': upstreamKey, authorization: `Bearer ${upstreamKey}` });
        expect(init.redirect).toBe('error');
        return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
      });
    const { open, recordUsage } = fixture(send);
    const proxy = await open();
    try {
      const response = await request(proxy);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(frames);
      expect(send).toHaveBeenCalledTimes(2);
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith({
        input_tokens: 4, output_tokens: 7, cache_read_input_tokens: 2,
      }, expect.any(Number));
    } finally { await proxy.close(); }
  });

  // Reviewer A/B/C: before a 200 body arrives the POST may already be billed. Error strings
  // are not part of the trusted relay protocol; large success bodies still carry usage.
  it('does not replay a POST after receiving 200 headers with no body bytes', async () => {
    const interrupted = new ReadableStream({
      start(controller) { controller.error(Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' })); },
    });
    const send = vi.fn<Ports['outboundFetch']>().mockResolvedValueOnce(new Response(interrupted, { status: 200 }))
      .mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy);
      expect(send).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { type: 'api_error' } });
    } finally { await proxy.close(); }
  });

  it.each(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ETIMEDOUT'])(
    'does not replay an ambiguously dispatched POST after %s',
    async (code) => {
      const send = vi.fn<Ports['outboundFetch']>()
        .mockRejectedValueOnce(new Error('fixture dispatch failed', { cause: { code } }))
        .mockImplementation(async () => new Response('{}'));
      const proxy = await fixture(send).open();
      try {
        const response = await request(proxy);
        await response.text();
        expect(send).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(502);
      } finally { await proxy.close(); }
    },
  );

  it('retries a confirmed pre-request connect timeout', async () => {
    const send = vi.fn<Ports['outboundFetch']>()
      .mockRejectedValueOnce(new Error('fixture connect failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }))
      .mockImplementation(async () => new Response('{}'));
    const proxy = await fixture(send).open();
    try {
      expect(await (await request(proxy)).text()).toBe('{}');
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await proxy.close(); }
  });

  it('sanitizes upstream SSE error frames without altering normal frames', async () => {
    const first = ': keep this comment\r\n\r\n';
    const secret = 'upstream-fixture-marker';
    const frames = first + 'event: error\ndata: ' + JSON.stringify({
      type: 'error', error: { type: 'overloaded_error', message: secret }, request_id: secret,
    }) + '\n\n';
    const proxy = await fixture(async () => new Response(frames, {
      headers: { 'content-type': 'text/event-stream' },
    })).open();
    try {
      const result = await (await request(proxy)).text();
      expect(result.startsWith(first)).toBe(true);
      expect(result).not.toContain(secret);
      expect(result).toContain('event: error\ndata: {"type":"error","error":{"type":"overloaded_error"');
    } finally { await proxy.close(); }
  });

  // SSE permits one BOM at stream start. A data-only error frame must still be
  // recognized and redacted, even if the UTF-8 BOM arrives in separate chunks.
  it('sanitizes a BOM-prefixed data-only first SSE error frame', async () => {
    const marker = 'upstream-fixture-marker';
    const normal = ': preserve interior \uFEFF intact\n\n';
    const bytes = new TextEncoder().encode('\uFEFFdata: ' + JSON.stringify({
      type: 'error', error: { type: 'overloaded_error', message: marker },
    }) + '\n\n' + normal);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 1));
        controller.enqueue(bytes.subarray(1));
        controller.close();
      },
    });
    const proxy = await fixture(async () => new Response(stream, {
      headers: { 'content-type': 'text/event-stream' },
    })).open();
    try {
      const result = await (await request(proxy)).text();
      expect(result).not.toContain(marker);
      expect(result).toMatch(/^event: error\ndata: /);
      expect(result.endsWith(normal)).toBe(true);
    } finally { await proxy.close(); }
  });

  it.each([
    { header: '12', forwarded: '12' },
    { header: 'Sat, 05 Dec 2026 12:00:00 GMT', forwarded: 'Sat, 05 Dec 2026 12:00:00 GMT' },
    { header: 'upstream-fixture-marker', forwarded: null },
  ])('only forwards a valid Retry-After value: $header', async ({ header, forwarded }) => {
    const proxy = await fixture(async () => new Response(null, {
      status: 429, headers: { 'retry-after': header },
    })).open();
    try {
      const response = await request(proxy);
      await response.text();
      expect(response.headers.get('retry-after')).toBe(forwarded);
    } finally { await proxy.close(); }
  });

  it('delivers a large non-streaming reply and settles top-level usage exactly once', async () => {
    const text = 'x'.repeat(256 * 1024 + 128);
    const large = JSON.stringify({
      content: [{ text, usage: { input_tokens: 999 } }],
      usage: { input_tokens: 17, output_tokens: 29 },
      extra: { usage: { output_tokens: 999 } },
    });
    const { open, recordUsage } = fixture(async () => new Response(large));
    const proxy = await open();
    try {
      expect(await (await request(proxy)).text()).toBe(large);
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith({ input_tokens: 17, output_tokens: 29 }, expect.any(Number));
    } finally { await proxy.close(); }
  });

  it('does not replay a stream interrupted after its first byte; returns an Anthropic SSE error', async () => {
    let abortStream!: () => void;
    const first = 'event: message_start\ndata: {"type":"message_start"}\n\n';
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(first + 'data: {"partial"'));
        abortStream = () => controller.error(Object.assign(new Error('fixture stream interrupted'), { code: 'ECONNRESET' }));
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const proxy = await fixture(send).open();
    try {
      const response = await request(proxy);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
      abortStream();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: error\ndata: {"type":"error","error":{"type":"api_error"');
      expect((await reader.read()).done).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { await proxy.close(); }
  });

  it('cancels one disconnected caller without revoking its wrapper, then revokes on permission loss', async () => {
    let observedAbort!: () => void;
    const upstreamAborted = new Promise<void>(resolve => { observedAbort = resolve; });
    const send = vi.fn<Ports['outboundFetch']>().mockImplementationOnce(async (_url, init) => {
      init.signal!.addEventListener('abort', observedAbort, { once: true });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(': ping\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }).mockResolvedValueOnce(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const { open, state } = fixture(send);
    const proxy = await open();
    try {
      const caller = new AbortController();
      const response = await request(proxy, { signal: caller.signal });
      expect(response.status).toBe(200);
      caller.abort();
      await upstreamAborted;
      expect(await (await request(proxy)).text()).toBe('{}');
      const revoked = vi.fn();
      proxy.onRevoked!(revoked);
      state.current = false;
      state.changed();
      expect(revoked).toHaveBeenCalledOnce();
      expect(proxy.byokRelay!.current()).toBe(false);
      await expect(request(proxy)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await proxy.close(); }
  });
});

// Production path: real ACP host + task handle + loopback relay, fake wrapper stdio and upstream.
// Gap/minimal input: one approved task loses authority around an open stream or between turns.
// Check the task terminal and all local retry decisions, not merely that the wrapper stopped.
// Tier: integration (real loopback); synchronization is by stream/exit, not elapsed time.
it.each(['streaming revocation', 'idle revocation', 'idle expiry', 'process crash'] as const)(
  'classifies the task termination after %s without leaving the old token active',
  async (scenario) => {
    const crashed = scenario === 'process crash';
    const streaming = scenario === 'streaming revocation' || crashed;
    const expired = scenario === 'idle expiry';
    const { promise: upstreamAborted, resolve: markAborted } = Promise.withResolvers<void>();
    const send = vi.fn<Ports['outboundFetch']>().mockImplementation(async (_url, init) => {
      init.signal!.addEventListener('abort', () => markAborted(), { once: true });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(': ping\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const { open, state } = fixture(send);
    const proxy = await open();
    const logger: Logger = { child: () => logger, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { promise: promptStarted, resolve: markPrompt } = Promise.withResolvers<void>();
    let promptId: number | undefined;
    const reply = (message: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const spawn = vi.fn(async () => Object.assign(child, {
      stdout, stderr, stdin: { write(encoded: string) {
        const request = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        queueMicrotask(() => {
          if (request.method === 'session/prompt') {
            promptId = request.id;
            markPrompt();
          } else if (request.id != null) {
            const result = request.method === 'initialize'
              ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
              : {
                  sessionId: 'native-fixture-session',
                  configOptions: [{
                    id: 'model', name: 'Model', category: 'model', type: 'select',
                    currentValue: model, options: [{ value: model, name: 'Fixture model' }],
                  }],
                };
            reply({ id: request.id, result });
          }
        });
        return true;
      } },
      sendControl() {
        // The wrapper can lose its HTTP stream and reply before its process exit arrives.
        if (promptId !== undefined) reply({ id: promptId, error: { code: -32603, message: 'HTTP connection closed' } });
        child.emit('exit', 0, null);
      },
      kill() { child.emit('exit', 1, null); return true; },
    }) as unknown as NodeWorkerProcess);
    const agent = buildAcpAgentCore({
      logger, appVersion: '0.0.0', preparePiExtraSpawnConfig: async () => ({}),
      supportsByokModelRelay: true, openHostModelProxy: async () => proxy, spawnHarness: spawn,
    });
    let restoreClock: (() => void) | undefined;
    try {
      const handle = await agent.startSession({
        sessionId: 'fixture-task', workingDir: process.cwd(), model, providerId: 'acp-plugin:org__fixture:engine@byok-fixture',
      });
      const events: AgentEvent[] = [];
      const drained = (async () => { for await (const event of handle.events()) events.push(event); })();
      if (streaming) {
        await handle.send({ type: 'user', content: [{ type: 'text', text: 'test' }] });
        await promptStarted;
        const response = await request(proxy);
        expect(response.status).toBe(200);
        expect((await response.body!.getReader().read()).done).toBe(false);
      }
      if (crashed) {
        child.emit('exit', 1, null);
      } else if (expired) {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
        restoreClock = () => clock.mockRestore();
        // Force the request-boundary expiry check without waiting a day or faking socket I/O.
        await request(proxy).then(response => expect(response.status).toBe(403), () => {});
      } else {
        state.current = false;
        state.changed();
      }
      await drained;
      if (streaming) await upstreamAborted;
      const failures = events.filter(event => event.type === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0]?.data).toMatchObject({
        isTerminal: true,
        ...(crashed
          ? { reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' }
          : { reason: 'acp-byok-model-relay-revoked', message: /Authorization to use enterprise BYOK models/ }),
      });
      const signals = failures[0]!.data as { reason: string; message: string };
      expect(isInterruptedTurnError(signals)).toBe(crashed);
      expect(classifyNetworkRecoveryReason(signals)).toBeNull();
      expect(modelGroupFailureScope(signals)).toBe(crashed ? 'transient' : null);
      await expect(request(proxy)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(streaming ? 1 : 0);
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      restoreClock?.();
      await proxy.close();
    }
  },
);
