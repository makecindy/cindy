import {
  parseRemoteDesktopRequest,
  type RemoteDesktopCapabilities,
  type RemoteDesktopPermissions,
} from '@cindy/device-link';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { ActiveRemoteDesktopSummary, RemoteDaemonEdgeConfig, RemoteDaemonSettings } from '../../../remote-daemon/src/protocol.js';
import type { startDesktopStandby } from '../../../desktop/src/main/remote-daemon-bridge/standby.js';
import type { createDesktopTurnProvisionerCore } from '../../../desktop/src/main/remote-daemon-bridge/desktopTurnCore.js';
import type { DesktopStopReason } from '../../../desktop/src/main/remote-desktop/controller.js';
import { createStandbyRemoteDesktopRouter, type StandbyRemoteDesktopService } from '../../../desktop/src/main/remote-desktop/standbyRouting.js';
import type { HostStopOwner } from '../agent/hostStopCore.js';
import { createHostRemoteUnlock, type HostUnlockWindow } from './remoteUnlockCore.js';

export const HOST_REMOTE_DESKTOP_NOTES = Object.freeze([
  'The remote desktop service and Host use one saved device identity, and the relay keeps only its newest connection. Host therefore waits for a running service to join the local bridge before it goes online, and the service keeps the connection until then. When the service does not join, Host claims the connection a moment before it connects, so the service leaves first.',
  'The authorization scope is the same text the desktop writes, so a computer that moves to Host keeps the permission it already gave.',
  'Closing Host waits until everything remote desktop is writing has finished, because a file that changes later would make the next start ask for a computer restart. Requests to the server are cut short, and a later start repeats them.',
  'The window can only report the end of an unlock while it is connected. Host therefore disconnects it after a running unlock has ended or the wait is over.',
  'That wait is shorter when the computer is about to end Host by force, so the tasks, files and database still get their turn. When the time is up, Host stops the system commands it was waiting for, because they would keep the process open, and does not record a clean exit.',
  'Plugin screens and single-window handoff need the desktop window. Host does not offer them and answers with a clear error.',
]);

const SERVICE_JOIN_LIMIT_MS = 8_000;
const CLAIM_NOTICE_MS = 2_500;
const REQUEST_WAIT_MS = 5_000;
const REJOIN_DELAY_MS = 2_000;
const REVOKE_LIMIT_MS = 5_000;

export const CONTROL_STOP_CLOSE_LIMIT_MS = 5_000;
export const LINUX_SIGTERM_CLOSE_LIMIT_MS = 3_000;
export const FORCED_STOP_CLOSE_LIMIT_MS = 1_000;
export const MAC_SIGTERM_CLOSE_LIMIT_MS = 800;

export function remoteDesktopCloseLimitMsForStop(
  owner: Pick<HostStopOwner, 'source'>,
  platform: NodeJS.Platform = process.platform,
): number {
  if (owner.source === 'sigterm') return platform === 'darwin' ? MAC_SIGTERM_CLOSE_LIMIT_MS : LINUX_SIGTERM_CLOSE_LIMIT_MS;
  if (owner.source === 'windows-shutdown' || owner.source === 'ownership') return FORCED_STOP_CLOSE_LIMIT_MS;
  return CONTROL_STOP_CLOSE_LIMIT_MS;
}

type StandbyOptions = Parameters<typeof startDesktopStandby>[0];

export interface HostRemoteDesktopService extends StandbyRemoteDesktopService {
  readonly isConnected: boolean;
  readonly currentRemoteDesktop: ActiveRemoteDesktopSummary | null;
  desktopPermissions(): Promise<{ capture: boolean; control: boolean; macSupervisor?: boolean }>;
  stopRemoteDesktopLease(lease: string): Promise<unknown>;
}

export interface HostRemoteDesktopAccount {
  ownerId: string;
  deviceId: string;
  realm: 'cn' | 'global';
  agentNetBase: string;
}

