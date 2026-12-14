import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { Socket } from 'node:net';
import type { ClientOptions, RESTOptions, WebSocketManagerOptions } from 'discord.js';

import type { IMStatus } from '../../types.js';

const discordMock = vi.hoisted(() => {
  type EventHandler = (...args: unknown[]) => Promise<void> | void;
  type Listener = { handler: EventHandler; once: boolean };

  const loginResults: Array<Promise<string>> = [];

  class MockDiscordClient {
    static instances: MockDiscordClient[] = [];

    readonly listeners = new Map<string, Listener[]>();
    readonly login = vi.fn((token: string) => loginResults.shift() ?? Promise.resolve(token));
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });

    destroyed = false;
    ready = false;
    user: { id: string; tag: string } | null = { id: 'bot-id', tag: 'bot#0000' };

    constructor(readonly options: Record<string, unknown> = {}) {
      MockDiscordClient.instances.push(this);
    }

    isReady(): boolean {
      return this.ready;
    }

    once(event: string, handler: EventHandler): this {
      this.addListener(event, handler, true);
      return this;
    }

    on(event: string, handler: EventHandler): this {
      this.addListener(event, handler, false);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      const listeners = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        listeners.filter((listener) => !listener.once),
      );
      for (const listener of listeners) {
        void listener.handler(...args);
      }
    }

    private addListener(event: string, handler: EventHandler, once: boolean): void {
      const listeners = this.listeners.get(event) ?? [];
      listeners.push({ handler, once });
      this.listeners.set(event, listeners);
    }
  }

  return { loginResults, MockDiscordClient };
});

vi.mock('discord.js', async () => {
  const { createRequire } = await import('node:module');
  const desktopRequire = createRequire(new URL('../../../../../apps/desktop/package.json', import.meta.url));
  desktopRequire('undici');
  const actual = await vi.importActual<typeof import('discord.js')>('discord.js');
  return {
    DefaultRestOptions: actual.DefaultRestOptions,
    DefaultWebSocketManagerOptions: actual.DefaultWebSocketManagerOptions,
    SimpleShardingStrategy: actual.SimpleShardingStrategy,
    ChannelType: {
      DM: 1,
      GuildText: 0,
      GuildVoice: 2,
      AnnouncementThread: 10,
      PublicThread: 11,
      PrivateThread: 12,
      GuildForum: 15,
    },
    MessageType: { Default: 0, Reply: 19, ThreadCreated: 18 },
    Client: discordMock.MockDiscordClient,
    Events: {
      ClientReady: 'clientReady',
      Error: 'error',
      InteractionCreate: 'interactionCreate',
      MessageCreate: 'messageCreate',
      ShardDisconnect: 'shardDisconnect',
      ShardError: 'shardError',
      ShardReady: 'shardReady',
      ShardReconnecting: 'shardReconnecting',
      ShardResume: 'shardResume',
    },
    GatewayIntentBits: { DirectMessages: 4096, GuildMessages: 512, Guilds: 1 },
    Partials: { Channel: 1 },
  };
});

import { DefaultRestOptions } from 'discord.js';

const actualDiscord = await vi.importActual<typeof import('discord.js')>('discord.js');
const originalMakeRequest = actualDiscord.DefaultRestOptions.makeRequest;
const { createRequire } = await import('node:module');
const packageRequire = createRequire(new URL('../../../package.json', import.meta.url));
const desktopRequire = createRequire(new URL('../../../../../apps/desktop/package.json', import.meta.url));
const discordRequire = createRequire(packageRequire.resolve('discord.js'));
const restRequire = createRequire(discordRequire.resolve('@discordjs/rest'));
const { Response: SDKResponse } = restRequire('undici') as {
  Response: new (body: string, init?: { headers: Record<string, string> }) => Awaited<ReturnType<RESTOptions['makeRequest']>>;
};
type BodyEncoder = {
  extractBody(body: unknown): [{ source: unknown; length: number | null; stream: ReadableStream<Uint8Array> }, string | null];
};
const { extractBody } = desktopRequire('undici/lib/web/fetch/body.js') as BodyEncoder;

