import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const knobs = vi.hoisted(() => ({
  deliveries: [] as Array<{ type: string; message?: string }>,
  sentResponses: [] as Array<Record<string, unknown>>,
  env: {} as Record<string, string | undefined>,
  onEvent: undefined as ((event: unknown) => void) | undefined,
  onDelivery: vi.fn<(cmd: { type: string; message?: string }) => Promise<{ success: boolean; error?: string }>>(),
  rpcInstance: undefined as { isClosed: boolean } | undefined,
  closeHandlers: [] as Array<() => void>,
}));

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: {
    env?: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    knobs.env = opts.env ?? {};
    opts.onProcessSpawned?.(1234);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: (cb: () => void) => {
        knobs.closeHandlers.push(cb);
        return () => {};
      },
      close: async () => {
        for (const cb of knobs.closeHandlers.splice(0)) cb();
      },
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;
    private nativeSettings?: { compaction?: Record<string, unknown> };
    constructor(opts: { onEvent: (event: unknown) => void }) {
      knobs.onEvent = opts.onEvent;
      knobs.rpcInstance = this;
    }
    private readNativeSettings(): { compaction?: Record<string, unknown> } {
      const dir = knobs.env.PI_CODING_AGENT_DIR;
      if (!dir) return {};
      const file = path.join(dir, 'settings.json');
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    }
    async request(cmd: { type: string; message?: string }): Promise<{ success: boolean; data?: unknown; error?: string }> {
      if (cmd.type === 'get_commands') {
        return {
          success: true,
          data: {
            commands: [
              { name: 'cindy-native-provider-refresh', source: 'extension' },
              { name: 'cindy-runtime-settings-reload', source: 'extension' },
            ],
          },
        };
      }
      if (cmd.type === 'prompt' && cmd.message === '/cindy-runtime-settings-reload') {
        this.nativeSettings = this.readNativeSettings();
        return { success: true, data: {} };
      }
      if (cmd.type === 'prompt' && typeof cmd.message === 'string'
          && cmd.message.startsWith('/cindy-native-provider-refresh ')) {
        const nonce = cmd.message.split(' ')[1];
        this.nativeSettings ??= this.readNativeSettings();
        knobs.onEvent?.({
          type: 'extension_ui_request',
          method: 'input',
          title: 'cindy:provider-refresh',
          id: 'refresh-input',
          placeholder: JSON.stringify({ nonce }),
        });
        knobs.onEvent?.({
          type: 'extension_ui_request',
          method: 'input',
          title: 'cindy:provider-refresh-ack',
          id: 'refresh-ack',
          placeholder: JSON.stringify({
            nonce,
            ok: true,
            runtimeSettings: { version: '1.0.0', compaction: this.nativeSettings?.compaction ?? {} },
          }),
        });
        return { success: true, data: {} };
      }
      if (cmd.type === 'prompt' || cmd.type === 'steer') {
        knobs.deliveries.push({ type: cmd.type, message: cmd.message });
        return knobs.onDelivery(cmd);
      }
      if (cmd.type === 'get_state') {
        return { success: true, data: { sessionFile: '/mock/s.jsonl', model: { contextWindow: 200000 } } };
      }
      return { success: true, data: { entries: [] } };
    }
    send(msg: Record<string, unknown>): void {
      if (msg.id === 'refresh-input' || msg.id === 'refresh-ack') return;
      knobs.sentResponses.push(msg);
    }
    async close(): Promise<void> {
      this.isClosed = true;
    }
  },
}));

import { PiAgent } from '../index.js';
import { MODEL_REQUEST_CONTROL, type AgentDeps, type ModelRequestControl, type ModelRequestInput } from '../../base-agent.js';
import { CINDY_BRIDGE_EXTENSION_SOURCE, CINDY_PI_MODEL_REQUEST_INPUT_PREFIX } from '../cindy-bridge-source.js';
import type { Logger } from '../../../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

