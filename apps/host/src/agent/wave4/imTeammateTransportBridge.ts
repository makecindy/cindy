import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { eq } from 'drizzle-orm';
import {
  createTelegramApiClient, type DingTalkIMOptions, type FeishuIM, type IMHost, type WecomIMOptions,
} from '@cindy/im';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import { getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureImAccountGeneration, isImAccountGenerationCurrent, runInImAccountGeneration } from '../../../../desktop/src/main/im/accountBoundary.js';
import { createBotImTransports, createWebhookReceivers } from '../../../../desktop/src/main/im/hostCore.js';
import { createBotImTransport, removeWechatCompanionBinding } from '../../../../desktop/src/main/im/shared/botImTransportFactoryCore.js';
import { botDiscordFinalTextAuthorization, readBotImConnection, isBotImConnectionId } from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { readImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { imText } from '../../../../desktop/src/main/im/shared/imText.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { blueBubblesStateStorage } from '../../../../desktop/src/main/im/imessage/storage.js';
import { listTelegramKnownGroups } from '../../../../desktop/src/main/im/telegram/groupWindow.js';
import { wireTelegramOrchestrator, type WireTelegramOrchestratorOptions } from '../../../../desktop/src/main/im/telegram/index.js';
import { feishuToolsHint } from '../../../../desktop/src/main/im/feishu/adapterCore.js';
import { createFeishuUiText } from '../../../../desktop/src/main/im/feishu/uiTextCore.js';
import { feishuWorkingDirectory } from '../../../../desktop/src/main/im/feishu/workingDirectory.js';
import { createDiscordFinalTextStorage } from '../../../../desktop/src/main/im/discord/finalTextStorageCore.js';
import { createDiscordUiText } from '../../../../desktop/src/main/im/discord/uiTextCore.js';
import { discordWorkingDirectoryLeaf } from '../../../../desktop/src/main/im/discord/adapterCore.js';
import { openDiscordWebSocket } from '../../../../desktop/src/main/im/discord/gatewaySocket.js';
import { wireDiscordOrchestrator } from '../../../../desktop/src/main/im/discord/index.js';
import type { BotImConnectionRecord } from '../../../../desktop/src/shared/botImConnection.js';
import type { DomesticImScope } from '../../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import { createHostWebSocketAgent, hostOutbound } from '../../outbound.mjs';
import '../../../../desktop/src/main/im/transportText.js';
import { adoptInbound, createImInboundDrain } from './imInboundDrainCore.js';

export interface ImTeammateTransportPorts {
  profileDir: string;
  lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void };
  profileHoldGeneration(): number;
  signal: AbortSignal;
  credentials: Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
  media(check: () => void): IMHost['media'];
  files(check: () => void): IMHost['files'];
  reportDeliveryFailure(id: string, text: string, check: () => void): Promise<void>;
  personalFeishuIm(): Pick<FeishuIM, 'getStatus' | 'getOwnerOpenId' | 'getBotAppId'> | null;
  wechat(): { im: Parameters<typeof removeWechatCompanionBinding>[0]; scope: DomesticImScope };
  ambientReplyJudge?: WireTelegramOrchestratorOptions['ambientReplyJudge'];
  fetch?: typeof hostOutbound.outboundFetch;
  stream?: DingTalkIMOptions['clientFactory'];
  socket?: WecomIMOptions['clientFactory'];
}