import {
  connectedStatusForBotTag,
  createDiscordGateway,
  createDedup,
  mapDiscordCloseCodeToStatus,
  mapDiscordLoginErrorToStatus,
} from '../gateway.js';
import type { DiscordGatewayOptions } from '../gateway.js';
import { createIM } from '../../createIM.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>['resolve'] = () => {};
  let reject: Deferred<T>['reject'] = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createGatewayHarness(options?: DiscordGatewayOptions): { gateway: ReturnType<typeof createDiscordGateway>; statuses: IMStatus[] } {
  const statuses: IMStatus[] = [];
  const gateway = createDiscordGateway({
    onButtonInteraction: vi.fn(),
    onDmMessage: vi.fn(),
    onGuildMessage: vi.fn(),
    onStatus(status) {
      statuses.push(status);
    },
  }, options);
  return { gateway, statuses };
}

function emitReady(client: InstanceType<typeof discordMock.MockDiscordClient>, tag: string): void {
  client.ready = true;
  client.user = { id: `bot-${tag}`, tag };
  client.emit('clientReady', {
    application: { id: `app-${tag}` },
    user: { id: `bot-${tag}`, tag },
  });
}

beforeEach(() => {
  discordMock.loginResults.length = 0;
  discordMock.MockDiscordClient.instances.length = 0;
});