describe('PiAgent handle.send resolveModelRequestControl', () => {
  let agentHome = '';
  let cwd = '';

  beforeEach(() => {
    knobs.deliveries.length = 0;
    knobs.sentResponses.length = 0;
    knobs.env = {};
    knobs.closeHandlers.length = 0;
    knobs.onEvent = undefined;
    knobs.rpcInstance = undefined;
    knobs.onDelivery.mockReset().mockResolvedValue({ success: true });
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-mrc-home-'));
    cwd = mkdtempSync(path.join(tmpdir(), 'pi-mrc-cwd-'));
  });

  afterEach(() => {
    rmSync(agentHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function buildDeps(overrides: Partial<AgentDeps> = {}): AgentDeps {
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 't', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          { id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
      ...overrides,
    };
  }

  it('sends normally on handle.send when resolveModelRequestControl is omitted', async () => {
    const handle = await new PiAgent(buildDeps()).startSession({ sessionId: 'plain-1', workingDir: cwd, model: 'm' });
    try {
      await handle.send({ type: 'user', content: 'hello' });
      expect(knobs.deliveries).toHaveLength(1);
      expect(knobs.deliveries[0].message).toBe('hello');
      expect(knobs.deliveries[0].message?.startsWith(CINDY_PI_MODEL_REQUEST_INPUT_PREFIX)).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('sends without control prefix when resolver returns undefined (unauthorized)', async () => {
    const resolveModelRequestControl = vi.fn().mockResolvedValue(undefined);
    const handle = await new PiAgent(buildDeps({ resolveModelRequestControl })).startSession({
      sessionId: 'unauth-1', workingDir: cwd, model: 'm',
    });
    try {
      await handle.send({ type: 'user', content: 'hello' });
      expect(resolveModelRequestControl).toHaveBeenCalledWith('unauth-1', undefined);
      expect(knobs.deliveries).toHaveLength(1);
      expect(knobs.deliveries[0].message).toBe('hello');
    } finally {
      await handle.close();
    }
  });

  it('injects resolved control on direct send and forwards validated requestBytes from bridge RPC', async () => {
    const seenInputs: ModelRequestInput[] = [];
    const control: ModelRequestControl = vi.fn(async (input) => {
      seenInputs.push(input);
      return {};
    });
    const resolveModelRequestControl = vi.fn(async () => control);
    const handle = await new PiAgent(buildDeps({ resolveModelRequestControl })).startSession({
      sessionId: 'bot-main', workingDir: cwd, model: 'm',
    });
    try {
      await handle.send({ type: 'user', content: 'check' });
      expect(resolveModelRequestControl).toHaveBeenCalledWith('bot-main', undefined);
      expect(knobs.deliveries).toHaveLength(1);
      expect(knobs.deliveries[0].message?.startsWith(CINDY_PI_MODEL_REQUEST_INPUT_PREFIX)).toBe(true);
      expect(knobs.deliveries[0].message?.endsWith('\ncheck')).toBe(true);

      const syntheticPayload = {
        model: 'm',
        messages: [{ role: 'user', content: [{ type: 'text', text: '中文' }, { type: 'image', data: 'A'.repeat(2048) }] }],
      };
      const expectedBytes = Buffer.byteLength(JSON.stringify(syntheticPayload), 'utf8');
      knobs.onEvent?.({
        type: 'extension_ui_request',
        id: 'req-1',
        method: 'input',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({
          phase: 'payload',
          provider: 'cindy',
          model: 'm',
          request: { model: 'm', messages: [{ role: 'user', content: '__cindy_retained__:0123456789abcdef' }] },
          requestBytes: expectedBytes,
          retained: [{ token: '0123456789abcdef', chars: 2048, preview: 'A' }],
        }),
      });
      await vi.waitFor(() => expect(knobs.sentResponses).toHaveLength(1));
      expect(seenInputs[0]?.requestBytes).toBe(expectedBytes);
      expect(seenInputs[0]?.phase).toBe('payload');
      expect(JSON.parse(knobs.sentResponses[0].value as string)).toEqual({});

      knobs.onEvent?.({
        type: 'extension_ui_request',
        id: 'req-2',
        method: 'input',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({
          phase: 'payload',
          provider: 'cindy',
          model: 'm',
          request: { model: 'm' },
          requestBytes: -42,
        }),
      });
      await vi.waitFor(() => expect(knobs.sentResponses).toHaveLength(2));
      expect(seenInputs[1]?.requestBytes).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it('does not call resolver when sendOpts already supplies explicit MODEL_REQUEST_CONTROL', async () => {
    const resolveModelRequestControl = vi.fn(async () => vi.fn(async () => ({})));
    const explicit: ModelRequestControl = vi.fn(async () => ({}));
    const handle = await new PiAgent(buildDeps({ resolveModelRequestControl })).startSession({
      sessionId: 'bot-explicit', workingDir: cwd, model: 'm',
    });
    try {
      await handle.send({ type: 'user', content: 'hi' }, { [MODEL_REQUEST_CONTROL]: explicit });
      expect(resolveModelRequestControl).not.toHaveBeenCalled();
      expect(knobs.deliveries[0].message?.startsWith(CINDY_PI_MODEL_REQUEST_INPUT_PREFIX)).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('resets turn start status when signal aborts while awaiting resolver', async () => {
    const events: Array<{ type: string; data?: unknown }> = [];
    const controller = new AbortController();
    let release!: () => void;
    const resolveModelRequestControl = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return undefined;
    });
    const handle = await new PiAgent(buildDeps({ resolveModelRequestControl })).startSession({
      sessionId: 'bot-abort', workingDir: cwd, model: 'm',
    });
    const collected = (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'status' && (event.data as { status?: string; isRunning?: boolean })?.status === 'Done'
          && (event.data as { status?: string; isRunning?: boolean })?.isRunning === false) break;
      }
    })();
    try {
      const sending = handle.send({ type: 'user', content: 'hi' }, { signal: controller.signal });
      void sending.catch(() => {});
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      controller.abort();
      release();
      await expect(sending).rejects.toThrow();
      expect(knobs.deliveries).toHaveLength(0);
    } finally {
      await handle.close();
      await collected;
    }
    expect(events.some((event) => event.type === 'status'
      && (event.data as { status?: string; isRunning?: boolean })?.status === 'Done'
      && (event.data as { status?: string; isRunning?: boolean })?.isRunning === false)).toBe(true);
  });

  it('skips resolver in reviewMode and resets turn start status when resolver throws synchronously', async () => {
    const skippedResolver = vi.fn(async () => vi.fn(async () => ({})));
    const reviewHandle = await new PiAgent(buildDeps({ resolveModelRequestControl: skippedResolver })).startSession({
      sessionId: 'review-1', workingDir: cwd, model: 'm', reviewMode: true,
    });
    try {
      await reviewHandle.send({ type: 'user', content: 'inspect' });
      expect(skippedResolver).not.toHaveBeenCalled();
    } finally {
      await reviewHandle.close();
    }

    const throwingResolver = vi.fn(() => { throw new Error('resolver boom'); });
    const handle = await new PiAgent(buildDeps({ resolveModelRequestControl: throwingResolver })).startSession({
      sessionId: 'throw-1', workingDir: cwd, model: 'm',
    });
    const events: Array<{ type: string; data?: unknown }> = [];
    const collected = (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'status' && (event.data as { status?: string; isRunning?: boolean })?.status === 'Done'
          && (event.data as { status?: string; isRunning?: boolean })?.isRunning === false) break;
      }
    })();
    try {
      await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('resolver boom');
      expect(knobs.deliveries).toHaveLength(1);
    } finally {
      await handle.close();
      await collected;
    }
    expect(events.some((event) => event.type === 'status'
      && (event.data as { status?: string; isRunning?: boolean })?.status === 'Done'
      && (event.data as { status?: string; isRunning?: boolean })?.isRunning === false)).toBe(true);
  });

  it('matches compiled Pi bridge pre-compaction requestBytes with unmodified upstream JSON bytes for multi-image payloads', async () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const bridgeRetainedDir =');
    const end = source.indexOf('function currentPermissionState(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const compiled = ts.transpileModule(source.slice(start, end) + '\nruntimeModelControl;', {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const runtimeModelControl = runInNewContext(compiled, {
      process: { env: { PI_CODING_AGENT_DIR: agentHome, CINDY_PI_SESSION_ID: 'bot-bridge' } },
      path,
      randomBytes,
      createHmac,
      existsSync,
      mkdirSync,
      readdirSync,
      rmSync,
      statSync,
      writeFileSync,
      Buffer,
      TextEncoder,
      Map,
      Set,
      Date,
      Math,
      JSON,
      Array,
      Object,
      Error,
      Number,
    }) as (ctx: { ui: { input(title: string, placeholder: string): Promise<string> }; abort(): void }, input: unknown) => Promise<{ request?: Record<string, unknown> }>;

    const observedInputs: ModelRequestInput[] = [];
    const resolveModelRequestControl = vi.fn(async (): Promise<ModelRequestControl> => async (input) => {
      observedInputs.push(input);
      return {};
    });
    const handle = await new PiAgent(buildDeps({ resolveModelRequestControl })).startSession({
      sessionId: 'bot-bridge', workingDir: cwd, model: 'm',
    });
    const multiImagePayload = {
      model: 'm',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '多图与中文🚀对照测试' },
          { type: 'tool_result', tool_use_id: 'img-1', content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(650_000) } }] },
          { type: 'tool_result', tool_use_id: 'img-2', content: [{ type: 'image', source: { type: 'base64', data: 'B'.repeat(650_000) } }] },
        ],
      }],
    };
    const expectedUpstreamBytes = Buffer.byteLength(JSON.stringify(multiImagePayload), 'utf8');
    let wirePayloadChars = 0;
    try {
      await handle.send({ type: 'user', content: 'run' });
      const bridgeResult = await runtimeModelControl(
        {
          abort: vi.fn(),
          ui: {
            input: async (title, placeholder) => {
              wirePayloadChars = placeholder.length;
              const responseIndex = knobs.sentResponses.length;
              knobs.onEvent?.({
                type: 'extension_ui_request',
                id: 'bridge-req-1',
                method: 'input',
                title,
                placeholder,
              });
              await vi.waitFor(() => expect(knobs.sentResponses.length).toBeGreaterThan(responseIndex));
              return knobs.sentResponses[responseIndex].value as string;
            },
          },
        },
        { phase: 'payload', provider: 'cindy', model: 'm', request: multiImagePayload },
      );
      const upstreamSent = bridgeResult.request ?? multiImagePayload;
      const upstreamBytes = Buffer.byteLength(JSON.stringify(upstreamSent), 'utf8');
      expect(observedInputs).toHaveLength(1);
      expect(observedInputs[0].retained).toHaveLength(2);
      expect(wirePayloadChars).toBeLessThan(expectedUpstreamBytes / 10);
      expect(observedInputs[0].requestBytes).toBe(expectedUpstreamBytes);
      expect(upstreamBytes).toBe(expectedUpstreamBytes);
    } finally {
      await handle.close();
    }
  });
});