export interface HostRemoteDesktopLink {
  settings(): RemoteDaemonSettings & { agentNetEnabled?: boolean; agentNetOnlyEncrypted?: boolean };
  identityRefused(): boolean;
  edgeConfig(): Promise<RemoteDaemonEdgeConfig | null>;
  agentNetClient(): AgentNetClient | null;
  turnOff(): Promise<unknown>;
  connect(): void;
}

export interface HostRemoteDesktopPorts {
  profile: string;
  installDir: string;
  serviceName: string;
  account(): HostRemoteDesktopAccount | null | undefined;
  savedSettings: HostRemoteDesktopLink['settings'];
  service(): HostRemoteDesktopService | null;
  serviceOwnsConnection(): Promise<boolean>;
  startStandby: typeof startDesktopStandby;
  turn(client: () => AgentNetClient | null, closing: AbortSignal): ReturnType<typeof createDesktopTurnProvisionerCore>;
  loadIce: StandbyOptions['loadIce'];
  unlockPlatform?: NodeJS.Platform;
  unlockWindow(): HostUnlockWindow | null;
  stopCommands(): void;
  activityChanged(): void;
  permissionsNeeded(): void;
}

export interface HostRemoteDesktopState {
  attached: boolean;
  active: ActiveRemoteDesktopSummary | null;
  stopRequested: boolean;
}

function after(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

function within(ms: number, work: Promise<unknown>): Promise<boolean> {
  return new Promise(resolve => {
    const cancel = after(ms, () => resolve(false));
    void work.then(() => {}, () => {}).then(() => { cancel(); resolve(true); });
  });
}

function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const give = () => resolve(null);
    signal.addEventListener('abort', give, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', give));
  });
}

const permission = (granted: boolean) => granted ? 'granted' as const : 'missing' as const;

