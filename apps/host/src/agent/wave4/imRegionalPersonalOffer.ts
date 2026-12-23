import path from 'node:path';
import { createDefaultDingTalkStreamClient, createDefaultWecomWSClient, type IMHost } from '@cindy/im';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.js';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { wireDingTalkOrchestrator } from '../../../../desktop/src/main/im/dingtalk/index.js';
import { wireWecomOrchestrator } from '../../../../desktop/src/main/im/wecom/index.js';
import { DINGTALK_CONFIG, WECOM_CONFIG } from '../../../../desktop/src/main/im/shared/botImTransportFactoryCore.js';
import { createPersonalChannelCore, type PersonalChannelCoreDeps } from '../../../../desktop/src/main/im/shared/personalChannelCore.js';
import { readPersonalChannelChoice } from '../../../../desktop/src/main/im/shared/personalChannelStore.js';
import { DINGTALK_PERSONAL_GROUP_WINDOW, WECOM_PERSONAL_GROUP_WINDOW } from '../../../../desktop/src/main/im/shared/channelGroupWindow.js';
import { imChatEntriesOfWindow } from '../../../../desktop/src/main/im/shared/chatSources.js';
import { registerHostImChatSource } from '../imChatSettingsCore.js';
import { WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG, WechatCompatibilityPolicyService,
  type WechatCompatibilityPolicyOptions } from '../../../../desktop/src/main/im/wechat/compatibilityPolicy.js';
import { captureImOwnerDatabase, createHostPersonalChannelSource } from '../im-personal-sources.js';
import type { RegionalControllerPorts } from './imRegionalControllers.js';
import type { RegionalWechatBinding } from './imRegionalWechat.js';
import type { RegionalOffer } from './imRegionalRuntime.js';

type Check = () => void;
type Pair = RegionalOffer['pair'];
type Wechat = RegionalOffer['wechat'];
type Owner = ReturnType<typeof getActiveDataOwnerPushStamp>;

export interface PersonalOfferPorts {
  profile: string;
  version: string;
  isPackaged: boolean;
  assertCurrent(): void;
  outboundFetch: NonNullable<Pair['fetch']>;
  media(check: Check): NonNullable<IMHost['media']>;
  files(check: Check): NonNullable<IMHost['files']>;
  publish(owner: Owner, channel: string, payload: unknown): void;
  switchReplyTarget: PersonalChannelCoreDeps['switchReplyTarget'];
  policy?: Pick<WechatCompatibilityPolicyOptions, 'manifestUrl' | 'publicKeySpkiBase64' | 'trustedHelpUrlPrefixes'>;
}

const log = createLogger('host:regional-personal');
const writers = new Map<string, WechatCompatibilityPolicyService>();
function inactive(): never { throw Error('[PRECONDITION_FAILED] Regional personal IM retired'); }