describe('discord gateway SDK integration', () => {
  it('checks the original caller before handshake I/O and releases it after activation', async () => {
    const login = Promise.withResolvers<string>();
    discordMock.loginResults.push(login.promise);
    let active = true;
    const check = () => { if (!active) throw Error('retired'); };
    const request = vi.fn<NonNullable<DiscordGatewayOptions['makeRequest']>>().mockRejectedValue(Error('offline fixture'));
    const { gateway } = createGatewayHarness({ makeRequest: request });
    const connected = gateway.connect('fixture', undefined, check);
    const options = discordMock.MockDiscordClient.instances[0].options as unknown as ClientOptions;
    const send = () => options.rest!.makeRequest!('https://discord.invalid/', { method: 'GET' });
    active = false;
    await expect(send()).rejects.toThrow('retired');
    expect(request).not.toHaveBeenCalled();
    active = true;
    login.resolve('fixture');
    await connected;
    active = false;
    await expect(send()).rejects.toThrow('offline fixture');
    expect(request).toHaveBeenCalledTimes(1);
    await gateway.destroy();
  });

  async function withClient(run: (
    client: InstanceType<typeof actualDiscord.Client>,
    request: MockInstance<RESTOptions['makeRequest']>,
  ) => Promise<void>, gatewayOptions?: DiscordGatewayOptions): Promise<void> {
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Network is forbidden in the offline REST regression');
    });
    const request = vi.spyOn(DefaultRestOptions, 'makeRequest').mockImplementation(async () => {
      throw new Error('Offline recorder was not configured');
    });
    const { gateway } = createGatewayHarness(gatewayOptions);
    await gateway.connect('fake-offline-not-a-token');
    const options = discordMock.MockDiscordClient.instances[0].options as unknown as ClientOptions;
    const client = new actualDiscord.Client(options);
    client.rest.setAgent({
      dispatch() { throw new Error('Unexpected REST dispatch is forbidden'); },
    } as unknown as Parameters<typeof client.rest.setAgent>[0]);
    client.rest.setToken('fake-offline-not-a-token');
    try {
      await run(client, request);
    } finally {
      await client.destroy();
      await gateway.destroy();
      vi.restoreAllMocks();
    }
  }

  it('rejects a worker strategy when the Host provides a Gateway socket factory', async () => {
    const createWebSocket = vi.fn<NonNullable<DiscordGatewayOptions['createWebSocket']>>();
    await withClient(async (client, request) => {
      const defaults: Pick<WebSocketManagerOptions, 'buildStrategy'> = actualDiscord.DefaultWebSocketManagerOptions;
      vi.spyOn(defaults, 'buildStrategy')
        .mockImplementation(manager => new actualDiscord.WorkerShardingStrategy(manager, { shardsPerWorker: 1 }));

      await expect(client.login('fake-offline-not-a-token')).rejects.toThrow('SimpleShardingStrategy');
      expect(request).not.toHaveBeenCalled();
      expect(createWebSocket).not.toHaveBeenCalled();
      expect(Socket.prototype.connect).not.toHaveBeenCalled();
    }, { createWebSocket });
  });

  it('delivers complete SDK multipart bytes with their matching boundary to Desktop v8', async () => {
    await withClient(async (client, request) => {
      const fileBytes = new Uint8Array([0, 1, 13, 10, 255]);
      const payload = { content: 'offline attachment', allowed_mentions: { parse: [] } };
      request.mockImplementation(async (_url, init) => {
        expect(init.body).toBeInstanceOf(Uint8Array);
        const [encoded] = extractBody(init.body);
        expect(encoded.source).not.toBeNull();
        const bytes = new Uint8Array(await new Response(encoded.stream).arrayBuffer());
        expect(encoded.length).toBe(bytes.byteLength);
        expect(bytes).toEqual(init.body);
        const headers = new Headers(init.headers as HeadersInit);
        expect(headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=.+/);
        const boundary = headers.get('content-type')?.split('boundary=')[1];
        const wire = new TextDecoder().decode(bytes);
        expect(wire.startsWith(`--${boundary}\r\n`)).toBe(true);
        expect(wire.replace(/\r\n$/, '').endsWith(`--${boundary}--`)).toBe(true);
        const form = await new Response(init.body as Uint8Array<ArrayBuffer>, { headers }).formData();
        expect(form.get('payload_json')).toBe(JSON.stringify(payload));
        const file = form.get('files[0]') as File;
        expect(file.name).toBe('sample.bin');
        expect(file.type).toBe('application/octet-stream');
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(fileBytes);
        return new SDKResponse('{"id":"offline"}', { headers: { 'content-type': 'application/json' } });
      });
      await expect(client.rest.post('/channels/1/messages', {
        body: payload,
        files: [{ data: fileBytes, name: 'sample.bin', contentType: 'application/octet-stream' }],
      })).resolves.toEqual({ id: 'offline' });
      expect(request).toHaveBeenCalledTimes(1);
    });
  });

  it('forwards JSON and other non-FormData request options unchanged', async () => {
    await withClient(async (client, request) => {
      const response = new SDKResponse('{}', { headers: { 'content-type': 'application/json' } });
      request.mockResolvedValue(response);
      await expect(client.rest.post('/channels/1/messages', { body: { content: 'offline' } })).resolves.toEqual({});
      expect(request.mock.calls[0][1].body).toBe('{"content":"offline"}');
      const makeRequest = client.rest.options.makeRequest;
      for (const body of ['{"content":"offline"}', null, new Uint8Array([1, 2])]) {
        const init: Parameters<RESTOptions['makeRequest']>[1] = {
          body, headers: { 'Content-Type': 'application/json', 'X-Test': 'offline' },
          method: 'POST', signal: new AbortController().signal,
        };
        expect(await makeRequest('https://offline.invalid', init)).toBe(response);
        expect(request.mock.calls.at(-1)?.[1]).toBe(init);
      }
    });
  });

  it('preserves multipart signal, other options and transport errors', async () => {
    await withClient(async (client, request) => {
      const failure = new Error('offline transport failure');
      request.mockRejectedValue(failure);
      const body = new FormData();
      body.append('payload_json', '{}');
      const init: Parameters<RESTOptions['makeRequest']>[1] = {
        body: body as unknown as Parameters<RESTOptions['makeRequest']>[1]['body'],
        headers: { 'X-Test': 'offline' }, method: 'POST', signal: new AbortController().signal,
      };
      await expect(client.rest.options.makeRequest('https://offline.invalid', init)).rejects.toBe(failure);
      const forwarded = request.mock.calls[0][1];
      expect(forwarded.signal).toBe(init.signal);
      expect(forwarded.method).toBe(init.method);
      expect(new Headers(forwarded.headers as HeadersInit).get('X-Test')).toBe('offline');
      expect(forwarded.body).toBeInstanceOf(Uint8Array);
      const aborted = new AbortController();
      aborted.abort(new DOMException('offline abort', 'AbortError'));
      request.mockRejectedValueOnce(aborted.signal.reason);
      await expect(client.rest.options.makeRequest('https://offline.invalid', {
        ...init, signal: aborted.signal,
      })).rejects.toBe(aborted.signal.reason);
      expect(request.mock.calls.at(-1)?.[1].signal).toBe(aborted.signal);
    });
  });

  it('propagates encoding failures without dispatching a partial request', async () => {
    await withClient(async (client, request) => {
      const failure = new Error('offline encoding failure');
      vi.spyOn(Response.prototype, 'arrayBuffer').mockRejectedValueOnce(failure);
      request.mockResolvedValue(new SDKResponse('{}'));
      await expect(client.rest.options.makeRequest('https://offline.invalid', {
        body: new FormData() as unknown as Parameters<RESTOptions['makeRequest']>[1]['body'], method: 'POST',
      })).rejects.toBe(failure);
      expect(request).not.toHaveBeenCalled();
    });
  });

  it('rejects a missed transport mock before socket or DNS access', async () => {
    await withClient(async (client) => {
      const dispatcher = client.rest.agent;
      if (!dispatcher) throw new Error('Offline dispatcher was not installed');
      const dispatch = vi.spyOn(dispatcher, 'dispatch');
      await expect(originalMakeRequest('https://unexpected-host.example/channels/1/messages', {
        method: 'POST', body: '{}', dispatcher,
      })).rejects.toThrow('Unexpected REST dispatch is forbidden');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(Socket.prototype.connect).not.toHaveBeenCalled();
      await expect(originalMakeRequest('https://unexpected-host.example/channels/1/messages', {
        method: 'POST', body: '{}',
      })).rejects.toThrow('Network is forbidden');
      expect(Socket.prototype.connect).toHaveBeenCalledTimes(1);
    });
  });
});

