import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ImControlScope } from './im-control.js';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.js';
import { createSerializedConnectionLifecycle } from '../../desktop/src/main/im/connectionLifecycle.js';
import { createPersonalDiscordChannelAccess } from '../../desktop/src/main/im/discord/channelAccessCore.js';
import { createDiscordFinalTextStorage } from '../../desktop/src/main/im/discord/finalTextStorageCore.js';
import { openDiscordWebSocket } from '../../desktop/src/main/im/discord/gatewaySocket.js';
import { createPersonalDiscordTransport } from '../../desktop/src/main/im/discord/personalTransport.js';
import { imChatMembersAllowed } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { imChatMemberSettingsBotId } from '../../desktop/src/main/im/shared/guestGate.js';
import type { ImChatEntry, ImChatSource } from '../../desktop/src/main/im/shared/chatSources.js';
import { isDiscordLaneEnabled } from '@cindy/im';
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
type MakeRequest = Parameters<NonNullable<NonNullable<Options['gatewayOptions']>['makeRequest']>>[2];
const TOKEN_KEY = 'discord-bot-token';
const USER_KEY = 'discord-owner-user-id';
const AUTOMATIC = { announce: false } as const;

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
  onStatusInvalidated?(): void;
  makeRequest?: MakeRequest;
}

const appIdPattern = /^\d{17,20}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && appIdPattern.test(value);
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,512}$/.test(value);

function requestDiscord(
  url: Parameters<MakeRequest>[0],
  init: Parameters<MakeRequest>[1],
  assertCurrent: () => void,
  onProxyConnectRefused: (status: number) => void,
): ReturnType<MakeRequest> {
  const target = new URL(url);
  if (target.origin !== 'https://discord.com' || target.username || target.password)
    throw new Error('Unexpected Discord REST origin');
  const response = hostOutbound.outboundFetch(target, {
    method: init.method, headers: new Headers(init.headers as HeadersInit), body: init.body as RequestInit['body'],
    signal: init.signal, redirect: 'error',
  }, assertCurrent, onProxyConnectRefused);
  return response as ReturnType<MakeRequest>;
}