export function createImTeammateTransportBridge(ports: ImTeammateTransportPorts) {
  const { profileDir, lease, signal, credentials } = ports;
  const admitted = captureDomainAdmission(profileDir, lease);
  const runtime = readImRuntimePorts();
  if (!runtime.companionRoutes) throw new Error('IM_COMPANION_ROUTES_UNAVAILABLE');
  const stamp = getActiveDataOwnerPushStamp();
  const generation = captureImAccountGeneration();
  if (!stamp.dataOwnerId || generation === null) throw new Error('IM_ACCOUNT_UNAVAILABLE');
  const owner = stamp.dataOwnerId;
  const ownerKey = dataOwnerStorageKey(owner);
  const root = ownerScopedPath(profileDir, owner);
  const receiver = createWebhookReceivers();
  const translate = (key: string) => runtime.translate(key);

  function recipient() {
    signal.throwIfAborted();
    const now = getActiveDataOwnerPushStamp();
    if (ports.lease !== lease || ports.profileDir !== profileDir || ports.signal !== signal ||
        now.dataOwnerId !== owner || now.ownerGeneration !== stamp.ownerGeneration || isAppSessionBoundaryPending() ||
        generation === null || !isImAccountGenerationCurrent(generation) || readImRuntimePorts() !== runtime ||
        ownerScopedUserDataPath() !== root) throw new Error('IM_OWNER_CHANGED');
  }
  function delivery() {
    recipient();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else admitted();
  }
  function capture() {
    const hold = ports.profileHoldGeneration();
    const check = () => {
      recipient();
      admitted();
      if (ports.profileHoldGeneration() !== hold) throw new Error('IM_HOLD_CHANGED');
    };
    check();
    return check;
  }
  function storage(check: () => void) {
    return createOwnerScopedImSecretStore({
      userDataDir: () => profileDir,
      ownerStorageKey: () => { check(); return ownerKey; },
      isAvailable: () => { check(); return true; },
      readOnlyRecovery: true,
      encrypt(value) { check(); const bytes = credentials.encrypt(value); check(); return bytes; },
      decrypt(bytes) { check(); const value = credentials.decrypt(bytes); check(); return value; },
    });
  }
  function verifyRecord(record: BotImConnectionRecord) {
    const stored = isBotImConnectionId(record.id) && readBotImConnection(record.id);
    if (!stored || stored.channel !== record.channel || stored.createdAt !== record.createdAt ||
        stored.botId !== record.botId || stored.botContextId !== record.botContextId || stored.service !== record.service)
      throw new Error('IM_CONNECTION_CHANGED');
  }

  function create(record: BotImConnectionRecord, assertLive: () => void) {
    const original = Object.freeze({ ...record });
    const write = capture();
    const closed = new AbortController();
    const lifetime = AbortSignal.any([signal, closed.signal]);
    const check = () => { lifetime.throwIfAborted(); assertLive(); write(); };
    check();
    verifyRecord(original);
    const active = () => { try { check(); return true; } catch { return false; } };
    const store = storage(check);
    const { secrets } = store;
    const request = ports.fetch ?? hostOutbound.outboundFetch;
    const fetcher: typeof fetch = (input, init) => {
      check();
      const signal = init?.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime;
      return request(input, { ...init, signal, redirect: 'error' }, check);
    };
    const log = createLogger('host:teammate-im');
    const host: IMHost = {
      createLogger: () => ({
        trace() {}, debug() {},
        info: () => log.info('Teammate transport event'),
        warn: () => log.warn('Teammate transport warning'),
        error: () => log.error('Teammate transport error'),
        fatal: () => log.error('Teammate transport failure'),
      }),
      paths: {
        feishuMediaDir: path.join(root, 'feishu-media'), discordMediaDir: path.join(root, 'discord-media'),
        telegramMediaDir: path.join(root, 'telegram-media'), wecomMediaDir: path.join(root, 'wecom-media'),
      },
      media: ports.media(check), files: ports.files(check),
      secrets: {
        isAvailable: active,
        read: secrets.read,
        readResult: secrets.readResult,
        write(name, value) { check(); return secrets.write(name, value); },
        remove(name) { check(); store.removeStrict(name); },
        removeConfirmed(name) { check(); return secrets.removeConfirmed!(name); },
        readDiscordBinding(prefix) { check(); return secrets.readDiscordBinding!(prefix); },
        prepareDiscordBinding(prefix, token, user) {
          check();
          const commit = secrets.prepareDiscordBinding!(prefix, token, user);
          return commit && (guard => { check(); return commit(() => { guard?.(); check(); }); });
        },
      },
      accountScope: {
        capture: () => active() ? original : null,
        isCurrent: token => token === original && active(),
        async run(token, action) {
          if (token !== original || generation === null) throw new Error('IM_CONNECTION_CHANGED');
          check();
          return runInImAccountGeneration(generation, () => { check(); return action(); });
        },
      },
      ipc: {
        throwIpcError,
        handle() { throw new Error('Teammate IPC is disabled'); },
        broadcast() { throw new Error('Teammate IPC is disabled'); },
      },
      async httpPostForm(url, form) {
        const response = await fetcher(url, { method: 'POST', body: form });
        const body: unknown = await response.json();
        check();
        return { status: response.status, body };
      },
    };
    const inbound = createImInboundDrain(check);
    const bots = adoptInbound(inbound, createBotImTransports(host, {
      check, translate, receiver, resolveImageUrl: url => { check(); return runtime.resolveImageUrl(url); },
      telegramExpired: () => imText('imBot.text.telegram.expiredCardNotice'),
      discordExpired: () => imText('imBot.text.discord.expiredCardNotice'),
      shouldAnnounceFeishuLifecycle: () => false,
      discordLifecycle: { lifecycleAnnouncementDefault: false, automaticLifecycleNotices: false },
      feishuRequestGuard: { signal: lifetime, assertCurrent: check },
      telegramApi: token => createTelegramApiClient(token, fetcher),
      dingTalkFetch: fetcher, dingTalkClient: ports.stream, wecomClient: ports.socket,
      captureOwnership: () => { check(); return { signal: lifetime, assertCurrent: check }; },
      discordGatewayOptions: {
        createWebSocket: (url, options, isCurrent) => openDiscordWebSocket(url, options, createHostWebSocketAgent, () => {
          check();
          if (!isCurrent()) throw new Error('IM_CONNECTION_CHANGED');
        }),
        makeRequest(url, init, sdkRequest) {
          const target = new URL(url);
          if (target.origin !== 'https://discord.com' || target.username || target.password) throw new Error('Invalid Discord origin');
          return fetcher(target, {
            method: init.method, headers: new Headers(init.headers as HeadersInit),
            body: init.body as RequestInit['body'], signal: init.signal,
          }) as ReturnType<typeof sdkRequest>;
        },
      },
      requestAttachment: (url, signal) => hostOutbound.guardedOutboundFetch(url, {
        signal: signal ? AbortSignal.any([lifetime, signal]) : lifetime, redirect: 'error',
      }, check),
      finalTextStorage: prefix => createDiscordFinalTextStorage({
        root: path.join(root, 'discord-final-text'), connectionKey: prefix, secretPrefix: prefix,
        assertCurrent: check, secretRevision: store.revision,
        authorizationStamp: lane => botDiscordFinalTextAuthorization(original.id, lane),
      }),
      storage(id) {
        const state = blueBubblesStateStorage(id);
        return {
          read() { check(); return state.read(); },
          write(value) { check(); state.write(value); },
          update(value) { check(); state.update!(value); },
        };
      },
      async botName(id) {
        check();
        const [bot] = await getDbClient().drizzle.select({ name: botProfiles.displayName })
          .from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
        return bot?.name;
      },
    }));
    const directory = (dir: string) => { check(); fs.mkdirSync(dir, { recursive: true }); return dir; };
    const instance = createBotImTransport(original, bots, {
      check,
      telegram: (im, config, options) => wireTelegramOrchestrator(im, config, {
        ...options,
        supportsChannelTools: true,
        historyMediaToolsAvailable: true,
        ambientReplyJudge: ports.ambientReplyJudge,
      }),
      discord: (im, config, options) => wireDiscordOrchestrator(im, config, {
        ...options,
        adapterPorts: {
          ensureWorkingDir(app, user) {
            if (!/^\d{17,20}$/.test(app)) throw new Error('Invalid Discord application id');
            return directory(path.join(root, 'im-working-dir', discordWorkingDirectoryLeaf(app, user)));
          },
          ui: createDiscordUiText(imText).ui,
          log,
          supportsChannelTools: true,
          historyMediaToolsAvailable: false,
        },
      }),
      feishu: {
        ensureWorkingDir(app) {
          if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(app) || app === '.' || app === '..') throw new Error('Invalid Feishu app id');
          return directory(feishuWorkingDirectory(root, app));
        },
        text: (key, vars) => imText(`imBot.text.feishu.${key}`, vars),
        ui: createFeishuUiText((key, vars) => imText(`imBot.text.feishu.${key}`, vars), translate),
        log, contextFailureDetail: () => 'The platform request failed.',
        reportDeliveryFailure(id, text) { check(); return ports.reportDeliveryFailure(id, text, check); },
        historyMediaToolsAvailable: true,
        channelToolsHint: feishuToolsHint,
      },
    });
    inbound.adoptOrchestrator(instance.orchestrator);
    const sessions = instance.orchestrator.adapter.sessions;
    const ensure = sessions.ensureWorkingDir.bind(sessions);
    sessions.ensureWorkingDir = (...args) => { check(); return ensure(...args); };
    const unregister = instance.orchestrator.unregister;
    instance.orchestrator.unregister = () => { closed.abort(); unregister(); };
    try { check(); return instance; }
    catch (error) { instance.orchestrator.unregister(); throw error; }
  }

  const assertCurrent = capture();
  return {
    regionalTerm: { signal, assertCurrent, assertDeliveryCurrent: delivery,
      secrets(check: () => void) { return storage(() => { assertCurrent(); check(); }).secrets; } },
    create,
    settingsIdentity() {
      const check = capture();
      const { secrets } = storage(check);
      const read = (key: string) => secrets.read(key)?.trim() || null;
      const result = {
        telegramToken: read('telegram-bot-token'), feishuAppId: read('feishu_bot_app_id'),
        wecomBotId: read('wecom-bot-id'), dingtalkAppKey: read('dingtalk-bot-app-key'),
        discordToken: read('discord-bot-token'),
      };
      check();
      return result;
    },
    async listKnownGroups(record: BotImConnectionRecord) {
      capture();
      const original = { ...record };
      verifyRecord(original);
      const groups = original.channel === 'telegram' && original.botContextId
        ? await listTelegramKnownGroups(original.botContextId) : [];
      delivery();
      verifyRecord(original);
      return groups;
    },
    personalFeishuIm() {
      assertCurrent();
      const im = ports.personalFeishuIm();
      return im && {
        getStatus() { assertCurrent(); return im.getStatus(); },
        getOwnerOpenId() { assertCurrent(); return im.getOwnerOpenId(); },
        getBotAppId() { assertCurrent(); return im.getBotAppId(); },
      };
    },
    async removeWechatCompanionBinding(update: () => void, isCurrent: () => boolean) {
      const write = capture();
      const { im, scope } = ports.wechat();
      if (scope.owner !== owner || scope.platform !== 'wechat') throw new Error('IM_OWNER_CHANGED');
      const check = () => { write(); scope.signal.throwIfAborted(); scope.assertCurrent(); };
      const receipt = () => {
        delivery();
        scope.signal.throwIfAborted();
        if (scope.assertDelivery) scope.assertDelivery();
        else scope.assertCurrent();
      };
      check();
      let committed = false;
      await removeWechatCompanionBinding(im, () => {
        if (!isCurrent()) throw new Error('WECHAT_BINDING_CHANGED');
        check();
        update();
        committed = true;
      }, isCurrent, check, {
        scope: { ...scope, assertCurrent: check, assertDelivery: receipt },
        committed: receipt,
      });
      if (!committed) return check();
      receipt();
    },
  };
}
