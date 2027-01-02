import { feishuMemberBinding } from '../../desktop/src/main/im/feishu/memberAccessCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createFeishuIM } from '@cindy/im';
import type { HostFeishuNotificationPort } from './agent/hostScheduleNotifierCore.js';
import { createHostFeishuRegistrationSource } from './agent/im-personal-sources.js';
import { hostOutbound } from './outbound.mjs';
import path from 'node:path';
import type { ImControlScope } from './im-control.js';
import type { createPersonalFeishuTransport } from '../../desktop/src/main/im/feishu/personalTransport.js';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.js';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createSerializedConnectionLifecycle } from '../../desktop/src/main/im/connectionLifecycle.js';
import { personalFeishuReply } from '../../desktop/src/main/im/shared/botImConnectionStore.js';
import { imChatMembersAllowed } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { imChatMemberSettingsBotId } from '../../desktop/src/main/im/shared/guestGate.js';
import type { ImChatSource } from '../../desktop/src/main/im/shared/chatSources.js';
import { sendFeishuSessionNotification } from '../../desktop/src/main/im/feishu/notificationOrigin.js';
import { cachedFeishuGroupAvatar, feishuBotGroups } from '../../desktop/src/main/im/feishu/groupList.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { isFeishuAppId } from '../../desktop/src/shared/feishuAppId.js';
import type { createCredentialStore } from './credentials/store.mjs';

type Feishu = ReturnType<typeof createPersonalFeishuTransport>;
type ImHost = Parameters<typeof createPersonalFeishuTransport>[0];

export interface HostFeishuPorts {
  profileDir: string;
  ownerRoot: string;
  ownerId: string;
  credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
  isCurrent(): boolean;
  assertWritable(): void;
  media: ImHost['media'];
  files: ImHost['files'];
  attach(im: Feishu): { drain(): Promise<void>; unregister(): void };
  onDisconnect?(): void;
  onStatusInvalidated?(): void;
  createIm?: typeof createPersonalFeishuTransport;
}

const storedAppId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const safeOwnerOpenId = (value: unknown): value is string =>
  typeof value === 'string' && /^ou_[A-Za-z0-9_-]{1,128}$/.test(value);

