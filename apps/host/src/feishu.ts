import path from 'node:path';
import type { ImControlScope } from './im-control.js';
import { createPersonalFeishuTransport } from '../../desktop/src/main/im/feishu/personalTransport.js';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.js';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createSerializedConnectionLifecycle } from '../../desktop/src/main/im/connectionLifecycle.js';
import { personalFeishuReply } from '../../desktop/src/main/im/shared/botImConnectionStore.js';
import { imChatMembersAllowed } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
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
  const host: ImHost = {
    secrets,
    ipc: { throwIpcError, handle() {}, broadcast() {} },
    paths: { feishuMediaDir: path.join(ports.profileDir, 'cc-agent', 'feishu-media') },
    media: ports.media,
    files: ports.files,
    async httpPostForm() { throw new Error('Feishu app registration is unavailable in Host'); },
    createLogger: safeLog,
  };
  const im = (ports.createIm ?? createPersonalFeishuTransport)(host, {
    shouldAnnounceLifecycle: () => ports.isCurrent(),
    resultOnlyReplies: () => ports.isCurrent() && personalFeishuReply()?.progressCard === false,
    reactionsEnabled: () => ports.isCurrent() && personalFeishuReply()?.reactions !== false,
    guests: chatId => imChatMembersAllowed('feishu', im.getBotAppId() ?? '', chatId, ports.ownerRoot),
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
  const assertOwner = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
  };
  const assertCurrent = () => {
    assertOwner();
    ports.assertWritable();
  };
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
    start: () => lifecycle.start(),
    pause: () => lifecycle.stop(),
    async close() {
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
          default:
            throwIpcError('INVALID_PARAMS', 'Unknown Feishu operation');
        }
        return project();
      }, input.action === 'connect' || input.action === 'reconnect' ? scope?.assertDelivery : undefined);
    },
  };
}
