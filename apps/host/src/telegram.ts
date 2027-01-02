import path from 'node:path';
import type { ImControlScope } from './im-control.js';
import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.js';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createSerializedConnectionLifecycle } from '../../desktop/src/main/im/connectionLifecycle.js';
import { createPersonalTelegramTransport } from '../../desktop/src/main/im/telegram/personalTransport.js';
import { setTelegramGroupActivation } from '../../desktop/src/main/im/telegram/behaviorStore.js';
import { listTelegramKnownGroups } from '../../desktop/src/main/im/telegram/groupWindow.js';
import { imChatEntriesOfWindow, type ImChatSource } from '../../desktop/src/main/im/shared/chatSources.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { createOutboundTransport } from '../../desktop/src/main/maker-host/outbound-fetch.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { TelegramRemoteSource } from '../../desktop/src/main/device-link/telegramRemoteControl.js';
import type { createCredentialStore } from './credentials/store.mjs';
import { resolveHostOutboundProxy } from './outbound.mjs';

type ImHost = Parameters<typeof createPersonalTelegramTransport>[0];
type Transport = ReturnType<typeof createPersonalTelegramTransport>;
type Config = ReturnType<Transport['getConfigState']>;
type Status = ReturnType<Transport['getStatus']>;
type Options = Parameters<typeof createPersonalTelegramTransport>[1];

const telegramOutbound = createOutboundTransport(url => resolveHostOutboundProxy(new URL(url).origin),
  createLogger('host:telegram-outbound'));

export interface HostTelegramPorts {
  profileDir: string;
  ownerId: string;
  credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
  isCurrent(): boolean;
  assertWritable(): void;
  attach(transport: Transport): { drain(): Promise<void>; unregister(): void };
  behavior: Options['behavior'];
  resolveImageUrl: Options['resolveImageUrl'];
  media: ImHost['media'];
  files: ImHost['files'];
  onDisconnect?(): void;
  onStatusInvalidated?(): void;
  fetch?: typeof fetch;
}

const projectStatus = (status: Status) => ({
  kind: status.kind,
  appId: 'appId' in status && /^\d{1,20}$/.test(status.appId) ? status.appId : null,
  code: status.kind === 'error' ? status.code ?? null : null,
});

function projectConfig(state: Config, nativeClient?: boolean) {
  const username = state.botUsername;
  return {
    status: projectStatus(state.status),
    botUsername: username && /^[A-Za-z0-9_]{1,32}$/.test(username) ? username : null,
    ownerConfigured: Boolean(state.ownerUserId),
    ...(nativeClient && { ownerUserId: state.ownerUserId && /^\d{1,20}$/.test(state.ownerUserId) ? state.ownerUserId : null }),
    ...(state.saveErrorStatus && { saveErrorStatus: projectStatus(state.saveErrorStatus) }),
    ...(state.saveTimedOut && { saveTimedOut: true }),
  };
}

