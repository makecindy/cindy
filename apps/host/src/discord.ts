import { randomUUID } from 'node:crypto';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import WebSocket, { type ClientOptions } from 'ws';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.js';
import { createSerializedConnectionLifecycle } from '../../desktop/src/main/im/connectionLifecycle.js';
import { createPersonalDiscordChannelAccess } from '../../desktop/src/main/im/discord/channelAccessCore.js';
import { createDiscordFinalTextStorage } from '../../desktop/src/main/im/discord/finalTextStorageCore.js';
import { createPersonalDiscordTransport } from '../../desktop/src/main/im/discord/personalTransport.js';
import { imChatMembersAllowed } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { BOT_IM_DISCORD_ACCESS_VERSION, type BotImDiscordChannelsPayload } from '../../desktop/src/shared/botImConnection.js';
import type { createCredentialStore } from './credentials/store.mjs';
import { createHostWebSocketAgent, hostOutbound } from './outbound.mjs';

type Discord = ReturnType<typeof createPersonalDiscordTransport>;
type ImHost = Parameters<typeof createPersonalDiscordTransport>[0];
type Options = Parameters<typeof createPersonalDiscordTransport>[1];
type MakeRequest = NonNullable<NonNullable<Options['gatewayOptions']>['makeRequest']>;
const TOKEN_KEY = 'discord-bot-token';
const USER_KEY = 'discord-owner-user-id';

export interface HostDiscordPorts {
  profileDir: string;
  ownerRoot: string;
  ownerId: string;
  credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
  isCurrent(): boolean;
  assertWritable(): void;
  media: ImHost['media'];
  files: ImHost['files'];
  resolveImageUrl: Options['resolveImageUrl'];
  attach(im: Discord): { drain(): Promise<void>; unregister(): void };
  onDisconnect?(): void;
  /** Direct SDK HTTP calls to a loopback fixture. The real SDK opens the supplied Gateway URL. */
  makeRequest?: MakeRequest;
}

const appIdPattern = /^\d{17,20}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && appIdPattern.test(value);
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,512}$/.test(value);

function requestDiscord(url: Parameters<MakeRequest>[0], init: Parameters<MakeRequest>[1], assertCurrent: () => void): ReturnType<MakeRequest> {
  const target = new URL(url);
  if (target.origin !== 'https://discord.com' || target.username || target.password)
    throw new Error('Unexpected Discord REST origin');
  const response = hostOutbound.outboundFetch(target, {
    method: init.method, headers: new Headers(init.headers as HeadersInit), body: init.body as RequestInit['body'],
    signal: init.signal, redirect: 'error',
  }, assertCurrent);
  // The SDK uses the response's fetch-standard methods across undici versions.
  return response as ReturnType<MakeRequest>;
}

function openDiscordWebSocket(url: string, socketOptions: ClientOptions, assertActive: () => void): WebSocket {
  const agent = new URL(url).protocol === 'wss:' ? new HttpsAgent() : new HttpAgent();
  const connectDirect = agent.createConnection.bind(agent);
  // Give the SDK a socket synchronously. Resolve the route at the actual dial so
  // ws owns timeouts, connection errors and retries even while resolution is pending.
  agent.createConnection = (options, callback) => {
    if (!callback) throw new Error('Discord Gateway socket requires an Agent callback');
    const done = callback as (error: Error | null, socket?: Duplex) => void;
    const finish = (error: Error | null, socket: Duplex) => {
      try {
        assertActive();
      } catch {
        socket?.destroy();
        done(new Error('Discord Gateway connection stopped'));
        return;
      }
      done(error, socket);
    };
    void (async () => {
      assertActive();
      const proxyAgent = await createHostWebSocketAgent(url);
      assertActive();
      const socket = proxyAgent ? proxyAgent.createConnection(options, finish) : connectDirect(options);
      if (socket) finish(null, socket);
    })().catch(() => done(new Error('Discord Gateway route unavailable')));
    return undefined;
  };
  const socket = new WebSocket(url, { ...socketOptions, agent });
  // SDK teardown can remove its listener before a pending dial reports failure.
  socket.on('error', () => {});
  return socket;
}

