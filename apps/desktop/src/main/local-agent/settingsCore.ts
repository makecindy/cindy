import {
  isLocalAgentConfirmationAnswer,
  type LocalAgentConfirmation,
  type LocalAgentConfirmationAnswer,
  type LocalAgentConnection,
} from '../../shared/localAgent.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createLocalAgentServer } from './server.js';

type ConnectionServer = Pick<Awaited<ReturnType<typeof createLocalAgentServer>>,
  'captureGrantAuthority' | 'connections' | 'revoke' | 'revokeAll' | 'setCreateVisibleSessions'>;

export interface LocalAgentSettingsPorts {
  current(): Promise<ConnectionServer> | undefined;
  startupFailure(): unknown;
  owner(): string;
  boundaryPending(): boolean;
  confirm(copy: Omit<LocalAgentConfirmation, 'requestId'>, connectionId?: string): Promise<boolean>;
  operation<T>(action: () => Promise<T>): Promise<T>;
  t(key: string): string;
}

export interface LocalAgentServiceStamp {
  readonly serviceGeneration: number;
  readonly serviceInstance: string;
}

export function matchesLocalAgentService(live: LocalAgentServiceStamp, original: LocalAgentServiceStamp): boolean {
  const { serviceInstance, serviceGeneration } = original;
  return Number.isSafeInteger(serviceGeneration) && serviceGeneration >= 0 &&
    typeof serviceInstance === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(serviceInstance) &&
    live.serviceGeneration === serviceGeneration && live.serviceInstance === serviceInstance;
}

export interface LocalAgentInstallation extends LocalAgentServiceStamp {
  readonly signal: AbortSignal;
  readonly owner: string;
}

export function createInstalledLocalAgentSettings(
  ports: LocalAgentSettingsPorts & {
    installation(): LocalAgentInstallation | undefined;
    revision(): number;
  },
) {
  function capture() {
    const original = ports.installation();
    const server = ports.current();
    const owner = ports.owner();
    const revision = ports.revision();
    const eligible = !server || original?.owner === owner;
    const current = () => !ports.boundaryPending() && ports.revision() === revision &&
      owner === ports.owner() && ports.current() === server && ports.installation() === original &&
      (!server || (!!original && !original.signal.aborted));
    const settings = createLocalAgentSettingsCore({ ...ports, boundaryPending: () => !eligible || !current() });
    return { eligible, current, settings };
  }

  return {
    capture,
    localAgentConnections(check?: () => void) {
      return capture().settings.localAgentConnections(check);
    },
    revokeLocalAgentConnections(id?: unknown, check?: () => void) {
      return capture().settings.revokeLocalAgentConnections(id, check);
    },
    setLocalAgentCreateVisibleSessions(id: unknown, enabled: unknown, check?: () => void) {
      return capture().settings.setLocalAgentCreateVisibleSessions(id, enabled, check);
    },
  };
}

export function createLocalAgentSettingsCore(ports: LocalAgentSettingsPorts) {
  async function localAgentConnections(
    assertCaller = () => {},
  ): Promise<LocalAgentConnection[]> {
    return ports.operation(async () => {
      const owner = ports.owner();
      const current = ports.current();
      const failure = ports.startupFailure();
      if (!current && failure) throw failure;
      const server = current ? await current : undefined;
      assertCaller();
      if (owner !== ports.owner() || ports.boundaryPending()) throwIpcError('PERMISSION_DENIED', 'Connection unavailable');
      if (server && !server.captureGrantAuthority()()) throwIpcError('PRECONDITION_FAILED', 'Original local agent required');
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
      if (!server || ports.current() !== pendingServer || owner !== ports.owner() || ports.boundaryPending()) return false;
      const original = server.connections();
      const selected = original.find(connection => connection.id === connectionId);
      if (connectionId !== undefined && !selected) return false;
      const current = server.captureGrantAuthority(selected?.id);
      if (!current() || ports.current() !== pendingServer) return false;
      const approved = await ports.confirm({
        title: ports.t('localAgent.title'),
        message: selected
          ? ports.t('localAgent.revokeOneMessage').replaceAll('{{app}}', () => selected.name)
          : ports.t('localAgent.revokeMessage'),
        detail: selected ? ports.t('localAgent.revokeOneDetail') : ports.t('localAgent.revokeDetail'),
        cancelText: ports.t('localAgent.cancel'),
        confirmText: ports.t('localAgent.revoke'),
      }, selected?.id);
      assertCaller();
      if (
        !approved || !current() ||
        owner !== ports.owner() ||
        ports.boundaryPending() ||
        ports.current() !== pendingServer
      )
        return false;
      const latest = server.connections();
      const remains = (row: LocalAgentConnection) => latest.some(next =>
        next.id === row.id && next.clientId === row.clientId && next.name === row.name);
      if (selected) return remains(selected) && server.revoke(selected.id);
      if (original.length !== latest.length || !original.every(remains)) return false;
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
      return server.setCreateVisibleSessions(connectionId, enabled, () => {
        assertCaller();
        if (ports.current() !== pendingServer || owner !== ports.owner() || ports.boundaryPending())
          throwIpcError('PERMISSION_DENIED', 'Connection unavailable');
      });
    });
  }

  return { localAgentConnections, revokeLocalAgentConnections, setLocalAgentCreateVisibleSessions };
}

export function answerLocalAgentConfirmation(
  requestId: unknown, answer: unknown, boundaryPending: () => boolean,
  resolve: (id: string, answer: LocalAgentConfirmationAnswer) => boolean,
): boolean {
  if (typeof requestId !== 'string' || requestId.length > 128 || !isLocalAgentConfirmationAnswer(answer)) return false;
  return !boundaryPending() && resolve(requestId, answer);
}
