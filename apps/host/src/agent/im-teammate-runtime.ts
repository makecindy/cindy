import type { requestFeishuAppRegistration, requestWecomAppRegistration } from '@cindy/im';
import type { BotImConnectionAddInput, BotImConnectionListPayload, BotImFeishuRegistrationStatus, BotImWecomRegistrationStatus } from '../../../desktop/src/shared/botImConnection.js';
import { connectionViewOf } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { buildBotImConnectionChatSource } from '../../../desktop/src/main/im/shared/botImChatSourceCore.js';
import { listBotImConnections, personalFeishuReply, readBotImConnection } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { registerHostBotImChatSourceResolver } from './imChatSettingsCore.js';
import {
  SECRET_KEYS_BY_CHANNEL, createTeammateImRuntime, watchConnectionConflict, type BotImRuntimePorts, type TeammateTransportPorts,
} from '../../../desktop/src/main/im/shared/botImConnectionRuntimeCore.js';

import type { ImportedImBotPorts } from '../../../desktop/src/main/bot-import/imBotConnectionsCore.js';
import type { PersonalAdoptionPorts } from '../../../desktop/src/main/im/shared/botImPersonalAdoptionCore.js';
import {
  createBotImConnectionAdd, type BotImConnectionAddOptions, type BotImConnectionAddPorts,
} from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import { removeConnection } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { clearPersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { createTeammateSources, serializeTeammateChange } from './im-teammate-sources.js';
import type { createImTeammateTransportBridge } from './wave4/imTeammateTransportBridge.js';

interface RegistrationPorts {
  postForm: Parameters<typeof requestFeishuAppRegistration>[0];
  getJson: Parameters<typeof requestWecomAppRegistration>[0];
  feishuStatus(status: BotImFeishuRegistrationStatus): void;
  wecomStatus(owner: string, status: BotImWecomRegistrationStatus): void;
}

type Bridge = ReturnType<typeof createImTeammateTransportBridge>;
type Transports = Omit<TeammateTransportPorts, 'personalFeishuIm'> & Partial<Pick<Bridge, 'regionalTerm' | 'personalFeishuIm'>>;
export interface RegionalTeamDelivery {
  onConnectionsChanged(payload: BotImConnectionListPayload): void;
  feishuStatus(status: BotImFeishuRegistrationStatus): void;
  wecomStatus(owner: string, status: BotImWecomRegistrationStatus): void;
}
export interface RegionalTeamBinding {
  signal: AbortSignal;
  assertCurrent(): void;
  assertDeliveryCurrent(): void;
  adoption(write: () => void, deliver: () => void): PersonalAdoptionPorts;
}

const bindings = new WeakMap<RegistrationPorts, (term: RegionalTeamBinding) => RegionalTeamDelivery | void>();

export function bindRegionalTeam(registration: RegistrationPorts, bind: (term: RegionalTeamBinding) => RegionalTeamDelivery | void) {
  if (bindings.has(registration)) throw new Error('IM_ALREADY_BOUND');
  bindings.set(registration, bind);
}

export function createHostTeammateRuntime(ports: BotImRuntimePorts, transports: Transports, registration: RegistrationPorts) {
  const writer = ports.captureWriter();
  const owner = ports.activeOwnerScopeKey();
  let retiring = false;
  function checkOwner() {
    writer();
    if (ports.isAppSessionBoundaryPending() || ports.activeOwnerScopeKey() !== owner) throw new Error('IM_RETIRED');
  }
  function check() {
    checkOwner();
    if (retiring) throw new Error('IM_RETIRED');
  }
  check();
  const { regionalTerm, personalFeishuIm, ...bots } = transports;
  const current = () => { check(); regionalTerm?.assertCurrent(); };
  const checkDelivery = () => {
    if (retiring || ports.isAppSessionBoundaryPending() || ports.activeOwnerScopeKey() !== owner) throw new Error('IM_RETIRED');
    if (regionalTerm) regionalTerm.assertDeliveryCurrent();
    else check();
  };
  let delivered: RegionalTeamDelivery | undefined;
  const runtime = createTeammateImRuntime({ ...ports, captureWriter: () => checkOwner }, bots);
  const unregisterBotImChatSource = registerHostBotImChatSourceResolver(
    (channel, connectionId) => {
      check();
      return buildBotImConnectionChatSource(
        {
          readRecord: readBotImConnection,
          live: (id) => { check(); return runtime.live(id); },
          listKnownGroups: (record) => { check(); return runtime.listKnownGroups(record); },
          setGroupActivation: (id, chatId, mode) => { check(); return runtime.setBotImConnectionGroupMode(id, chatId, mode); },
        },
        channel,
        connectionId,
      );
    },
    check,
  );
  let changes: Promise<void> = Promise.resolve();
  function runChange<T>(operation: (assertCurrent: () => void) => Promise<T>) {
    check();
    const result = changes.then(() => { check(); return operation(checkOwner); });
    changes = result.then(() => {}, () => {});
    return result;
  }
  const team = {
    assertCurrent: current,
    live(id: string) { check(); return runtime.live(id); },
    liveCommitted(id: string) { checkDelivery(); return runtime.live(id); },
    instantiate: runtime.instantiate,
    release: runtime.releaseInstance,
    readSecret(key: string) { check(); return ports.credentials.read(key); },
    removeSecret(key: string) { check(); ports.credentials.remove(key); },
    broadcast() { check(); runtime.broadcast(); },
    broadcastCommitted(payload?: BotImConnectionListPayload) {
      checkDelivery();
      if (delivered && payload) delivered.onConnectionsChanged(payload);
      else runtime.broadcast();
    },
    postForm: (...args: Parameters<RegistrationPorts['postForm']>) => { check(); return registration.postForm(...args); },
    getJson: (...args: Parameters<RegistrationPorts['getJson']>) => { check(); return registration.getJson(...args); },
    feishuStatus(status: BotImFeishuRegistrationStatus) { check(); registration.feishuStatus(status); },
    deliverFeishuStatus(status: BotImFeishuRegistrationStatus) { checkDelivery(); (delivered ?? registration).feishuStatus(status); },
    wecomStatus(scope: string, status: BotImWecomRegistrationStatus) {
      check();
      if (scope.split('\u0000')[0] === owner) registration.wecomStatus(scope, status);
    },
    deliverWecomStatus(scope: string, status: BotImWecomRegistrationStatus) {
      checkDelivery();
      if (scope.split('\u0000')[0] === owner) (delivered ?? registration).wecomStatus(scope, status);
    },
    runChange,
    importedBot(write: () => void): ImportedImBotPorts {
      const guard = () => { current(); write(); };
      guard();
      const add = connectionAdder(createTeammateSources(team, guard, guard, checkDelivery).connections, guard, checkDelivery);
      return {
        find(channel, identity) { guard(); return runtime.findBotImConnectionByIdentity(channel, identity); },
        async assertAddable(input) { guard(); await runtime.assertBotImConnectionAddable(input); guard(); },
        add: (input, { rejectConflictWithinMs, ...options }) => add(input, options, rejectConflictWithinMs),
      };
    },
    setWechatCompanionBinding: (...args: Parameters<typeof runtime.setWechatCompanionBinding>) =>
      runChange(() => runtime.setWechatCompanionBinding(...args)),
    removeWechatCompanionBinding: (update: () => void, isCurrent: () => boolean) => {
      check();
      return bots.removeWechatCompanionBinding(update, isCurrent);
    },
    startBotImConnections(skipIds?: ReadonlySet<string>) { check(); return runtime.startBotImConnections(skipIds); },
    async beginBotImRetirement() {
      retiring = true;
      unregisterBotImChatSource();
      await Promise.all([changes, runtime.beginBotImRetirement()]);
    },
    stopBotImConnections: () => {
      unregisterBotImChatSource();
      return runtime.stopBotImConnections(true);
    },
  };
  const valid = (check: () => void) => { try { check(); return true; } catch { return false; } };
  const connectionAdder = (connections: BotImConnectionAddPorts, guard: () => void, receipt: () => void) =>
    (input: BotImConnectionAddInput, options: BotImConnectionAddOptions, conflictWindowMs?: number) => serializeTeammateChange(() => {
      let committed = false;
      const committedListPayload = () => {
        receipt();
        const reply = personalFeishuReply();
        return {
          connections: listBotImConnections().map(record => connectionViewOf(record, team.liveCommitted(record.id))),
          ...(reply ? { personalFeishuReply: reply } : {}),
        };
      };
      const add = createBotImConnectionAdd({
        ...connections,
        listPayload: () => committed ? committedListPayload() : connections.listPayload(),
        broadcast() {
          if (!committed) { connections.broadcast(); return; }
          if (!valid(receipt)) return;
          team.broadcastCommitted(committedListPayload());
        },
        instantiate(record) {
          guard();
          return watchConnectionConflict(team.instantiate(record, () => committed ? current() : guard()), conflictWindowMs);
        },
      });
      return add.add(input, { ...options, assertCommittedOwner() { receipt(); committed = true; } });
    });
  const bind = bindings.get(registration);
  if (bind) {
    if (!regionalTerm) throw new Error('IM_TERM_UNAVAILABLE');
    const delivery = () => {
      if (retiring) throw new Error('IM_RETIRED');
      regionalTerm.assertDeliveryCurrent();
    };
    delivered = bind({
      signal: regionalTerm.signal, assertCurrent: current, assertDeliveryCurrent: delivery,
      adoption(write, deliver) {
        const guard = () => { current(); write(); };
        const receipt = () => { delivery(); deliver(); };
        guard();
        const { connections, personal } = createTeammateSources(team, guard, guard, receipt);
        const add = connectionAdder(connections, guard, receipt);
        return {
          keys: SECRET_KEYS_BY_CHANNEL, secrets: regionalTerm.secrets(guard),
          assertWritable: guard, activeOwnerScopeKey: ports.activeOwnerScopeKey,
          isAppSessionBoundaryPending: ports.isAppSessionBoundaryPending,
          findBotImConnectionByIdentity(channel, value) {
            guard();
            return runtime.findBotImConnectionByIdentity(channel, value);
          },
          async assertBotImConnectionAddable(input, options) {
            guard();
            if (input.channel === 'feishu') {
              const id = personalFeishuIm?.()?.getBotAppId();
              if (id && input.appId !== id) throw new Error('IM_IDENTITY_CHANGED');
            }
            await runtime.assertBotImConnectionAddable(input, options);
            guard();
          },
          addBotImConnection: (input, options) => add(input, options),
          removeBotImConnection: id => serializeTeammateChange(() => removeConnection(personal.removal, id)),
          clearPersonalChannelChoice(channel) { guard(); return clearPersonalChannelChoice(channel); },
        };
      },
    }) || undefined;
  }
  return team;
}