describe('discord gateway pure logic', () => {
  it('deduplicates ids and evicts by insertion order', () => {
    const dedup = createDedup(2);

    expect(dedup.seen('m1')).toBe(false);
    expect(dedup.seen('m1')).toBe(true);
    expect(dedup.seen('m2')).toBe(false);
    expect(dedup.seen('m3')).toBe(false);
    expect(dedup.seen('m1')).toBe(false);
  });

  it('maps invalid token close code to a readable error', () => {
    expect(mapDiscordCloseCodeToStatus(4004)).toEqual({
      kind: 'error',
      reason: 'Discord authentication failed: invalid bot token',
    });
  });

  it('maps invalid intents close code to a readable error', () => {
    expect(mapDiscordCloseCodeToStatus(4013)).toEqual({
      kind: 'error',
      reason: 'Discord gateway rejected configured intents',
    });
  });

  it('maps disallowed intents close code to a readable error', () => {
    expect(mapDiscordCloseCodeToStatus(4014)).toEqual({
      kind: 'error',
      reason: 'Discord gateway rejected configured intents',
    });
  });

  it('maps normal close to connecting for discord.js retry', () => {
    expect(mapDiscordCloseCodeToStatus(1000)).toEqual({ kind: 'connecting' });
  });

  it('maps unknown close codes to connecting', () => {
    expect(mapDiscordCloseCodeToStatus(4999)).toEqual({ kind: 'connecting' });
  });

  it('maps discord.js TokenInvalid login errors to error status', () => {
    expect(mapDiscordLoginErrorToStatus({ code: 'TokenInvalid' })).toEqual({
      kind: 'error',
      reason: 'Discord authentication failed: invalid bot token',
    });
  });

  it('maps discord.js InvalidIntents login errors to error status', () => {
    for (const code of ['InvalidIntents', 4013]) {
      expect(mapDiscordLoginErrorToStatus({ code })).toEqual({
        kind: 'error',
        reason: 'Discord gateway rejected configured intents',
      });
    }
  });

  it('maps discord.js DisallowedIntents login errors to error status', () => {
    expect(mapDiscordLoginErrorToStatus({ code: 'DisallowedIntents' })).toEqual({
      kind: 'error',
      reason: 'Discord gateway rejected configured intents',
    });
  });

  it('maps unknown login failures to error status with message', () => {
    expect(mapDiscordLoginErrorToStatus(new Error('network down'))).toEqual({
      kind: 'error',
      reason: 'network down',
    });
  });

  it('maps shard resume to connected when bot tag is known', () => {
    expect(connectedStatusForBotTag('helper#0000')).toEqual({
      kind: 'connected',
      appId: 'helper#0000',
    });
  });

  it('handles discord client error events as transient connecting status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { gateway, statuses } = createGatewayHarness();

    await gateway.connect('token');
    const client = discordMock.MockDiscordClient.instances[0];

    expect(() => client.emit('error', new Error('gateway hiccup'))).not.toThrow();
    expect(() => client.emit('shardError', new Error('ws hiccup'), 2)).not.toThrow();

    expect(statuses).toEqual([{ kind: 'connecting' }, { kind: 'connecting' }, { kind: 'connecting' }]);
    expect(warn).toHaveBeenCalledWith('[im:discord:gateway]', 'client error: gateway hiccup');
    expect(warn).toHaveBeenCalledWith('[im:discord:gateway]', 'shard error shard=2: ws hiccup');

    warn.mockRestore();
    await gateway.destroy();
  });

  it.each([4004, 4013, 4014])('keeps terminal close code %s as error after ShardError', async (code) => {
    const { gateway, statuses } = createGatewayHarness();
    await gateway.connect('token');
    const client = discordMock.MockDiscordClient.instances[0];
    client.emit('shardDisconnect', { code });
    client.emit('shardError', { code: 'gateway-error' }, 0);
    expect(statuses.at(-2)).toEqual(mapDiscordCloseCodeToStatus(code));
    expect(statuses.at(-1)).toEqual(mapDiscordCloseCodeToStatus(code));
    await gateway.destroy();
  });

  it('clears a terminal gateway code before a replacement connection', async () => {
    const { gateway, statuses } = createGatewayHarness();
    await gateway.connect('old-token');
    const oldClient = discordMock.MockDiscordClient.instances[0];
    oldClient.emit('shardDisconnect', { code: 4004 });
    await gateway.destroy();

    await gateway.connect('new-token');
    const newClient = discordMock.MockDiscordClient.instances[1];
    newClient.emit('shardError', { code: 'gateway-error' }, 0);
    expect(statuses.at(-1)).toEqual({ kind: 'connecting' });
    await gateway.destroy();
  });

  it('does not throw from discord error handlers when status callbacks fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let rejectStatus = false;
    const gateway = createDiscordGateway({
      onButtonInteraction: vi.fn(),
      onDmMessage: vi.fn(),
      onGuildMessage: vi.fn(),
      onStatus() {
        if (rejectStatus) throw new Error('status callback failed');
      },
    });

    await gateway.connect('token');
    const client = discordMock.MockDiscordClient.instances[0];
    rejectStatus = true;

    expect(() => client.emit('error', new Error('gateway hiccup'))).not.toThrow();

    warn.mockRestore();
    await gateway.destroy();
  });

  it('retries the same SDK client close until it succeeds before confirming retirement', async () => {
    const { gateway } = createGatewayHarness();
    await gateway.connect('token');
    const client = discordMock.MockDiscordClient.instances[0];
    client.destroy.mockImplementationOnce(() => {
      throw new Error('socket close failed');
    });
    const im = createIM([{ init: async () => {}, registerIpc() {}, dispose: () => gateway.destroy() }]);

    await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    expect(client.destroyed).toBe(false);
    expect(gateway.client).toBeNull();

    await expect(im.dispose(true)).resolves.toBeUndefined();
    expect(client.destroy).toHaveBeenCalledTimes(2);
    expect(client.destroyed).toBe(true);

    await expect(im.dispose(true)).resolves.toBeUndefined();
    expect(client.destroy).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer client when an older login rejects after reconnect', async () => {
    const loginA = deferred<string>();
    const loginB = deferred<string>();
    discordMock.loginResults.push(loginA.promise, loginB.promise);
    const { gateway, statuses } = createGatewayHarness();

    const connectA = gateway.connect('token-a').catch((error: unknown) => error);
    const clientA = discordMock.MockDiscordClient.instances[0];
    await gateway.destroy();

    const connectB = gateway.connect('token-b');
    const clientB = discordMock.MockDiscordClient.instances[1];
    loginB.resolve('token-b');
    await connectB;
    emitReady(clientB, 'helper#0000');

    clientA.emit('clientReady', {
      application: { id: 'app-stale' },
      user: { id: 'bot-stale', tag: 'stale#0000' },
    });
    loginA.reject(new Error('stale token failed'));
    const staleError = await connectA;

    expect(staleError).toBeInstanceOf(Error);
    expect(gateway.client).toBe(clientB);
    expect(gateway.appId).toBe('app-helper#0000');
    expect(gateway.botTag).toBe('helper#0000');
    expect(clientB.destroy).not.toHaveBeenCalled();
    expect(statuses).not.toContainEqual({
      kind: 'error',
      reason: 'stale token failed',
    });
    expect(statuses.at(-1)).toEqual({ kind: 'connected', appId: 'helper#0000' });

    await gateway.destroy();
  });

  it('keeps the replacement connect promise when a stale login settles', async () => {
    const loginA = deferred<string>();
    const loginB = deferred<string>();
    discordMock.loginResults.push(loginA.promise, loginB.promise);
    const { gateway, statuses } = createGatewayHarness();

    const connectA = gateway.connect('token-a').catch((error: unknown) => error);
    await gateway.destroy();

    const connectB = gateway.connect('token-b');
    const clientB = discordMock.MockDiscordClient.instances[1];
    loginA.reject(new Error('stale token failed'));
    await connectA;

    void gateway.connect('token-b-again');

    expect(discordMock.MockDiscordClient.instances).toHaveLength(2);
    expect(gateway.client).toBe(clientB);
    expect(statuses).not.toContainEqual({
      kind: 'error',
      reason: 'stale token failed',
    });

    loginB.resolve('token-b');
    await connectB;
    emitReady(clientB, 'helper#0000');
    expect(statuses.at(-1)).toEqual({ kind: 'connected', appId: 'helper#0000' });

    await gateway.destroy();
  });

  it.each(['resolved', 'rejected'] as const)(
    'drops a button from a replaced connection after its acknowledgement %s',
    async (outcome) => {
      const ack = deferred<void>();
      const onButtonInteraction = vi.fn();
      const gateway = createDiscordGateway({
        onButtonInteraction,
        onDmMessage: vi.fn(),
        onGuildMessage: vi.fn(),
        onStatus: vi.fn(),
      });
      await gateway.connect('token-a');
      const oldClient = discordMock.MockDiscordClient.instances[0];
      oldClient.emit('interactionCreate', {
        isButton: () => true,
        deferUpdate: () => ack.promise,
      });

      await gateway.destroy();
      await gateway.connect('token-b');
      if (outcome === 'resolved') ack.resolve();
      else ack.reject(new Error('expired acknowledgement'));
      await ack.promise.catch(() => undefined);

      expect(onButtonInteraction).not.toHaveBeenCalled();
      await gateway.destroy();
    },
  );
});

