import type { requestFeishuAppRegistration, requestWecomAppRegistration } from '@cindy/im';
import type { BotImConnectionListPayload, BotImFeishuRegistrationStatus, BotImWecomRegistrationStatus } from '../../../desktop/src/shared/botImConnection.js';
import { connectionViewOf } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { listBotImConnections, personalFeishuReply } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  SECRET_KEYS_BY_CHANNEL, createTeammateImRuntime, type BotImRuntimePorts, type TeammateTransportPorts,
} from '../../../desktop/src/main/im/shared/botImConnectionRuntimeCore.js';

import type { PersonalAdoptionPorts } from '../../../desktop/src/main/im/shared/botImPersonalAdoptionCore.js';
import { createBotImConnectionAdd } from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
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
    setWechatCompanionBinding: (...args: Parameters<typeof runtime.setWechatCompanionBinding>) =>
      runChange(() => runtime.setWechatCompanionBinding(...args)),
    startBotImConnections() { check(); return runtime.startBotImConnections(); },
    async beginBotImRetirement() {
      retiring = true;
      await Promise.all([changes, runtime.beginBotImRetirement()]);
    },
    stopBotImConnections: () => runtime.stopBotImConnections(true),
  };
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
        const valid = (check: () => void) => { try { check(); return true; } catch { return false; } };
        guard();
        const { connections, personal } = createTeammateSources(team, guard, guard, receipt);
        const committedListPayload = () => {
          receipt();
          const reply = personalFeishuReply();
          return {
            connections: listBotImConnections().map(record => connectionViewOf(record, team.liveCommitted(record.id))),
            ...(reply ? { personalFeishuReply: reply } : {}),
          };
        };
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
          addBotImConnection: (input, options) => serializeTeammateChange(() => {
            let committed = false;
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
                return team.instantiate(record, () => committed ? current() : guard());
              },
            });
            return add.add(input, { ...options, assertCommittedOwner() { receipt(); committed = true; } });
          }),
          removeBotImConnection: id => serializeTeammateChange(() => removeConnection(personal.removal, id)),
          clearPersonalChannelChoice(channel) { guard(); return clearPersonalChannelChoice(channel); },
        };
      },
    }) || undefined;
  }
  return team;
}
