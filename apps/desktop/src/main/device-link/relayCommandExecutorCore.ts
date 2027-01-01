import { parseSelfHostedRelayCommand, type SelfHostedRelayCommand, type SelfHostedRelayCommandResult } from '../../shared/selfHostedRelay.js';
import { runLocalRelayCommand, withDeviceOperation } from '../commands/remoteTaskCommandsCore.js';

export type RelayCommand = SelfHostedRelayCommand;
export type RelayResult = SelfHostedRelayCommandResult;
export type RelayCheck = () => void;
export type RelayActions = {
  [K in RelayCommand['type']]: (command: Extract<RelayCommand, { type: K }>) => RelayResult | Promise<RelayResult>;
};

type Input<K> = Extract<RelayCommand, {type: K}>;
type Result = RelayResult | Promise<RelayResult>;
export interface RelayOperations {
  state(): RelayResult['state'];
  resetCredentials(): Result;
  setEncryption(enabled: boolean): Result;
  setAgentNet(enabled: boolean): Result;
  peerAgentNet(id: string, request: Input<'peer-agent-net'>['request']): Promise<NonNullable<RelayResult['peer']>>;
  peerAppUpdate(id: string, request: Input<'peer-app-update'>['request']): Promise<NonNullable<RelayResult['peerUpdate']>>;
  selfAppUpdate(request: Input<'self-app-update'>['request']): Promise<NonNullable<RelayResult['peerUpdate']>>;
  enableHost(command: Input<'enable-host'>): Result;
  useOfficial(): Result;
  createJoinLink(fresh: boolean): Result;
  decide(id: string, approve: boolean): Result;
  join(link: string): Result;
  refresh(): Promise<void>;
  revokeTenant(id: string): Result;
  joinAccount(deviceId: string, relayId: string): Result;
  cancelJoin(): void;
  deploy(command: Input<'deploy'>): Result;
  exportBootstrap?(id: string): Result;
  upgrade(id: string): Result;
  uninstall(id: string, removeData: boolean): Result;
  forget(id: string): Result;
  use(id: string): Result;
  rename(id: string, name: string): Result;
  checkServer(id: string): Result;
  dismiss(): void;
  status(id: string): Result;
}

export function createRelayActions(p: RelayOperations): RelayActions {
  return {
    state: () => ({ state: p.state() }),
    'reset-unreadable-agent-net-credentials': () => p.resetCredentials(),
    'set-agent-net-encryption': c => p.setEncryption(c.enabled),
    'set-agent-net': c => p.setAgentNet(c.enabled),
    'peer-agent-net': async c => ({ state: p.state(), peer: await p.peerAgentNet(c.deviceId, c.request) }),
    'peer-app-update': async c => ({ state: p.state(), peerUpdate: await p.peerAppUpdate(c.deviceId, c.request) }),
    'self-app-update': async c => ({ state: p.state(), peerUpdate: await p.selfAppUpdate(c.request) }),
    'enable-host': c => p.enableHost(c),
    'disable-host': () => p.useOfficial(),
    'use-official': () => p.useOfficial(),
    'create-join-link': c => p.createJoinLink(c.fresh === true),
    decide: c => p.decide(c.requestId, c.approve),
    join: c => p.join(c.link),
    'refresh-account-relays': async () => { await p.refresh(); return { state: p.state() }; },
    'revoke-tenant': c => p.revokeTenant(c.tenantId),
    'join-account-relay': c => p.joinAccount(c.ownerDeviceId, c.relayId),
    'cancel-join': () => { p.cancelJoin(); return { state: p.state() }; },
    deploy: c => p.deploy(c),
    'export-agent-net-bootstrap': c => p.exportBootstrap?.(c.relayId) ?? { state: p.state(), error: 'NOT_OWNER' },
    'upgrade-deployment': c => p.upgrade(c.relayId),
    'uninstall-deployment': c => p.uninstall(c.relayId, c.removeData),
    'forget-deployment': c => p.forget(c.relayId),
    'use-deployment': c => p.use(c.relayId),
    'rename-deployment': c => p.rename(c.relayId, c.name),
    'check-server': c => p.checkServer(c.sshHostId),
    'dismiss-deploy-job': () => { p.dismiss(); return { state: p.state() }; },
    'deployment-status': c => p.status(c.relayId),
  };
}

export function dispatchRelayCommand<K extends RelayCommand['type']>(
  actions: RelayActions, command: Extract<RelayCommand, { type: K }> & { type: K },
) {
  return actions[command.type](command);
}

export function runRelayCommand(raw: unknown, ports: {
  remote(): boolean;
  capture(): RelayCheck;
  execute(command: RelayCommand, check: RelayCheck): Promise<RelayResult> | RelayResult;
  changed(): void;
}) {
  let original: RelayCheck;
  const check = () => {
    original ??= ports.capture();
    original();
  };
  return runLocalRelayCommand(raw, {
    remote: ports.remote,
    check,
    parse: parseSelfHostedRelayCommand,
    execute: async command => withDeviceOperation(check, () => ports.execute(command, check)),
    changed: () => { check(); ports.changed(); check(); },
  });
}
