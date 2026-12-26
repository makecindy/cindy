import { createHash, type KeyObject } from 'node:crypto';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { getImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.js';
import { createPersonalChannelCore } from '../../../../desktop/src/main/im/shared/personalChannelCore.js';
import { readImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { BOT_IM_CONNECTION_CHANGED_EVENT } from '../../../../desktop/src/shared/botImConnection.js';
import { captureImOwnerDatabase, createHostPersonalChannelSource } from '../im-personal-sources.js';
import type { DomesticImSources } from '../im-domestic-sources.js';
import { createImRegionalPersonalOffer, type PersonalOfferPorts } from './imRegionalPersonalOffer.js';
import { createImRegionalTeamOffer, type ImRegionalTeamPorts } from './imRegionalTeamOffer.js';
import type { RegionalOffer } from './imRegionalRuntime.js';

type Check = () => void;
type Pair = Parameters<DomesticImSources['attach']>[0];
type Inputs = Pick<PersonalOfferPorts, 'profile' | 'version' | 'isPackaged' | 'outboundFetch' | 'publish' | 'policy'> &
  Pick<ImRegionalTeamPorts, 'pluginEngineName'> & {
    instanceId: string;
    publicKey?: KeyObject;
    current(): boolean;
    telegram: Pick<Awaited<ReturnType<typeof import('../../telegram-runtime.js').createHostTelegramRuntime>>, 'captureRegionalResources'> | null;
  };

function retired(): never { throw Error('[PRECONDITION_FAILED] Regional IM services unavailable'); }

export function createImRegionalOffer(ports: Inputs) {
  const { publicKey, instanceId, telegram, version, outboundFetch, publish, policy } = ports;
  if (publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' || !instanceId.trim() ||
      !telegram || !version.trim() || !ports.current()) return;
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const peerInstance = 'im-v1:' + createHash('sha256').update(JSON.stringify([instanceId, spki])).digest('hex');
  const db = captureImOwnerDatabase(), stamp = Object.freeze({ ...getActiveDataOwnerPushStamp() });
  const runtime = readImRuntimePorts(), routes = runtime.companionRoutes;
  const lifetime = new AbortController();
  let attached: { pair: Pair; check: Check } | undefined;
  const capture = telegram.captureRegionalResources;
  function current() {
    const owner = getActiveDataOwnerPushStamp();
    if (lifetime.signal.aborted || !ports.current() || owner.dataOwnerId !== stamp.dataOwnerId ||
        owner.ownerGeneration !== stamp.ownerGeneration || ports.publicKey !== publicKey || ports.instanceId !== instanceId ||
        ports.telegram !== telegram || telegram?.captureRegionalResources !== capture || ports.version !== version || ports.policy !== policy ||
        ports.outboundFetch !== outboundFetch || ports.publish !== publish ||
        !routes || readImRuntimePorts() !== runtime || runtime.companionRoutes !== routes) retired();
    db.assertOwner();
  }
  const resources = (check: Check) => {
    current();
    return capture(() => { current(); check(); });
  };
  const emit = (channel: string, payload: unknown) => { current(); publish(stamp, channel, payload); };
  const team = createImRegionalTeamOffer({
    captureRegionalResources: resources, fetch: outboundFetch, pluginEngineName: ports.pluginEngineName,
    personalFeishuStatus: value => emit('feishuBot:registration-status', value),
    feishuStatus: value => emit('botImConnection:feishu-registration-status', value),
    wecomStatus: (_, value) => emit('botImConnection:wecom-registration-status', value),
    onConnectionsChanged: value => emit(BOT_IM_CONNECTION_CHANGED_EVENT, value),
    onWechatSettingsChanged: value => emit('wechatBot:channel-settings-changed', value),
    emitChanged: value => emit('imPersonalChannel:changed', value),
    personalChannelCleared(channel) {
      const { check } = attached ?? retired();
      check();
      return createPersonalChannelCore(createHostPersonalChannelSource(check, check, team.personal.channel)).broadcastState(channel);
    },
    domesticPersonal(write) {
      const original = attached ?? retired();
      const { pair } = original;
      const lifecycle = pair.lifecycle ?? retired();
      const check = () => {
        current();
        if (attached !== original) retired();
        original.check();
        write();
      };
      check();
      const personal = (platform: 'wecom' | 'dingtalk') => ({
        identity() {
          check();
          return platform === 'wecom' ? pair.wecom.getConfigState().botId : pair.dingtalk.getPublicState().appKey;
        },
        isBusy() { check(); return (getImOrchestrator(platform) ?? retired()).turnRunner.hasActiveWork(); },
        stop: () => lifecycle(platform, 'stop', check),
        start: () => lifecycle(platform, 'start', check),
        clear: () => lifecycle(platform, 'clear', check),
      });
      return { wecom: personal('wecom'), dingtalk: personal('dingtalk') };
    },
  });
  const personal = createImRegionalPersonalOffer({
    profile: ports.profile, policy, version, isPackaged: ports.isPackaged, assertCurrent: current, outboundFetch, publish,
    media(check) {
      const media = () => resources(check).media(check);
      return {
        cacheImage: input => media().cacheImage(input), cacheMedia: input => media().cacheMedia(input),
        getCachedImage: (...args) => media().getCachedImage(...args),
        resolveMediaUrl: url => media().resolveMediaUrl(url),
      };
    },
    files: check => ({ stage: input => resources(check).files(check).stage(input) }),
    switchReplyTarget: (...args) => team.personal.channel.switchReplyTarget(...args),
  });
  return {
    version: 1, peerInstance,
    assertReady() { resources(current); },
    pair: {
      ...personal.pair,
      bindPair(check: Check) {
        const round = personal.pair.bindPair(check);
        return { ...round, attach(pair: Pair) {
          current();
          check();
          if (attached || !pair.lifecycle) retired();
          const detach = round.attach(pair);
          const original = attached = { pair, check };
          return async () => {
            if (attached === original) attached = undefined;
            await detach();
          };
        } };
      },
    },
    wechat: {
      ...personal.wechat,
      bindWechat(write: Check, deliver: Check, signal?: AbortSignal) {
        current();
        if (!signal) retired();
        return personal.wechat.bindWechat(write, deliver, AbortSignal.any([signal, lifetime.signal]));
      },
    },
    close() { lifetime.abort(); attached = undefined; },
    team,
  } satisfies RegionalOffer & { close(): void; pair: typeof personal.pair; wechat: typeof personal.wechat };
}