export function createImRegionalPersonalOffer(ports: PersonalOfferPorts) {
  const db = captureImOwnerDatabase();
  const stamp = Object.freeze({ ...getActiveDataOwnerPushStamp() });
  const root = ownerScopedUserDataPath(), { profile, outboundFetch, version, publish } = ports;
  function current() {
    ports.assertCurrent();
    db.assertOwner();
    const owner = getActiveDataOwnerPushStamp();
    if (!stamp.dataOwnerId || owner.dataOwnerId !== stamp.dataOwnerId || owner.ownerGeneration !== stamp.ownerGeneration ||
        getUserDataDir() !== profile || ports.profile !== profile || ownerScopedUserDataPath() !== root ||
        ports.outboundFetch !== outboundFetch || ports.publish !== publish) inactive();
  }
  current();
  function emit(check: Check, channel: string, value: unknown) {
    try { current(); check(); } catch { return; }
    publish(stamp, channel, value);
  }
  const request: NonNullable<Pair['fetch']> = (input, init, beforeDispatch) => {
    const check = () => { current(); init?.signal?.throwIfAborted(); (beforeDispatch ?? inactive)(); };
    check();
    return outboundFetch(input, { ...init, redirect: 'error' }, check);
  };
  function resources(check: Check) {
    const guard = () => { current(); check(); };
    return { media: ports.media(guard), files: ports.files(guard) };
  }
  function pair(check: Check): Pair {
    const admit = () => { current(); check(); };
    return {
      ...resources(check), isPackaged: ports.isPackaged, fetch: request,
      stream: createDefaultDingTalkStreamClient, socket: createDefaultWecomWSClient,
      attach(controllers) {
        admit();
        const companion = (channel: 'dingtalk' | 'wecom') => () => {
          admit();
          return readPersonalChannelChoice(channel, root).companionBotId;
        };
        const known = (window: typeof WECOM_PERSONAL_GROUP_WINDOW) => async (botId: string) => {
          admit();
          const rows = await window.listKnownGroups(botId);
          admit();
          return imChatEntriesOfWindow(rows);
        };
        const sources: Array<() => void> = [];
        const releaseSources = () => { for (const release of sources.splice(0)) release(); };
        const ding = wireDingTalkOrchestrator(controllers.dingtalk, DINGTALK_CONFIG, { companionBotId: companion('dingtalk') });
        let wecom: ReturnType<typeof wireWecomOrchestrator> | undefined;
        try {
          wecom = wireWecomOrchestrator(controllers.wecom, WECOM_CONFIG, { companionBotId: companion('wecom') });
          const wired = wecom;
          sources.push(registerHostImChatSource('dingtalk', {
            botId() { admit(); return controllers.dingtalk.getPublicState().appKey || null; },
            connected() { admit(); return controllers.dingtalk.getStatus().kind === 'connected'; },
            known: known(DINGTALK_PERSONAL_GROUP_WINDOW),
          }, admit));
          sources.push(registerHostImChatSource('wecom', {
            botId() { admit(); return controllers.wecom.getConfigState().botId || null; },
            connected() { admit(); return controllers.wecom.getStatus().kind === 'connected'; },
            known: known(WECOM_PERSONAL_GROUP_WINDOW),
          }, admit));
          return async () => {
            releaseSources();
            const results = await Promise.allSettled([ding.disposeAllSessions(), wired.disposeAllSessions()]);
            for (const result of results) if (result.status === 'rejected') throw result.reason;
            ding.unregister();
            wired.unregister();
          };
        } catch (error) { releaseSources(); wecom?.unregister(); ding.unregister(); throw error; }
      },
      personalChannelChanged(channel) {
        try { admit(); } catch { return; }
        const source = createHostPersonalChannelSource(admit, admit, {
          switchReplyTarget: ports.switchReplyTarget, emitChanged: state => emit(admit, 'imPersonalChannel:changed', state),
        });
        return createPersonalChannelCore(source).broadcastState(channel);
      },
    };
  }

  function wechat(check: Check, deliver: Check, signal?: AbortSignal) {
    const write = () => { current(); check(); };
    const handlers = new Map<string, Parameters<IMHost['ipc']['handle']>[1]>();
    const policy = new WechatCompatibilityPolicyService({
      ...(ports.policy ?? WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG),
      cachePath() { write(); return path.join(profile, 'controlled-config', 'wechat-compatibility-policy.v1.json'); },
      appVersion() { write(); return version; },
      fetch(url, init) {
        return request(url, { ...init, signal: signal ? AbortSignal.any([signal, init.signal]) : init.signal }, write);
      },
    });
    const host: Wechat['host'] = {
      ...resources(check),
      paths: { feishuMediaDir: path.join(root, 'feishu-media'), wecomMediaDir: path.join(root, 'wecom-media') },
      async httpPostForm(url, form) {
        const response = await request(url, { method: 'POST', body: form, signal }, write);
        const body = await response.json();
        write();
        return { status: response.status, body };
      },
      ipc: {
        throwIpcError,
        handle(channel, handler) {
          write();
          if (handlers.has(channel)) inactive();
          handlers.set(channel, handler);
        },
        broadcast(channel, payload) {
          if (channel !== 'wechatBot:state-changed') return;
          try { emit(deliver, channel, payload); } catch { log.warn('WeChat state delivery failed'); }
        },
      },
    };
    if (signal) {
      write();
      signal.throwIfAborted();
      if (writers.has(profile)) inactive();
      writers.set(profile, policy);
      signal.addEventListener('abort', () => {
        policy.stop();
        handlers.clear();
        if (writers.get(profile) === policy) writers.delete(profile);
      }, { once: true });
      policy.start();
    }
    return {
      host, version, fetch: request, config: {
        agentKind: IM_DEFAULT_SETTINGS.agentKind, defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
        defaultPermissionMode: IM_DEFAULT_SETTINGS.permissionMode, effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
      },
      isCompatibilityDisabled: () => { if (!signal) inactive(); return policy.isDisabled(); },
      settings: {
        async botActive(id) { write(); const status = await db.readBotStatus(id); write(); return status === 'active'; },
        changed(owner, settings) {
          if (owner === stamp.dataOwnerId) emit(deliver, 'wechatBot:channel-settings-changed', settings);
        },
      },
      publishExpiry(rows) {
        for (const { sessionId, id, rowid, text, createdAt } of rows) {
          emit(check, 'local-db:messages:created', { sessionId, message: { id, clientId: id, rowid, sessionId,
            role: 'assistant', content: text, toolUseId: null, agentMeta: null, createdAt: new Date(createdAt).toISOString() } });
        }
      },
      bind(runtime, track) {
        write();
        const off = policy.subscribe(({ disabled }) => {
          try { write(); } catch { return; }
          track(runtime.setCompatibilityDisabled(disabled)).catch(() => log.warn('WeChat policy transition failed'));
        });
        signal?.addEventListener('abort', off, { once: true });
      },
      dispatch(channel, args) {
        write();
        return (handlers.get(channel) ?? inactive())(args);
      },
    } satisfies RegionalWechatBinding;
  }
  return {
    pair: { ...pair(inactive), bindPair: pair } satisfies Pair & Pick<RegionalControllerPorts, 'bindPair'>,
    wechat: { ...wechat(inactive, inactive), bindWechat: wechat },
  };
}