describe('discord gateway guild messages', () => {
  function harness() {
    const onDmMessage = vi.fn();
    const onGuildMessage = vi.fn();
    const gateway = createDiscordGateway({
      onButtonInteraction: vi.fn(),
      onDmMessage,
      onGuildMessage,
      onStatus: vi.fn(),
    });
    return { gateway, onDmMessage, onGuildMessage };
  }
  const guildMessage = (overrides: Record<string, unknown> = {}) => ({
    id: 'm1',
    guildId: 'g1',
    system: false,
    webhookId: null,
    type: 0,
    author: { id: 'u1', bot: false },
    channel: { type: 0 },
    ...overrides,
  });

  it('requests only the standard GuildMessages intent, never MessageContent', async () => {
    const { gateway } = harness();
    await gateway.connect('token');
    const intents = discordMock.MockDiscordClient.instances[0].options.intents as number[];

    expect(intents).toEqual([1, 512, 4096]);
    expect(discordMock.MockDiscordClient.instances[0].options.allowedMentions).toEqual({
      parse: [],
      repliedUser: false,
    });
    await gateway.destroy();
  });

  it('forwards text channels and their threads including other bots, while ignoring other parents, self, webhooks, DM bots and system messages', async () => {
    const { gateway, onDmMessage, onGuildMessage } = harness();
    await gateway.connect('token');
    const client = discordMock.MockDiscordClient.instances[0];

    client.emit('messageCreate', guildMessage({ id: 'text' }));
    client.emit('messageCreate', guildMessage({ id: 'thread', channel: { type: 11, parent: { type: 0 } } }));
    client.emit('messageCreate', guildMessage({ id: 'private-thread', channel: { type: 12, parent: { type: 0 } } }));
    client.emit('messageCreate', guildMessage({ id: 'forum-post', channel: { type: 11, parent: { type: 15 } } }));
    client.emit('messageCreate', guildMessage({ id: 'announcement-thread', channel: { type: 10, parent: { type: 5 } } }));
    client.emit('messageCreate', guildMessage({ id: 'unknown-parent', channel: { type: 11, parent: null } }));
    client.emit('messageCreate', guildMessage({ id: 'voice', channel: { type: 2 } }));
    client.emit('messageCreate', guildMessage({ id: 'forum', channel: { type: 15 } }));
    client.emit('messageCreate', guildMessage({ id: 'bot', author: { id: 'u2', bot: true } }));
    client.emit('messageCreate', guildMessage({ id: 'bot', author: { id: 'u2', bot: true } }));
    client.emit('messageCreate', guildMessage({ id: 'self', author: { id: 'bot-id', bot: false } }));
    client.emit('messageCreate', guildMessage({ id: 'self-bot', author: { id: 'bot-id', bot: true } }));
    client.emit('messageCreate', guildMessage({ id: 'hook', webhookId: 'w1' }));
    client.emit('messageCreate', guildMessage({ id: 'bot-hook', webhookId: 'w2', author: { id: 'u2', bot: true } }));
    client.emit('messageCreate', guildMessage({ id: 'sys', system: true, type: 18 }));
    client.emit('messageCreate', guildMessage({ id: 'noguild', guildId: null }));
    client.emit('messageCreate', { id: 'dm-bot', author: { id: 'u2', bot: true }, channel: { type: 1 } });
    client.emit('messageCreate', { id: 'dm-self', author: { id: 'bot-id', bot: true }, channel: { type: 1 } });

    expect(onGuildMessage.mock.calls.map(([m]) => (m as { id: string }).id)).toEqual(['text', 'thread', 'private-thread', 'bot']);
    expect(onDmMessage).not.toHaveBeenCalled();
    await gateway.destroy();
  });

  it('delivers a replayed guild message once and routes DMs separately', async () => {
    const { gateway, onDmMessage, onGuildMessage } = harness();
    await gateway.connect('token');
    const client = discordMock.MockDiscordClient.instances[0];

    client.emit('messageCreate', guildMessage({ id: 'replay' }));
    client.emit('messageCreate', guildMessage({ id: 'replay' }));
    client.emit('messageCreate', { id: 'dm', author: { id: 'u1', bot: false }, channel: { type: 1 } });

    expect(onGuildMessage).toHaveBeenCalledTimes(1);
    expect(onDmMessage).toHaveBeenCalledTimes(1);
    await gateway.destroy();
  });
});