export function createHostDiscord(ports: HostDiscordPorts) {
  const log = createLogger('host:discord');
  const assertOwner = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
  };
  const assertCurrent = () => {
    assertOwner();
    ports.assertWritable();
  };
  let released = false;
  const connection = createSerializedConnectionLifecycle({
    startConnection: () => { released = false; return im.init(AUTOMATIC); },
    beforeStopConnection: () => attached.drain(),
    stopConnection: () => im.dispose(AUTOMATIC),
    onStartError: () => log.warn('Discord connection could not start'),
  });
  const assertStarted = () => {
    if (!connection.isStarted()) throwIpcError('PRECONDITION_FAILED', 'Discord is paused');
  };
  const assertRunning = () => {
    assertCurrent();
    assertStarted();
  };
  const available = () => {
    try { assertRunning(); return true; } catch { return false; }
  };
  const { secrets, revision } = createOwnerScopedImSecretStore({
    userDataDir: () => ports.profileDir,
    ownerStorageKey: () => available() ? dataOwnerStorageKey(ports.ownerId) : null,
    isAvailable: available,
    readOnlyRecovery: true,
    encrypt: value => ports.credentials.encrypt(value),
    decrypt: value => ports.credentials.decrypt(value),
  });
  const access = createPersonalDiscordChannelAccess(
    () => path.join(ports.ownerRoot, 'discord-channel-access.json'),
    log,
    { logReadErrorDetails: false },
  );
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
    admitMember: lane => imChatMembersAllowed(
      'discord', imChatMemberSettingsBotId('discord', im.botContextId, ports.ownerRoot), `${lane.guildId}/${lane.channelId}`, ports.ownerRoot),
    expiredCardNotice: () => t('imBot.text.discord.expiredCardNotice'),
    ownerOnlyCardNotice: () => t('settings.discordBot.channels.ownerOnlyCardNotice'),
    lifecycleAnnouncementDefault: false,
    automaticLifecycleNotices: false,
    ownerNoticeText: phase => t(`settings.discordBot.ownerNotice.${phase}`),
    gatewayOptions: {
      makeRequest: (url, init) => {
        assertRunning();
        if (ports.makeRequest) return ports.makeRequest(url, init);
        return requestDiscord(url, init, assertRunning,
          status => log.warn(`Discord REST proxy refused CONNECT (HTTP ${status})`));
      },
      createWebSocket: (url, options, isCurrent) => {
        const expected = connectionId;
        return openDiscordWebSocket(url, options, createHostWebSocketAgent, () => {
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
  const unsubscribe = ports.onStatusInvalidated && im.onStatusChange(() => ports.onStatusInvalidated?.());
  let connectionId = randomUUID();
  const mutate = <T>(action: () => Promise<T>, assertDelivery?: (() => void) | null) => connection.runWhileStarted(async () => {
    assertRunning();
    const result = await action();
    if (assertDelivery === undefined) assertRunning();
    else if (assertDelivery) {
      assertOwner();
      assertStarted();
      assertDelivery();
    }
    return result;
  });
  const project = (state = im.getConfigState(), nativeClient?: boolean) => {
    const appId = validId(im.botContextId) ? im.botContextId : null;
    const status = state.status.kind === 'error'
      ? { kind: state.status.kind, reason: 'Discord connection failed' } : { kind: state.status.kind };
    return {
      status, appId, connectionId: appId ? connectionId : null,
      configured: Boolean(secrets.read(TOKEN_KEY)),
      ...(nativeClient && {
        ownerUserId: validId(state.ownerUserId) ? state.ownerUserId : null,
        lifecycleAnnouncement: im.getLifecycleAnnouncement(),
      }),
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
    personalDiscordIm(check: () => void) {
      check();
      assertRunning();
      return {
        im,
        assertCurrent() {
          check();
          assertRunning();
        },
      };
    },
    chatSource(check: () => void): ImChatSource {
      check();
      return {
        botId() { check(); return im.botContextId || null; },
        connected() { check(); return im.getStatus().kind === 'connected'; },
        async remote() {
          check();
          const enabled = access.channelAccess.read();
          return im.listGuilds().flatMap(guild => guild.channels
            .filter(channel => isDiscordLaneEnabled(enabled, { guildId: guild.id, channelId: channel.id }))
            .map((channel): ImChatEntry => ({
              chatId: `${guild.id}/${channel.id}`,
              name: `${guild.name} #${channel.name}`,
              avatarUrl: null,
              kind: 'channel',
            })));
        },
      };
    },
    regionalPersonal(check: () => void, busy: () => boolean) {
      check();
      const run = (action: () => Promise<unknown>) => connection.runWhileStarted(async () => {
        check();
        await action();
        check();
      });
      return {
        identity() { check(); return im.getStatus().kind === 'connected' ? im.botContextId || null : null; },
        isBusy() { check(); return busy(); },
        stop: () => run(async () => { released = true; await im.dispose(AUTOMATIC); }),
        start: () => run(async () => {
          if (!released) return im.reconnect(check, AUTOMATIC);
          try { await im.initChecked(check, AUTOMATIC); } catch (error) { await im.dispose(AUTOMATIC); throw error; }
          released = false;
        }),
        clear: () => run(() => im.disconnect(check)),
      };
    },
    start: () => connection.start(),
    pause() {
      connectionId = randomUUID();
      return connection.stop();
    },
    async close() {
      try { await connection.stop(); } finally { unsubscribe?.(); attached.unregister(); }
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
    async control(input: Record<string, unknown>, scope?: ImControlScope) {
      assertRunning();
      const state = () => project(im.getConfigState(), scope?.nativeClient);
      if (input.action === 'list') return state();
      if (input.action === 'channels') return im.getStatus().kind === 'connected'
        ? { ...state(), ...listChannels(connectionId) } : { ...state(), guilds: [] };
      if (input.action === 'channel-access') return im.getChannelAccess();
      return mutate(async () => {
        const check = () => { assertRunning(); scope?.assertWritable(); };
        check();
        switch (input.action) {
          case 'set-channel-access':
            return im.setChannelAccess(input.access);
          case 'connect': {
            if (!validToken(input.token) || !validId(input.ownerUserId))
              throwIpcError('INVALID_PARAMS', 'Invalid Discord credentials');
            const result = await im.setConfig({ token: input.token, ownerUserId: input.ownerUserId }, check, assertRunning);
            if (result.status.kind === 'connected' && !result.saveErrorStatus) connectionId = randomUUID();
            return project(result, scope?.nativeClient);
          }
          case 'reconnect':
            return project(await im.reconnect(check, { announce: true }), scope?.nativeClient);
          case 'set-lifecycle-announcement': {
            if (typeof input.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
            const ok = im.setLifecycleAnnouncement(input.enabled);
            return { ok, lifecycleAnnouncement: im.getLifecycleAnnouncement() };
          }
          case 'remove':
            await im.disconnect(check);
            check();
            if (secrets.readResult?.(TOKEN_KEY).kind !== 'missing' || secrets.readResult?.(USER_KEY).kind !== 'missing')
              throwIpcError('PRECONDITION_FAILED', 'Discord credentials could not be removed');
            connectionId = randomUUID();
            ports.onDisconnect?.();
            return state();
          default:
            throwIpcError('INVALID_PARAMS', 'Unknown Discord operation');
        }
      }, input.action === 'connect' ? null
        : input.action === 'set-channel-access' || input.action === 'set-lifecycle-announcement' ? scope?.assertDelivery : undefined);
    },
  };
}