export function createHostDiscord(ports: HostDiscordPorts) {
  const log = createLogger('host:discord');
  const assertCurrent = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
    ports.assertWritable();
  };
  const connection = createSerializedConnectionLifecycle({
    startConnection: () => im.init(),
    beforeStopConnection: () => attached.drain(),
    stopConnection: () => im.dispose(),
    onStartError: () => log.warn('Discord connection could not start'),
  });
  const assertRunning = () => {
    assertCurrent();
    if (!connection.isStarted()) throwIpcError('PRECONDITION_FAILED', 'Discord is paused');
  };
  const available = () => {
    try { assertRunning(); return true; } catch { return false; }
  };
  const { secrets, revision } = createOwnerScopedImSecretStore({
    userDataDir: () => ports.profileDir,
    ownerStorageKey: () => available() ? dataOwnerStorageKey(ports.ownerId) : null,
    isAvailable: available,
    encrypt: value => ports.credentials.encrypt(value),
    decrypt: value => ports.credentials.decrypt(value),
  });
  const access = createPersonalDiscordChannelAccess(
    () => path.join(ports.ownerRoot, 'discord-channel-access.json'),
    log,
    { logReadErrorDetails: false },
  );
  // Discord errors can include SDK request metadata. Only fixed messages leave
  // the SDK/transport through Host logging and control responses.
  const safeLog: NonNullable<ImHost['createLogger']> = () => ({
    trace() {}, debug() {},
    info: () => log.info('Discord transport event'),
    warn: () => log.warn('Discord transport warning'),
    error: () => log.error('Discord transport error'),
    fatal: () => log.error('Discord transport failure'),
  });
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const im = createPersonalDiscordTransport({
    secrets,
    ipc: { throwIpcError, handle() {}, broadcast() {} },
    paths: {
      feishuMediaDir: path.join(ports.profileDir, 'cc-agent', 'feishu-media'),
      discordMediaDir: path.join(ports.profileDir, 'cc-agent', 'discord-media'),
    },
    media: ports.media,
    files: ports.files,
    async httpPostForm() { throw new Error('Form request is unavailable for Discord'); },
    createLogger: safeLog,
  }, {
    resolveImageUrl: ports.resolveImageUrl,
    channelAccess: access.channelAccess,
    admitMember: lane => imChatMembersAllowed('discord', im.botContextId, `${lane.guildId}/${lane.channelId}`, ports.ownerRoot),
    expiredCardNotice: () => t('imBot.text.discord.expiredCardNotice'),
    ownerOnlyCardNotice: () => t('settings.discordBot.channels.ownerOnlyCardNotice'),
    ownerNoticeText: phase => t(`settings.discordBot.ownerNotice.${phase}`),
    gatewayOptions: {
      makeRequest: (url, init) => {
        assertRunning();
        return ports.makeRequest ? ports.makeRequest(url, init) : requestDiscord(url, init, assertRunning);
      },
      createWebSocket: (url, options, isCurrent) => {
        const expected = connectionId;
        return openDiscordWebSocket(url, options, () => {
          assertRunning();
          if (expected !== connectionId || !isCurrent()) throw new Error('Discord Gateway connection changed');
        });
      },
      warn: () => log.warn('Discord Gateway warning'),
    },
    requestAttachment: (url, signal) => hostOutbound.guardedOutboundFetch(url, { signal, redirect: 'error' }, assertRunning),
    finalTextStorage: () => createDiscordFinalTextStorage({
      root: path.join(ports.ownerRoot, 'discord-final-text'),
      connectionKey: 'personal',
      secretPrefix: '',
      assertCurrent: assertRunning,
      secretRevision: revision,
      authorizationStamp: access.authorizationStamp,
    }),
  });
  const attached = ports.attach(im);
  let connectionId = randomUUID();
  const mutate = <T>(action: () => Promise<T>) => connection.runWhileStarted(async () => {
    assertRunning();
    const result = await action();
    assertRunning();
    return result;
  });
  const project = (state = im.getConfigState()) => {
    const appId = validId(im.botContextId) ? im.botContextId : null;
    const status = state.status.kind === 'error'
      ? { kind: state.status.kind, reason: 'Discord connection failed' } : { kind: state.status.kind };
    return {
      status, appId, connectionId: appId ? connectionId : null,
      configured: Boolean(secrets.read(TOKEN_KEY)),
      ...(state.saveErrorStatus ? { saveErrorStatus: { kind: 'error', reason: 'Discord credentials were rejected' } } : {}),
    };
  };
  const assertConnection = (expected: unknown) => {
    assertRunning();
    if (expected !== connectionId || !validId(im.botContextId) || im.getStatus().kind !== 'connected')
      throwIpcError('PRECONDITION_FAILED', 'Discord connection changed');
  };
  const listChannels = (expected: unknown): BotImDiscordChannelsPayload => {
    assertConnection(expected);
    // Guild and channel names come from the platform and can contain arbitrary text.
    const token = secrets.read(TOKEN_KEY);
    const withoutToken = (value: string) => token ? value.replaceAll(token, '') : value;
    return {
      connectionId, accessVersion: BOT_IM_DISCORD_ACCESS_VERSION, online: true,
      guilds: im.listGuilds().map(guild => ({ ...guild, name: withoutToken(guild.name),
        channels: guild.channels.map(channel => ({ ...channel, name: withoutToken(channel.name) })) })),
      access: im.getChannelAccess(),
    };
  };

  return {
    start: () => connection.start(),
    pause() {
      connectionId = randomUUID();
      return connection.stop();
    },
    async close() {
      try { await connection.stop(); } finally { attached.unregister(); }
    },
    async listAdoptable() {
      if (!available() || !secrets.read(TOKEN_KEY)) return { bots: [] };
      return { bots: [{ channel: 'discord' as const, identity: project().appId }] };
    },
    readStatus() { assertRunning(); return project(); },
    listChannels,
    setChannelAccess(expected: unknown, value: unknown, assertAllowed: () => void) {
      return mutate(async () => {
        assertAllowed();
        assertConnection(expected);
        im.setChannelAccess(value);
        return listChannels(expected);
      });
    },
    async control(input: Record<string, unknown>) {
      assertRunning();
      if (input.action === 'list') return project();
      return mutate(async () => {
        switch (input.action) {
          case 'connect': {
            if (!validToken(input.token) || !validId(input.ownerUserId))
              throwIpcError('INVALID_PARAMS', 'Invalid Discord credentials');
            const result = await im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
            if (result.status.kind === 'connected' && !result.saveErrorStatus) connectionId = randomUUID();
            return project(result);
          }
          case 'reconnect':
            return project(await im.reconnect());
          case 'remove':
            await im.disconnect();
            assertCurrent();
            if (secrets.readResult?.(TOKEN_KEY).kind !== 'missing' || secrets.readResult?.(USER_KEY).kind !== 'missing')
              throwIpcError('PRECONDITION_FAILED', 'Discord credentials could not be removed');
            connectionId = randomUUID();
            ports.onDisconnect?.();
            return project();
          default:
            throwIpcError('INVALID_PARAMS', 'Unknown Discord operation');
        }
      });
    },
  };
}