export function createHostRemoteDesktop(ports: HostRemoteDesktopPorts) {
  let link: HostRemoteDesktopLink | null = null;
  let standby: ReturnType<typeof startDesktopStandby> | null = null;
  let started: Promise<void> | undefined;
  let closeEnded: Promise<unknown> = Promise.resolve();
  let changed: () => void = () => {};
  let mayConnect = false;
  let claimed = false;
  let ownership: Promise<boolean> | undefined;
  let cancelJoinLimit: (() => void) | undefined;
  let cancelRejoin: (() => void) | undefined;
  let revoked = false;
  let attachedBefore = false;
  let closed = false;
  const closing = new AbortController();
  let stopRequested = false;
  const joining = new Set<() => void>();

  const attached = () => {
    const service = ports.service();
    return service?.isDesktopStandby ? service : null;
  };
  const settings = () => (link ?? { settings: ports.savedSettings }).settings();
  const enabled = () => {
    const current = settings();
    return current.remoteControlEnabled && current.remoteDesktopEnabled;
  };
  const authorized = (peer: string) => enabled() && !settings().revokedControllers.includes(peer);
  const turn = ports.turn(() => link?.agentNetClient() ?? null, closing.signal);
  const unlock = createHostRemoteUnlock({
    platform: ports.unlockPlatform,
    window: ports.unlockWindow,
    account() {
      const account = ports.account();
      return account ? { realm: account.realm, membership: account.ownerId, authDevice: account.deviceId } : null;
    },
    allowed: peer => !closed && !link?.identityRefused() && authorized(peer),
  });

  const router = createStandbyRemoteDesktopRouter({
    platform: () => process.platform,
    isAuthorized: authorized,
    getStandbyService: () => {
      const service = attached();
      return service && {
        isDesktopStandby: true,
        get currentRemoteDesktop() { return service.currentRemoteDesktop; },
        desktopPermissions: async () => ({ capture: true, control: true }),
        requestDesktop: (peer, request) => service.requestDesktop(peer, request),
        ...(service.fetchStatus ? { fetchStatus: () => service.fetchStatus!() } : {}),
      };
    },
    hasEmbeddedState: () => false,
    embeddedPeer: () => null,
    hasEmbeddedLease: () => false,
    requestEmbedded: async (_peer, value) => answerWithoutWindow(value),
    stopEmbeddedForTakeover: async () => {},
    stopEmbeddedForCancel: async () => {},
    preflightHandoff: async () => { throw new Error('DESKTOP_HANDOFF_UNAVAILABLE'); },
    preflightScreen: async () => { throw new Error('DESKTOP_SCREEN_UNAVAILABLE'); },
    onOverlaySync: () => ports.activityChanged(),
  });

  async function readPermissions(): Promise<RemoteDesktopPermissions> {
    const access = await attached()?.desktopPermissions();
    if (!access) throw new Error('DESKTOP_PERMISSIONS_UNAVAILABLE');
    return { screenRecording: permission(access.capture), accessibility: permission(access.control) };
  }

  function answerWithoutWindow(value: unknown): unknown {
    const request = parseRemoteDesktopRequest(value);
    if (request.op === 'sessions') return { sessions: [] };
    if (request.op === 'forceStop') return { stopped: 0 };
    if (request.op === 'screens') throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
    if (request.op === 'lockScreen') throw new Error('DESKTOP_LOCK_UNAVAILABLE');
    if (request.op === 'permissions') {
      if (request.action === 'guide') ports.permissionsNeeded();
      return readPermissions();
    }
    if (request.op === 'start') {
      if (request.handoff !== undefined) throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
      if (request.screen !== undefined) throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
    }
    throw new Error(request.op === 'start' || request.op === 'capabilities' ? 'DEVICE_LINK_BUSY' : 'DESKTOP_LEASE_EXPIRED');
  }

  async function describe(result: unknown): Promise<unknown> {
    if (!result || typeof result !== 'object') return result;
    const caps = { ...result } as Partial<RemoteDesktopCapabilities>;
    delete caps.handoffWindow;
    delete caps.liveScreens;
    if (process.platform === 'darwin' && caps.enabled === true) {
      const permissions = await readPermissions().catch(() => null);
      if (permissions) caps.permissions = permissions;
    }
    return caps;
  }

  function waitForService(): Promise<void> {
    if (attached() || closed) return Promise.resolve();
    changed();
    return new Promise(resolve => {
      const done = () => { cancel(); joining.delete(done); resolve(); };
      const cancel = after(REQUEST_WAIT_MS, done);
      joining.add(done);
    });
  }

  async function request(peer: string, value: unknown): Promise<unknown> {
    const current = settings();
    if (!current.remoteControlEnabled || current.revokedControllers.includes(peer)) throw new Error('DESKTOP_UNAVAILABLE');
    const op = value && typeof value === 'object' ? (value as { op?: unknown }).op : undefined;
    if (!current.remoteDesktopEnabled) {
      if (op !== 'capabilities') throw new Error('DESKTOP_UNAVAILABLE');
      return { version: 1, enabled: false, canControl: false, platform: process.platform, displays: [] } satisfies RemoteDesktopCapabilities;
    }
    if (op === 'credential') return unlock.request(peer, value);
    await waitForService();
    const result = await router.route(peer, value, 'relay');
    return op === 'capabilities' ? describe(result) : result;
  }

  function openConnection(): void {
    if (mayConnect || closed) return;
    mayConnect = true;
    cancelJoinLimit?.();
    link?.connect();
    claimed = false;
  }

  function activity(): void {
    const present = attached() !== null;
    if (present) {
      cancelRejoin?.();
      openConnection();
      for (const done of [...joining]) done();
    } else if (attachedBefore && !closed) {
      cancelRejoin?.();
      cancelRejoin = after(REJOIN_DELAY_MS, () => changed());
    }
    attachedBefore = present;
    ports.activityChanged();
  }

  function scope(): string | null | undefined {
    const account = ports.account();
    if (account) revoked = false;
    if (revoked) return null;
    if (!account) return account;
    if (link?.identityRefused()) return null;
    const { agentNetEnabled, agentNetOnlyEncrypted } = settings();
    return JSON.stringify([account.ownerId, account.deviceId, account.realm,
      JSON.stringify([null, account.agentNetBase, null, agentNetEnabled === true, agentNetOnlyEncrypted === true])]);
  }

  function start(): Promise<void> {
    return started ??= Promise.resolve().then(() => { if (!closed) startStandby(); });
  }

  function startStandby(): void {
    standby = ports.startStandby({
      profile: ports.profile,
      installDir: ports.installDir,
      serviceName: ports.serviceName,
      scope,
      settings: () => {
        const { remoteControlEnabled, remoteDesktopEnabled, revokedControllers } = settings();
        return { remoteControlEnabled, remoteDesktopEnabled, revokedControllers };
      },
      config: async () => link && await unlessAborted(closing.signal, link.edgeConfig()),
      provisionTurn: turn.provision,
      revokeTurn: turn.revoke,
      disableDesktop: async () => {
        stopRequested = true;
        try {
          if (!link) throw new Error('HOST_LINK_UNAVAILABLE');
          await link.turnOff();
          stopRequested = false;
        } finally {
          ports.activityChanged();
        }
      },
      loadIce: ports.loadIce,
      onActivity: activity,
      onMacStandbyReady: ports.permissionsNeeded,
      onChange: listener => { changed = listener; return () => { changed = () => {}; }; },
    });
  }

  return {
    request,
    start,
    mayConnect: () => mayConnect,
    claimsConnection: () => claimed,
    settingsChanged(): void {
      unlock.settingsChanged();
      changed();
    },
    bind(next: HostRemoteDesktopLink): void {
      link = next;
      if (closed) return;
      ownership ??= start().then(ports.serviceOwnsConnection).catch(() => false);
      void ownership.then(owned => {
        if (link !== next || mayConnect) return;
        if (!owned || !enabled()) { openConnection(); return; }
        cancelJoinLimit?.();
        cancelJoinLimit = after(SERVICE_JOIN_LIMIT_MS - CLAIM_NOTICE_MS, () => {
          if (!enabled()) { openConnection(); return; }
          claimed = true;
          cancelJoinLimit = after(CLAIM_NOTICE_MS, openConnection);
        });
      });
      changed();
    },
    async stop(peer?: string, _lockScreen?: boolean, reason: DesktopStopReason = 'host-stop'): Promise<void> {
      unlock.close(peer);
      if (closed || reason === 'shutdown') return;
      router.cancel(peer);
      if (reason === 'peer-closed') return;
      const service = attached();
      const active = service?.currentRemoteDesktop;
      if (!service || !active || (peer && active.peer !== peer)) return;
      await Promise.allSettled((active.leases ?? [active.lease]).map(lease => service.stopRemoteDesktopLease(lease)));
    },
    signalingLost: (peer?: string): void => { if (peer !== undefined) unlock.close(peer); },
    async revoke(): Promise<void> {
      if (closed) return;
      revoked = true;
      claimed = false;
      router.cancel();
      unlock.close();
      changed();
      await within(REVOKE_LIMIT_MS, unlessAborted(closing.signal, Promise.all([start().then(() => standby?.settled()), turn.revoke()])));
    },
    state(): HostRemoteDesktopState {
      const service = attached();
      return { attached: service !== null, active: service?.isConnected ? service.currentRemoteDesktop : null, stopRequested };
    },
    readPermissions: () => attached()?.desktopPermissions() ?? Promise.resolve(null),
    async stopByUser(): Promise<void> {
      router.cancel();
      unlock.close();
      const service = attached();
      const active = service?.currentRemoteDesktop;
      for (const lease of active?.leases ?? (active ? [active.lease] : [])) await service!.stopRemoteDesktopLease(lease);
    },
    async close(limitMs: number): Promise<void> {
      closed = true;
      claimed = false;
      unlock.close();
      closing.abort();
      cancelJoinLimit?.();
      cancelRejoin?.();
      standby?.();
      for (const done of [...joining]) done();
      const finished = within(limitMs, Promise.all([standby?.settled(), turn.settled(), unlock.settled()]));
      closeEnded = finished;
      if (await finished) return;
      ports.stopCommands();
      throw new Error('REMOTE_DESKTOP_CLOSE_TIMED_OUT');
    },
    async unlockEnded(): Promise<void> {
      await Promise.race([unlock.settled(), closeEnded]);
    },
  };
}

export type HostRemoteDesktop = ReturnType<typeof createHostRemoteDesktop>;
