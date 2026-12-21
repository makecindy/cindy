import { basename } from 'node:path';
import { ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { clearDirectDeliveries, directDeliveryDirectory } from '../../../../desktop/src/main/im/imessage/directDelivery.js';
import { updateBotImConnectionRecord } from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { createPersonalAdoption, type BotImPersonalAdoptionDeps } from '../../../../desktop/src/main/im/shared/botImPersonalAdoptionCore.js';
import { readTelegramBehavior } from '../../../../desktop/src/main/im/telegram/behaviorStore.js';
import { readWechatChannelSettings, writeWechatCompanionBinding } from '../../../../desktop/src/main/im/wechat/channelSettings.js';
import { hostOutbound } from '../../outbound.mjs';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { captureImOwnerDatabase } from '../im-personal-sources.js';
import { bindRegionalTeam, type RegionalTeamBinding } from '../im-teammate-runtime.js';
import type { RegionalOffer } from './imRegionalRuntime.js';

type Team = RegionalOffer['team'];
type Capture = Awaited<ReturnType<typeof createHostTelegramRuntime>>['captureRegionalResources'];
type Notifications = Pick<Team['runtime'], 'onConnectionsChanged' | 'onWechatSettingsChanged'> &
  Pick<Team['registration'], 'feishuStatus' | 'wecomStatus'> & Pick<Team['personal']['channel'], 'emitChanged'>;
export interface ImRegionalTeamPorts extends Notifications, Pick<Team['transports'], 'fetch' | 'socket' | 'stream' | 'ambientReplyJudge'> {
  captureRegionalResources: Capture;
  pluginEngineName: Team['personal']['pluginEngineName'];
  personalFeishuStatus(payload: unknown): void;
  personalChannelCleared: NonNullable<BotImPersonalAdoptionDeps['onPersonalChannelCleared']>;
  domesticPersonal?(check: () => void): Pick<BotImPersonalAdoptionDeps['personal'], 'wecom' | 'dingtalk'>;
}

function deny(): never { throw new Error('IM_TEAM_UNAVAILABLE'); }

export function createImRegionalTeamOffer(ports: ImRegionalTeamPorts): Team {
  const log = createLogger('host:regional-team');
  const request = ports.fetch ?? hostOutbound.outboundFetch;
  function round(): Team {
    let bound: RegionalTeamBinding | undefined, captured: ReturnType<Capture> | undefined;
    const term = () => bound ?? deny();
    const check = () => term().assertCurrent();
    const delivery = () => term().assertDeliveryCurrent();
    const resources = () => { check(); return captured ?? deny(); };

    async function registrationRequest(url: string, form?: URLSearchParams) {
      check();
      const target = new URL(url);
      const allowed = form ? ['https://accounts.feishu.cn', 'https://accounts.larksuite.com'].includes(target.origin) &&
          target.pathname === '/oauth/v1/app/registration'
        : target.origin === 'https://work.weixin.qq.com' && ['/ai/qc/generate', '/ai/qc/query_result'].includes(target.pathname);
      if (!allowed || target.username || target.password) deny();
      const response = await request(target.href, {
        method: form ? 'POST' : 'GET', body: form, redirect: 'error', signal: term().signal,
      }, check);
      check();
      const body: unknown = await response.json();
      check();
      return { status: response.status, body };
    }
    const registration: Team['registration'] = {
      postForm: (url, form) => registrationRequest(url, form),
      getJson: url => registrationRequest(url),
      feishuStatus(status) { check(); ports.feishuStatus(status); },
      wecomStatus(owner, status) { check(); ports.wecomStatus(owner, status); },
    };
    bindRegionalTeam(registration, next => {
      if (bound || current.registration !== registration) deny();
      next.assertCurrent();
      bound = next;
      next.signal.addEventListener('abort', () => { current = round(); }, { once: true });
      captured = ports.captureRegionalResources(check);
      check();
      return {
        onConnectionsChanged(value) { delivery(); ports.onConnectionsChanged(value); },
        feishuStatus(status) { delivery(); ports.feishuStatus(status); },
        wecomStatus(owner, status) { delivery(); ports.wecomStatus(owner, status); },
      };
    });

    function adoption(write: () => void, deliver: () => void, switching?: keyof BotImPersonalAdoptionDeps['personal']) {
      const personal = resources().personal;
      const domestic = ports.domesticPersonal?.(write);
      const instances: BotImPersonalAdoptionDeps['personal'] = { wecom: domestic?.wecom, dingtalk: domestic?.dingtalk, ...personal };
      if (switching && !instances[switching]) deny();
      const actions = term().adoption(write, deliver);
      const core = createPersonalAdoption({
        ...actions,
        async assertBotImConnectionAddable(input, options) {
          const instance = instances[input.channel] ?? deny();
          const identity = instance.identity();
          await actions.assertBotImConnectionAddable(input, options);
          if (instance.identity() !== identity || instance.isBusy?.()) deny();
          write();
        },
      });
      core.configureBotImPersonalAdoption({
        isReady() { write(); return true; },
        personal: instances,
        telegramGroupActivation() { write(); return readTelegramBehavior().groupActivation; },
        onPersonalChannelCleared(channel) { write(); return ports.personalChannelCleared(channel); },
      });
      return core;
    }

    return {
      runtime: {
        assertWritable: check,
        async archiveLanes(routeKeyPrefix) {
          check();
          const db = captureImOwnerDatabase();
          const result = await db.client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes',
            { routeKey: null, routeKeyPrefix, now: Date.now() }, undefined, () => { db.assertOwner(); check(); });
          db.assertOwner();
          delivery();
          return result.archivedSessionIds;
        },
        directDeliveryDirectory(id) { check(); return directDeliveryDirectory(id); },
        clearDirectDeliveries(directory) {
          check();
          if (directory !== directDeliveryDirectory(basename(directory))) deny();
          clearDirectDeliveries(directory);
        },
        readWechatChannelSettings(root, mode) {
          check();
          if (root !== undefined && root !== ownerScopedUserDataPath()) deny();
          return readWechatChannelSettings(ownerScopedUserDataPath(), mode);
        },
        writeWechatBinding(bot, guard) {
          const write = () => { guard(); check(); };
          write();
          return writeWechatCompanionBinding(bot, ownerScopedUserDataPath(), write);
        },
        async updateRoutingIdentity(id, botContextId, guard) {
          const write = () => { guard(); check(); };
          write();
          const row = await updateBotImConnectionRecord(id, { botContextId }, write);
          delivery();
          return row;
        },
        onConnectionsChanged(value) { check(); ports.onConnectionsChanged(value); },
        onWechatSettingsChanged(value) { check(); ports.onWechatSettingsChanged(value); },
        log: { warn: () => log.warn('Teammate connection warning'), error: () => log.error('Teammate connection failed'),
          info: () => log.info('Teammate connection changed') },
      },
      transports: {
        fetch: request, stream: ports.stream, socket: ports.socket, ambientReplyJudge: ports.ambientReplyJudge,
        media: guard => resources().media(guard),
        files: guard => resources().files(guard),
        reportDeliveryFailure: (id, text, guard) => resources().reportDeliveryFailure(id, text, guard),
        personalFeishuIm: () => resources().personalFeishuIm(),
      },
      registration,
      personal: {
        channel: {
          switchReplyTarget(channel, commit, options) {
            return adoption(check, delivery, channel).switchPersonalBotReplyTarget(channel, commit,
              { ...options, assertCurrent: check, assertCommittedOwner: delivery });
          },
          emitChanged(state) { check(); ports.emitChanged(state); },
        },
        get authDeps() { return resources().authDeps; },
        pluginEngineName(id) { check(); return ports.pluginEngineName(id); },
        telegramContextId: () => resources().telegramContextId(),
        feishuRegistration: () => resources().feishuRegistration(value => { check(); ports.personalFeishuStatus(value); }),
      },
      async adopt(payload, assertWrite, assertDelivery) {
        const write = () => { assertWrite(); check(); };
        const deliver = () => { assertDelivery(); delivery(); };
        write();
        const core = adoption(write, deliver);
        const result = await core.adoptPersonalBot(core.readAdoptInput(payload), write, deliver);
        deliver();
        return result;
      },
    };
  }
  let current = round();
  return {
    get runtime() { return current.runtime; },
    get registration() { return current.registration; },
    get personal() { return current.personal; },
    get transports() { return current.transports; },
    get adopt() { return current.adopt; },
  };
}
