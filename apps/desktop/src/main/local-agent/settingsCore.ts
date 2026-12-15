import type { LocalAgentConfirmation, LocalAgentConnection } from '../../shared/localAgent.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createLocalAgentServer } from './server.js';

type ConnectionServer = Pick<Awaited<ReturnType<typeof createLocalAgentServer>>,
  'connections' | 'revoke' | 'revokeAll' | 'setCreateVisibleSessions' | 'setObserveLocalTasks'>;

export interface LocalAgentSettingsPorts {
  current(): Promise<ConnectionServer> | undefined;
  startupFailure(): unknown;
  owner(): string;
  boundaryPending(): boolean;
  confirm(copy: Omit<LocalAgentConfirmation, 'requestId'>): Promise<boolean>;
  operation<T>(action: () => Promise<T>): Promise<T>;
  t(key: string): string;
}

export function createLocalAgentSettingsCore(ports: LocalAgentSettingsPorts) {
  async function localAgentConnections(
    assertCaller = () => {},
  ): Promise<LocalAgentConnection[]> {
    return ports.operation(async () => {
      const current = ports.current();
      const failure = ports.startupFailure();
      if (!current && failure) throw failure;
      const server = current ? await current : undefined;
      assertCaller();
      return server?.connections() ?? [];
    });
  }

  async function revokeLocalAgentConnections(
    connectionId?: unknown,
    assertCaller = () => {},
  ): Promise<boolean> {
    if (
      connectionId !== undefined &&
      (typeof connectionId !== 'string' || !connectionId || connectionId.length > 128)
    ) {
      throwIpcError('INVALID_PARAMS', ports.t('localAgent.invalidConnection'));
    }
    return ports.operation(async () => {
      const owner = ports.owner();
      const pendingServer = ports.current();
      const server = pendingServer ? await pendingServer : undefined;
      assertCaller();
      if (owner !== ports.owner() || ports.boundaryPending()) return false;
      if (!server) return false;
      const selected =
        connectionId === undefined
          ? undefined
          : server.connections().find((connection) => connection.id === connectionId);
      if (connectionId !== undefined && !selected) return false;
      const approved = await ports.confirm({
        title: ports.t('localAgent.title'),
        message: selected
          ? ports.t('localAgent.revokeOneMessage').replaceAll('{{app}}', () => selected.name)
          : ports.t('localAgent.revokeMessage'),
        detail: selected ? ports.t('localAgent.revokeOneDetail') : ports.t('localAgent.revokeDetail'),
        cancelText: ports.t('localAgent.cancel'),
        confirmText: ports.t('localAgent.revoke'),
      });
      assertCaller();
      if (
        !approved ||
        owner !== ports.owner() ||
        ports.boundaryPending() ||
        ports.current() !== pendingServer
      )
        return false;
      if (selected) return server.revoke(selected.id);
      await server.revokeAll();
      return true;
    });
  }

  async function setLocalAgentCreateVisibleSessions(
    connectionId: unknown,
    enabled: unknown,
    assertCaller = () => {},
  ): Promise<boolean> {
    if (
      typeof connectionId !== 'string' ||
      !connectionId ||
      connectionId.length > 128 ||
      typeof enabled !== 'boolean'
    )
      throwIpcError('INVALID_PARAMS', ports.t('localAgent.invalidConnection'));
    return ports.operation(async () => {
      const owner = ports.owner();
      const pendingServer = ports.current();
      const server = pendingServer ? await pendingServer : undefined;
      assertCaller();
      if (
        !server ||
        ports.current() !== pendingServer ||
        owner !== ports.owner() ||
        ports.boundaryPending()
      )
        return false;
      return server.setCreateVisibleSessions(connectionId, enabled);
    });
  }

  async function setLocalAgentObserveLocalTasks(
    connectionId: unknown,
    enabled: unknown,
    assertCaller = () => {},
  ): Promise<boolean> {
    if (
      typeof connectionId !== 'string' ||
      !connectionId ||
      connectionId.length > 128 ||
      typeof enabled !== 'boolean'
    )
      throwIpcError('INVALID_PARAMS', ports.t('localAgent.invalidConnection'));
    return ports.operation(async () => {
      const owner = ports.owner();
      const pendingServer = ports.current();
      const server = pendingServer ? await pendingServer : undefined;
      assertCaller();
      if (
        !server ||
        ports.current() !== pendingServer ||
        owner !== ports.owner() ||
        ports.boundaryPending()
      )
        return false;
      return server.setObserveLocalTasks(connectionId, enabled);
    });
  }

  return {
    localAgentConnections,
    revokeLocalAgentConnections,
    setLocalAgentCreateVisibleSessions,
    setLocalAgentObserveLocalTasks,
  };
}

export function answerLocalAgentConfirmation(
  requestId: unknown, confirmed: unknown, boundaryPending: () => boolean,
  resolve: (id: string, answer: boolean) => boolean,
): boolean {
  if (typeof requestId !== 'string' || requestId.length > 128 || typeof confirmed !== 'boolean') return false;
  return !boundaryPending() && resolve(requestId, confirmed);
}