it('does not dial a destroyed SDK shard from scheduled recovery', async () => {
  const { DefaultWebSocketManagerOptions, WebSocketShard, WebSocketShardDestroyRecovery } =
    await import('@discordjs/ws');
  const { createRequire, syncBuiltinESMExports } = await import('node:module');
  const timers: typeof import('node:timers/promises') = createRequire(import.meta.url)('node:timers/promises');
  const originalDelay = timers.setTimeout;
  const releaseBackoff = Promise.withResolvers<void>();
  const delay = vi.spyOn(timers, 'setTimeout').mockImplementation((ms, value, options) =>
    ms === 500 ? releaseBackoff.promise.then(() => value) : originalDelay(ms, value, options));
  syncBuiltinESMExports();
  try {
    const socket = {
      readyState: 3,
      onerror: null as ((event: { error: Error }) => void) | null,
    };
    const createWebSocket = vi.fn(() => socket as unknown as import('ws').WebSocket);
    const shard = new WebSocketShard({
      options: {
        ...DefaultWebSocketManagerOptions,
        token: 'synthetic-gateway-token',
        intents: 0,
        createWebSocket,
        shardCount: 1,
        gatewayInformation: {
          url: 'wss://discord-fixture.invalid',
          shards: 1,
          session_start_limit: { total: 1, remaining: 1, reset_after: 0, max_concurrency: 1 },
        },
      },
      retrieveSessionInfo: () => null,
      updateSessionInfo: () => undefined,
      waitForIdentify: async () => {},
    }, 0);
    const handshakeError = new Error('synthetic proxy rejection');
    const login = expect(shard.connect()).rejects.toBe(handshakeError);
    await Promise.resolve();
    expect(createWebSocket).toHaveBeenCalledTimes(1);
    socket.onerror?.({ error: handshakeError });
    const recovering = shard.destroy({ recover: WebSocketShardDestroyRecovery.Resume });
    await login;
    await shard.destroy();
    expect(delay).toHaveBeenCalledWith(500);
    releaseBackoff.resolve();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(createWebSocket).toHaveBeenCalledTimes(1);
    } finally {
      await shard.destroy();
      await recovering;
    }
  } finally {
    releaseBackoff.resolve();
    delay.mockRestore();
    syncBuiltinESMExports();
  }
});