export function createHostTelegram(ports: HostTelegramPorts) {
  const log = createLogger('host:telegram');
  const available = () => {
    if (!ports.isCurrent()) return false;
    try { ports.assertWritable(); return true; } catch { return false; }
  };
  const { secrets } = createOwnerScopedImSecretStore({
    userDataDir: () => ports.profileDir,
    ownerStorageKey: () => available() ? dataOwnerStorageKey(ports.ownerId) : null,
    isAvailable: available,
    readOnlyRecovery: true,
    encrypt: plaintext => ports.credentials.encrypt(plaintext),
    decrypt: ciphertext => ports.credentials.decrypt(ciphertext),
  });
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const transport = createPersonalTelegramTransport({
    secrets,
    ipc: { throwIpcError, handle() {}, broadcast() {} },
    paths: { feishuMediaDir: path.join(ports.profileDir, 'cc-agent', 'feishu-media') },
    media: ports.media,
    files: ports.files,
    async httpPostForm() { throw new Error('Form request is unavailable for Telegram'); },
    createLogger,
  }, {
    ipc: false,
    translate: key => t(key),
    behavior: ports.behavior,
    resolveImageUrl: ports.resolveImageUrl,
    expiredCardNotice: () => t('imBot.text.telegram.expiredCardNotice'),
    fetch: ports.fetch ?? ((input, init) => telegramOutbound.outboundFetch(String(input), { ...init, redirect: 'error' })),
  });
  const attached = ports.attach(transport);
  const unsubscribe = ports.onStatusInvalidated && transport.onStatusChange(() => ports.onStatusInvalidated?.());
  const lifecycle = createSerializedConnectionLifecycle({
    startConnection: () => transport.init(),
    beforeStopConnection: () => attached.drain(),
    stopConnection: () => transport.dispose(),
    onStartError: () => log.warn('Telegram connection could not start'),
  });
  const assertCurrent = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
    ports.assertWritable();
  };
  const mutate = <T>(operation: () => Promise<T>, checkAfter = true) => lifecycle.runWhileStarted(async () => {
    assertCurrent();
    const result = await operation();
    if (checkAfter) assertCurrent();
    return result;
  });
  const source: TelegramRemoteSource = {
    getStatus() {
      const status = transport.getStatus();
      return status.kind === 'error' ? { ...status, reason: 'Telegram connection failed' } : status;
    },
    goOffline: (expectedAppId, assertAllowed) => mutate(async () => {
      assertAllowed?.();
      if (expectedAppId !== undefined && projectStatus(transport.getStatus()).appId !== expectedAppId)
        throwIpcError('PRECONDITION_FAILED', 'Telegram bot changed since the status probe');
      await transport.goOffline();
    }),
    goOnline: () => mutate(() => transport.goOnline()),
  };
  return {
    regionalPersonal(check: () => void, busy: () => boolean) {
      check();
      const run = (action: () => Promise<unknown>) => lifecycle.runWhileStarted(async () => {
        check();
        await action();
        check();
      });
      return {
        identity() { check(); const name = transport.getConfigState().botUsername; return name ? `@${name}` : null; },
        isBusy() { check(); return busy(); },
        stop: () => run(() => transport.goOffline(undefined, check)),
        start: () => run(() => transport.goOnline(check)),
        clear: () => run(() => transport.disconnect(check)),
      };
    },
    telegramContextId(check: () => void) { check(); return transport.botContextId; },
    chatSource(check: () => void): ImChatSource {
      check();
      return {
        botId() { check(); return transport.botContextId || null; },
        connected() { check(); return transport.getStatus().kind === 'connected'; },
        async known(botId) {
          check();
          const rows = await listTelegramKnownGroups(botId);
          check();
          return imChatEntriesOfWindow(rows);
        },
        members: {
          get(chatId) { check(); return transport.groupApprovalOf(chatId) === 'approved'; },
          set(chatId, on, name) { check(); return transport.setGroupApproval(chatId, on, name); },
        },
        groupActivation: {
          get(chatId) { check(); return ports.behavior?.().groupActivation?.[chatId] === 'always' ? 'always' : 'mention'; },
          set(chatId, mode) { check(); ports.assertWritable(); setTelegramGroupActivation(chatId, mode); },
        },
      };
    },
    start: () => lifecycle.start(),
    pause: () => lifecycle.stop(),
    async close() {
      try { await lifecycle.stop(); } finally { unsubscribe?.(); attached.unregister(); }
    },
    source: () => ports.isCurrent() ? source : null,
    async listAdoptable() {
      const state = projectConfig(transport.getConfigState());
      return { bots: available() && transport.hasSavedConfiguration()
        ? [{ channel: 'telegram' as const, identity: state.botUsername ? `@${state.botUsername}` : null }]
        : [] };
    },
    async control(input: Record<string, unknown>, scope?: ImControlScope) {
      assertCurrent();
      if (input.action === 'list') return projectConfig(transport.getConfigState(), scope?.nativeClient);
      return mutate(async () => {
        const check = () => { assertCurrent(); scope?.assertWritable(); };
        check();
        switch (input.action) {
          case 'connect':
            if (typeof input.token !== 'string' || !/^\d{1,20}:[A-Za-z0-9_-]{1,256}$/.test(input.token) ||
              typeof input.ownerUserId !== 'string' || !/^\d{1,20}$/.test(input.ownerUserId)) {
              throwIpcError('INVALID_PARAMS', 'Invalid Telegram credentials');
            }
            const config = await transport.setConfig({ token: input.token, ownerUserId: input.ownerUserId }, check);
            return projectConfig(config, scope?.nativeClient);
          case 'remove':
            await transport.disconnect(check);
            check();
            ports.onDisconnect?.();
            break;
          case 'online':
            await transport.goOnline(check);
            break;
          case 'offline':
            await transport.goOffline(undefined, check);
            break;
          case 'sync-profile': {
            if (typeof input.name !== 'string') {
              throwIpcError('INVALID_PARAMS', 'Invalid Telegram bot name');
            }
            const synced = await transport.syncBotProfileName(input.name);
            check();
            return { synced };
          }
          default:
            throwIpcError('INVALID_PARAMS', 'Unknown Telegram operation');
        }
        return projectConfig(transport.getConfigState(), scope?.nativeClient);
      }, input.action !== 'connect');
    },
  };
}