export function createHostFeishu(ports: HostFeishuPorts) {
  const log = createLogger('host:feishu');
  const available = () => {
    if (!ports.isCurrent()) return false;
    try { ports.assertWritable(); return true; } catch { return false; }
  };
  const createSecrets = (readOnlyRecovery: boolean) => createOwnerScopedImSecretStore({
    readOnlyRecovery,
    userDataDir: () => ports.profileDir,
    ownerStorageKey: () => available() ? dataOwnerStorageKey(ports.ownerId) : null,
    isAvailable: available,
    encrypt: value => ports.credentials.encrypt(value),
    decrypt: value => ports.credentials.decrypt(value),
  }).secrets;
  const secrets = createSecrets(false);
  const readStatusSecret = createSecrets(true).read;
  const safeLog: NonNullable<ImHost['createLogger']> = () => {
    const scoped = createLogger('host:feishu-transport');
    return {
      trace() {}, debug() {},
      info: () => scoped.info('Feishu transport event'),
      warn: () => scoped.warn('Feishu transport warning'),
      error: () => scoped.error('Feishu transport error'),
      fatal: () => scoped.error('Feishu transport failure'),
    };
  };
  type Run = { check(): void; status(payload: unknown): void };
  const runs = new AsyncLocalStorage<Run>();
  const registration = createHostFeishuRegistrationSource();
  const host: ImHost = {
    secrets,
    ipc: { throwIpcError, handle: registration.handle, broadcast(channel, payload) {
      const run = runs.getStore();
      if (!run || channel !== 'feishuBot:registration-status') return;
      try { run.check(); } catch { return; }
      run.status(payload);
    } },
    paths: { feishuMediaDir: path.join(ports.profileDir, 'cc-agent', 'feishu-media') },
    media: ports.media,
    files: ports.files,
    async httpPostForm(url, form) {
      const run = runs.getStore();
      if (!run) throwIpcError('PRECONDITION_FAILED', 'No active Feishu registration');
      run.check();
      const { response, release } = await hostOutbound.guardedOutboundFetch(url,
        { method: 'POST', body: form, redirect: 'error' }, run.check, undefined, run.check);
      try {
        const body: unknown = await response.json();
        run.check();
        return { status: response.status, body };
      } finally { await release(); }
    },
    createLogger: safeLog,
  };
  const closeController = new AbortController();
  const assertOwner = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
  };
  const assertCurrent = () => {
    assertOwner();
    ports.assertWritable();
  };
  const assertRunning = () => {
    closeController.signal.throwIfAborted();
    assertCurrent();
    if (!lifecycle.isStarted()) throwIpcError('PRECONDITION_FAILED', 'Feishu is paused');
  };
  const im = (ports.createIm ?? ((h, opts) => createFeishuIM(h, { ...opts, ipc: true, registerAsDefault: false, redactRestErrors: true })))(host, {
    shouldAnnounceLifecycle: () => available() && lifecycle.isStarted(),
    directTopics: () => ports.isCurrent() && personalFeishuReply()?.directTopics === true,
    resultOnlyReplies: () => ports.isCurrent() && personalFeishuReply()?.progressCard === false,
    reactionsEnabled: () => ports.isCurrent() && personalFeishuReply()?.reactions !== false,
    guests: chatId => imChatMembersAllowed(
      'feishu', imChatMemberSettingsBotId('feishu', im.getBotAppId() ?? '', ports.ownerRoot), chatId, ports.ownerRoot),
    requestGuard: { signal: closeController.signal, assertCurrent: assertRunning },
  });
  const attached = ports.attach(im);
  const unsubscribe = ports.onStatusInvalidated && im.onSettingsStateChange(ports.onStatusInvalidated);
  let initialized = false;
  const lifecycle = createSerializedConnectionLifecycle({
    async startConnection() {
      if (!initialized) { initialized = true; await im.init(); }
      else if (secrets.read('feishu_bot_app_id')) await im.reconnect();
    },
    beforeStopConnection: () => attached.drain(),
    stopConnection: () => im.pause(),
    onStartError: () => log.warn('Feishu connection could not start'),
  });
  const mutate = <T>(action: () => Promise<T>, assertDelivery?: () => void) => lifecycle.runWhileStarted(async () => {
    assertCurrent();
    const result = await action();
    assertOwner();
    if (assertDelivery) assertDelivery();
    else ports.assertWritable();
    return result;
  });
  const project = (nativeClient = false) => {
    const status = im.getStatus();
    const appId = readStatusSecret('feishu_bot_app_id');
    const appSecret = readStatusSecret('feishu_bot_app_secret');
    const service = readStatusSecret('feishu_bot_service');
    const ownerOpenId = im.getOwnerOpenId();
    return {
      status: { kind: status.kind, ...(status.kind === 'error' ? { code: 'FEISHU_CONNECTION_FAILED' } : {}) },
      appId: appSecret && storedAppId(appId) ? appId : null,
      service: service === 'lark' ? 'lark' as const : 'feishu' as const,
      ownerConfigured: Boolean(ownerOpenId),
      ...(nativeClient ? { ownerOpenId: safeOwnerOpenId(ownerOpenId) ? ownerOpenId : null } : {}),
    };
  };
  return {
    isConnected: () => available() && im.getStatus().kind === 'connected',
    regionalRegistration(check: () => void, status: Run['status']) {
      check();
      im.registerIpc();
      const invoke = registration.registration();
      if (!invoke) throwIpcError('PRECONDITION_FAILED', 'Feishu registration is unavailable');
      return (channel: Parameters<typeof invoke>[0], payload: unknown) => lifecycle.runWhileStarted(async () => {
        check();
        const input = payload as { service?: unknown; runId?: unknown; assertWritable?: () => void } | null;
        const validate = () => { check(); input?.assertWritable?.(); };
        validate();
        const result = await runs.run({ check: validate, status }, () =>
          invoke(channel, { service: input?.service, runId: input?.runId, assertWritable: validate, assertRollback: check }));
        check();
        return result;
      });
    },
    personalFeishuIm(check: () => void) {
      check();
      return {
        getStatus() { check(); return im.getStatus(); },
        getOwnerOpenId() { check(); return im.getOwnerOpenId(); },
        getBotAppId() { check(); return im.getBotAppId(); },
      };
    },
    notifications(check: () => void): HostFeishuNotificationPort {
      check();
      const send = (action: () => Promise<unknown>, beforeSend?: () => Promise<void>) => lifecycle.runWhileStarted(async () => {
        check();
        assertCurrent();
        if (im.getStatus().kind !== 'connected') throw new Error('Feishu notification channel is not ready');
        await beforeSend?.();
        check();
        assertCurrent();
        return action();
      });
      return {
        ownerOpenId() { check(); return im.getOwnerOpenId(); },
        whenReady: () => lifecycle.runWhileStarted(async () => { check(); assertCurrent(); }),
        sendToOwner: (openId, markdown, beforeSend) => send(() => im.sendMarkdownText(openId, markdown), beforeSend),
        sendForSession: (sessionId, markdown, beforeSend) => send(() => sendFeishuSessionNotification(im, sessionId, markdown), beforeSend),
      };
    },
    chatSource(check: () => void): ImChatSource {
      check();
      return {
        botId() { check(); return im.getBotAppId() || null; },
        configuredBotId() { check(); return readStatusSecret('feishu_bot_app_id'); },
        connected() { check(); return im.getStatus().kind === 'connected'; },
        memberAccessBinding(create) { check(); return feishuMemberBinding(im, create); },
        async remote(refresh) {
          check();
          const groups = await feishuBotGroups(im, im.getBotAppId() ?? '', refresh);
          check();
          return groups;
        },
        cachedAvatar(botId, chatId) { check(); return cachedFeishuGroupAvatar(botId, chatId); },
      };
    },
    regionalPersonal(check: () => void, busy: () => boolean) {
      check();
      const run = (action: () => Promise<unknown>) => lifecycle.runWhileStarted(async () => {
        check();
        await action();
        check();
      });
      return {
        identity() { check(); return im.getBotAppId() ?? readStatusSecret('feishu_bot_app_id'); },
        isBusy() { check(); return busy(); },
        stop: () => run(() => im.pause()),
        start: () => run(() => im.reconnect(check)),
        clear: () => run(() => im.clearCredentials(check)),
      };
    },
    start: () => lifecycle.start(),
    pause: () => lifecycle.stop(),
    async close() {
      closeController.abort();
      try { await lifecycle.stop(); }
      finally { unsubscribe?.(); await im.dispose().finally(() => attached.unregister()); }
    },
    async listAdoptable() {
      const state = project();
      return { bots: available() && state.appId
        ? [{ channel: 'feishu' as const, identity: state.appId, service: state.service }]
        : [] };
    },
    async control(input: Record<string, unknown>, scope?: ImControlScope) {
      assertCurrent();
      if (input.action === 'list') return project(scope?.nativeClient);
      return mutate(async () => {
        const assertWritable = () => {
          assertCurrent();
          scope?.assertWritable();
        };
        assertWritable();
        switch (input.action) {
          case 'connect': {
            const { appId, appSecret, service, ownerOpenId } = input;
            if (!isFeishuAppId(appId) || typeof appSecret !== 'string' || !appSecret || appSecret.length > 512 ||
                /[\u0000-\u001f\u007f]/.test(appSecret) || (service !== 'feishu' && service !== 'lark') ||
                (ownerOpenId !== undefined && !safeOwnerOpenId(ownerOpenId))) {
              throwIpcError('INVALID_PARAMS', 'Invalid Feishu credentials');
            }
            const { verdict } = await im.saveCredentials({ appId, appSecret, service, ...(ownerOpenId ? { ownerOpenId } : {}) }, assertWritable);
            return { ...project(), verdict };
          }
          case 'remove':
            await im.clearCredentials(assertWritable);
            assertWritable();
            ports.onDisconnect?.();
            break;
          case 'reconnect': {
            const { verdict } = await im.reconnect(assertWritable);
            return { ...project(), verdict };
          }
          case 'set-lifecycle-announcement': {
            if (typeof input.enabled !== 'boolean') {
              throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
            }
            if (!im.setLifecycleAnnouncement(input.enabled)) {
              throwIpcError('PRECONDITION_FAILED', 'Feishu lifecycle preference could not be saved');
            }
            return { ok: true as const };
          }
          default:
            throwIpcError('INVALID_PARAMS', 'Unknown Feishu operation');
        }
        return project();
      }, input.action === 'connect' || input.action === 'reconnect' || input.action === 'set-lifecycle-announcement'
        ? scope?.assertDelivery
        : undefined);
    },
  };
}