it.each(['CJS', 'ESM'] as const)('cancels a pending public SDK connect in %s', async entry => {
  const { createRequire } = await import('node:module');
  const sdk: typeof import('@discordjs/ws') = entry === 'CJS'
    ? createRequire(import.meta.url)('@discordjs/ws')
    : await import('@discordjs/ws');
  const { WebSocketShard, DefaultWebSocketManagerOptions } = sdk;
  const readStarted = Promise.withResolvers<void>();
  const previousSession = Promise.withResolvers<null>();
  const opened = Promise.withResolvers<void>();
  const identified = Promise.withResolvers<void>();
  const socket = {
    readyState: 1,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onmessage: null as ((event: { data: string }) => void) | null,
    close() { this.onclose?.(); },
    send(data: string) {
      if (JSON.parse(data).op === 2) identified.resolve();
    },
  };
  const createWebSocket = vi.fn(() => {
    opened.resolve();
    return socket as unknown as import('ws').WebSocket;
  });
  const retrieveSessionInfo = vi.fn<() => Promise<null> | null>()
    .mockImplementationOnce(() => {
      readStarted.resolve();
      return previousSession.promise;
    })
    .mockReturnValue(null);
  const shard = new WebSocketShard({
    options: {
      ...DefaultWebSocketManagerOptions,
      token: 'synthetic-gateway-token',
      intents: 0,
      createWebSocket,
      shardCount: 1,
      gatewayInformation: {
        url: 'wss://discord-fixture.invalid',
        shards: 1,
        session_start_limit: { total: 1, remaining: 1, reset_after: 0, max_concurrency: 1 },
      },
    },
    retrieveSessionInfo,
    updateSessionInfo: () => undefined,
    waitForIdentify: async () => {},
  }, 0);
  const listeners = () => [shard.listenerCount('ready'), shard.listenerCount('resumed')];
  const baseline = listeners();
  const nextTurn = () => new Promise<'pending'>(resolve => setImmediate(() => resolve('pending')));
  try {
    const first = shard.connect().then(() => 'ready', (error: unknown) => error);
    await readStarted.promise;
    await shard.destroy();
    const result = await Promise.race([first, nextTurn()]);
    if (result === 'pending') {
      previousSession.resolve(null);
      await nextTurn();
    }
    expect({ result, listeners: listeners(), sockets: createWebSocket.mock.calls.length }).toEqual({
      result: expect.objectContaining({ name: 'AbortError', code: 'ABORT_ERR' }),
      listeners: baseline,
      sockets: 0,
    });

    const next = shard.connect();
    await opened.promise;
    previousSession.resolve(null);
    await nextTurn();
    expect(createWebSocket).toHaveBeenCalledTimes(1);
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }) });
    await identified.promise;
    socket.onmessage?.({ data: JSON.stringify({
      op: 0, t: 'READY', s: 1, d: { session_id: 'fixture-session', resume_gateway_url: 'wss://discord-fixture.invalid' },
    }) });
    await next;
    expect(listeners()).toEqual(baseline);
  } finally {
    previousSession.resolve(null);
    await shard.destroy();
  }
});
