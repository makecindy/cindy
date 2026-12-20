import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  createMaintenanceDrain,
  hostMaintenanceSources,
  type MaintenanceActivity,
  type MaintenanceDrain,
} from '../maintenance-drain.js';
import {
  createHostMaintenanceActivityController,
  type DeviceLinkActivityHolder,
  type HostMaintenanceActivityPorts,
  type PluginGatewayActivityHolder,
  type PluginRuntimeActivityHolder,
  type TerminalActivityHolder,
} from '../agent/maintenance/maintenanceActivityCore.js';

export type MaintenanceHolderKind = 'hostTerminal' | 'pluginRuntime' | 'pluginGateway' | 'deviceLink';
export type MaintenanceHolderRetirer = (...kinds: MaintenanceHolderKind[]) => void;

export interface HostMaintenanceDrainAssemblyPorts extends Omit<HostMaintenanceActivityPorts, 'windowTerminal'> {
  readonly windowTerminal?: () => TerminalActivityHolder | null;
  readonly baseSources: Omit<MaintenanceActivity, 'terminal' | 'ghost' | 'slot' | 'remote'>;
  readonly confirmations: {
    orca(): number;
    files(): number;
    plugins(): number;
  };
  readonly wakeQueues: () => void;
  readonly onSessionInvalidated?: (listener: () => void) => () => void;
  readonly onProfileHold?: (listener: () => void) => () => void;
}

interface HolderRegistration<T> {
  readonly holder: T;
  readonly token: number;
}

interface ActiveRegistrations {
  hostTerminal: HolderRegistration<TerminalActivityHolder> | null;
  pluginRuntime: HolderRegistration<PluginRuntimeActivityHolder> | null;
  pluginGateway: HolderRegistration<PluginGatewayActivityHolder> | null;
  deviceLink: HolderRegistration<DeviceLinkActivityHolder> | null;
}

export function assembleHostMaintenanceDrain(ports: HostMaintenanceDrainAssemblyPorts) {
  let registeredWindowTerminal: TerminalActivityHolder | null = null;
  const activeRegistrations: ActiveRegistrations = {
    hostTerminal: null,
    pluginRuntime: null,
    pluginGateway: null,
    deviceLink: null,
  };

  const activity = createHostMaintenanceActivityController({
    readScope: ports.readScope,
    windowTerminal: () => ports.windowTerminal?.() ?? registeredWindowTerminal,
    isRemoteDaemonTransitioning: ports.isRemoteDaemonTransitioning,
    cindySlot: ports.cindySlot,
  });
  const sources = hostMaintenanceSources(
    {
      ...ports.baseSources,
      terminal: activity.probes.terminal,
      remote: activity.probes.remote,
    },
    ports.confirmations,
    activity.probes,
  );
  const maintenance: MaintenanceDrain = createMaintenanceDrain(sources, ports.wakeQueues);
  activity.bindDrain(maintenance);

  const onBoundary = () => {
    activity.noteBoundaryOrHold();
  };
  const unsubscribeSessionInvalidated = ports.onSessionInvalidated?.(onBoundary);
  const unsubscribeProfileHold = ports.onProfileHold?.(onBoundary);

  function retireCaptured(kind: MaintenanceHolderKind, snapshot: ActiveRegistrations): void {
    if (kind === 'hostTerminal') {
      const reg = snapshot.hostTerminal;
      if (!reg) return;
      activity.retireHostTerminal(reg.holder, reg.token);
      if (activeRegistrations.hostTerminal?.token === reg.token) {
        activeRegistrations.hostTerminal = null;
      }
      return;
    }
    if (kind === 'pluginRuntime') {
      const reg = snapshot.pluginRuntime;
      if (!reg) return;
      activity.retirePluginRuntime(reg.holder, reg.token);
      if (activeRegistrations.pluginRuntime?.token === reg.token) {
        activeRegistrations.pluginRuntime = null;
      }
      return;
    }
    if (kind === 'pluginGateway') {
      const reg = snapshot.pluginGateway;
      if (!reg) return;
      activity.retirePluginGateway(reg.holder, reg.token);
      if (activeRegistrations.pluginGateway?.token === reg.token) {
        activeRegistrations.pluginGateway = null;
      }
      return;
    }
    const reg = snapshot.deviceLink;
    if (!reg) return;
    activity.retireDeviceLink(reg.holder, reg.token);
    if (activeRegistrations.deviceLink?.token === reg.token) {
      activeRegistrations.deviceLink = null;
    }
  }

  const lifecycle = {
    onBoundary,
    setWindowTerminal(holder: TerminalActivityHolder | null): void {
      registeredWindowTerminal = holder;
    },
    registerHostTerminal(holder: TerminalActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): () => void {
      const token = activity.setHostTerminal(holder, ownerStamp);
      const reg = holder && token !== null ? { holder, token } : null;
      activeRegistrations.hostTerminal = reg;
      let released = false;
      return () => {
        if (released || !reg) return;
        released = true;
        retireCaptured('hostTerminal', { ...activeRegistrations, hostTerminal: reg });
      };
    },
    registerPluginRuntime(holder: PluginRuntimeActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): () => void {
      const token = activity.setPluginRuntime(holder, ownerStamp);
      const reg = holder && token !== null ? { holder, token } : null;
      activeRegistrations.pluginRuntime = reg;
      let released = false;
      return () => {
        if (released || !reg) return;
        released = true;
        retireCaptured('pluginRuntime', { ...activeRegistrations, pluginRuntime: reg });
      };
    },
    registerPluginGateway(holder: PluginGatewayActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): () => void {
      const token = activity.setPluginGateway(holder, ownerStamp);
      const reg = holder && token !== null ? { holder, token } : null;
      activeRegistrations.pluginGateway = reg;
      let released = false;
      return () => {
        if (released || !reg) return;
        released = true;
        retireCaptured('pluginGateway', { ...activeRegistrations, pluginGateway: reg });
      };
    },
    registerDeviceLink(holder: DeviceLinkActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): () => void {
      const token = activity.setDeviceLink(holder, ownerStamp);
      const reg = holder && token !== null ? { holder, token } : null;
      activeRegistrations.deviceLink = reg;
      let released = false;
      return () => {
        if (released || !reg) return;
        released = true;
        retireCaptured('deviceLink', { ...activeRegistrations, deviceLink: reg });
      };
    },
    async runDisposal<T>(work: (retire: MaintenanceHolderRetirer) => Promise<T>): Promise<T> {
      const snapshot: ActiveRegistrations = {
        hostTerminal: activeRegistrations.hostTerminal,
        pluginRuntime: activeRegistrations.pluginRuntime,
        pluginGateway: activeRegistrations.pluginGateway,
        deviceLink: activeRegistrations.deviceLink,
      };
      const retired = new Set<MaintenanceHolderKind>();
      const retire: MaintenanceHolderRetirer = (...kinds) => {
        for (const kind of kinds) {
          if (retired.has(kind)) continue;
          retired.add(kind);
          retireCaptured(kind, snapshot);
        }
      };
      try {
        return await work(retire);
      } finally {
        retire('deviceLink', 'hostTerminal', 'pluginRuntime', 'pluginGateway');
      }
    },
    dispose(): void {
      unsubscribeSessionInvalidated?.();
      unsubscribeProfileHold?.();
    },
  };

  return { maintenance, activity, lifecycle };
}
