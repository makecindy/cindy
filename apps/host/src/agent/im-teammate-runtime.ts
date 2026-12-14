import type { requestFeishuAppRegistration, requestWecomAppRegistration } from '@cindy/im';
import type { BotImFeishuRegistrationStatus, BotImWecomRegistrationStatus } from '../../../desktop/src/shared/botImConnection.js';
import {
  createTeammateImRuntime, type BotImRuntimePorts, type TeammateTransportPorts,
} from '../../../desktop/src/main/im/shared/botImConnectionRuntimeCore.js';

interface RegistrationPorts {
  postForm: Parameters<typeof requestFeishuAppRegistration>[0];
  getJson: Parameters<typeof requestWecomAppRegistration>[0];
  feishuStatus(status: BotImFeishuRegistrationStatus): void;
  wecomStatus(owner: string, status: BotImWecomRegistrationStatus): void;
}

export function createHostTeammateRuntime(ports: BotImRuntimePorts, transports: TeammateTransportPorts, registration: RegistrationPorts) {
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
  const runtime = createTeammateImRuntime({ ...ports, captureWriter: () => checkOwner }, transports);
  let changes: Promise<void> = Promise.resolve();
  function runChange<T>(operation: (assertCurrent: () => void) => Promise<T>) {
    check();
    const result = changes.then(() => { check(); return operation(checkOwner); });
    changes = result.then(() => {}, () => {});
    return result;
  }
  return {
    live(id: string) { check(); return runtime.live(id); },
    instantiate: runtime.instantiate,
    release: runtime.releaseInstance,
    readSecret(key: string) { check(); return ports.credentials.read(key); },
    removeSecret(key: string) { check(); ports.credentials.remove(key); },
    broadcast() { check(); runtime.broadcast(); },
    postForm: (...args: Parameters<RegistrationPorts['postForm']>) => { check(); return registration.postForm(...args); },
    getJson: (...args: Parameters<RegistrationPorts['getJson']>) => { check(); return registration.getJson(...args); },
    feishuStatus(status: BotImFeishuRegistrationStatus) { check(); registration.feishuStatus(status); },
    wecomStatus(scope: string, status: BotImWecomRegistrationStatus) {
      check();
      if (scope.split('\u0000')[0] === owner) registration.wecomStatus(scope, status);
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
}
