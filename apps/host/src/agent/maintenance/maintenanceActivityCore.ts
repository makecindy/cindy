import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { MaintenanceCount, MaintenanceDrain } from '../../maintenance-drain.js';

export type HostSessionMode = 'signed-out' | 'local' | 'cloud';

export interface MaintenanceScopeState {
  readonly ownerStamp: HostIpcOwnerStamp | null;
  readonly sessionMode: HostSessionMode;
  readonly boundaryPending: boolean;
  readonly profileHeld: boolean;
  readonly runtimeReady: boolean;
  readonly startupSettled: boolean;
  readonly shuttingDown: boolean;
}

export interface TerminalActivityHolder {
  maintenanceActiveCount(): MaintenanceCount;
}

export interface PluginRuntimeActivitySnapshot {
  readonly ownerStamp: HostIpcOwnerStamp;
  readonly ghost: MaintenanceCount;
  readonly slot: MaintenanceCount;
  readonly settled: boolean;
}

export interface PluginRuntimeActivityHolder {
  maintenanceActivity(): PluginRuntimeActivitySnapshot;
}

export interface PluginGatewayActivityHolder {
  maintenanceActiveCount(): MaintenanceCount;
}

export interface CindySlotActivityHolder {
  hasModelRequestHandler(): boolean;
  activeCount?(): MaintenanceCount;
}

export interface DeviceLinkActivitySnapshot {
  readonly ownerStamp: HostIpcOwnerStamp;
  readonly count: MaintenanceCount;
  readonly settled: boolean;
}

export interface DeviceLinkActivityHolder {
  maintenanceActivity(): DeviceLinkActivitySnapshot;
}

export interface HostMaintenanceActivityPorts {
  readonly readScope: () => MaintenanceScopeState;
  readonly windowTerminal: () => TerminalActivityHolder | null;
  readonly isRemoteDaemonTransitioning?: () => boolean;
  readonly cindySlot?: () => CindySlotActivityHolder | null;
}

interface ScopedHolder<T> {
  readonly token: number;
  readonly holder: T;
  readonly ownerStamp: HostIpcOwnerStamp;
}

function isValidCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidStamp(stamp: HostIpcOwnerStamp | null): stamp is HostIpcOwnerStamp {
  return stamp !== null
    && typeof stamp.dataOwnerId === 'string'
    && stamp.dataOwnerId.length > 0
    && Number.isSafeInteger(stamp.ownerGeneration)
    && stamp.ownerGeneration >= 0;
}

function addCount(total: number | null, value: unknown): number | null {
  if (total === null || !isValidCount(value)) return null;
  return total + value;
}

function readSafe<T>(read: () => T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: read() };
  } catch {
    return { ok: false };
  }
}

export function createHostMaintenanceActivityController(ports: HostMaintenanceActivityPorts) {
  let drain: Pick<MaintenanceDrain, 'closed' | 'invalidate'> | null = null;
  let nextToken = 0;
  let activeHostTerminal: ScopedHolder<TerminalActivityHolder> | null = null;
  let activePlugins: ScopedHolder<PluginRuntimeActivityHolder> | null = null;
  let activePluginGateway: ScopedHolder<PluginGatewayActivityHolder> | null = null;
  let activeDeviceLink: ScopedHolder<DeviceLinkActivityHolder> | null = null;

  const retiringTerminals = new Set<TerminalActivityHolder>();
  const retiringPlugins = new Set<PluginRuntimeActivityHolder>();
  const retiringGateways = new Set<PluginGatewayActivityHolder>();
  const retiringDeviceLinks = new Set<DeviceLinkActivityHolder>();

  function invalidateIfClosed(): void {
    if (drain?.closed) drain.invalidate();
  }

  function readAdmissibleScope(): { scope: MaintenanceScopeState; ownerStamp: HostIpcOwnerStamp } | null {
    const read = readSafe(ports.readScope);
    if (!read.ok) return null;
    const scope = read.value;
    if (
      scope.shuttingDown
      || scope.boundaryPending
      || scope.profileHeld
      || !scope.runtimeReady
      || !scope.startupSettled
      || scope.sessionMode === 'signed-out'
      || !isValidStamp(scope.ownerStamp)
    ) {
      return null;
    }
    return { scope, ownerStamp: scope.ownerStamp };
  }

  function readRetiringTerminals(): MaintenanceCount {
    let total: number | null = 0;
    for (const holder of [...retiringTerminals]) {
      const reading = readSafe(() => holder.maintenanceActiveCount());
      if (!reading.ok) return null;
      total = addCount(total, reading.value);
      if (reading.value === 0) retiringTerminals.delete(holder);
    }
    return total;
  }

  function readRetiringPlugins(kind: 'ghost' | 'slot'): MaintenanceCount {
    let total: number | null = 0;
    for (const holder of [...retiringPlugins]) {
      const reading = readSafe(() => holder.maintenanceActivity());
      if (!reading.ok) return null;
      const snap = reading.value;
      const count = kind === 'ghost' ? snap.ghost : snap.slot;
      if (snap.settled && snap.ghost === 0 && snap.slot === 0) {
        retiringPlugins.delete(holder);
        continue;
      }
      total = addCount(total, count);
    }
    return total;
  }

  function readRetiringGateways(): MaintenanceCount {
    let total: number | null = 0;
    for (const holder of [...retiringGateways]) {
      const reading = readSafe(() => holder.maintenanceActiveCount());
      if (!reading.ok) return null;
      total = addCount(total, reading.value);
      if (reading.value === 0) retiringGateways.delete(holder);
    }
    return total;
  }

  function readRetiringDeviceLinks(): MaintenanceCount {
    let total: number | null = 0;
    for (const holder of [...retiringDeviceLinks]) {
      const reading = readSafe(() => holder.maintenanceActivity());
      if (!reading.ok) return null;
      const snap = reading.value;
      if (snap.settled && snap.count === 0) {
        retiringDeviceLinks.delete(holder);
        continue;
      }
      total = addCount(total, snap.count);
    }
    return total;
  }

  function terminal(): MaintenanceCount {
    const admitted = readAdmissibleScope();
    if (!admitted) return null;
    const windowTerm = readSafe(ports.windowTerminal);
    if (!windowTerm.ok || !windowTerm.value) return null;
    if (!activeHostTerminal || !matchesHostIpcOwnerStamp(activeHostTerminal.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    const windowCount = readSafe(() => windowTerm.value!.maintenanceActiveCount());
    const hostCount = readSafe(() => activeHostTerminal!.holder.maintenanceActiveCount());
    if (!windowCount.ok || !hostCount.ok) return null;
    let total = addCount(0, windowCount.value);
    total = addCount(total, hostCount.value);
    return addCount(total, readRetiringTerminals());
  }

  function ghost(): MaintenanceCount {
    const admitted = readAdmissibleScope();
    if (!admitted) return null;
    if (!activePlugins || !matchesHostIpcOwnerStamp(activePlugins.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    if (!activePluginGateway || !matchesHostIpcOwnerStamp(activePluginGateway.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    const pluginSnap = readSafe(() => activePlugins!.holder.maintenanceActivity());
    if (!pluginSnap.ok || !matchesHostIpcOwnerStamp(pluginSnap.value.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    const gatewayCount = readSafe(() => activePluginGateway!.holder.maintenanceActiveCount());
    if (!gatewayCount.ok) return null;
    let total = addCount(0, pluginSnap.value.ghost);
    total = addCount(total, gatewayCount.value);
    total = addCount(total, readRetiringPlugins('ghost'));
    return addCount(total, readRetiringGateways());
  }

  function slot(): MaintenanceCount {
    const admitted = readAdmissibleScope();
    if (!admitted) return null;
    if (!activePlugins || !matchesHostIpcOwnerStamp(activePlugins.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    const pluginSnap = readSafe(() => activePlugins!.holder.maintenanceActivity());
    if (!pluginSnap.ok || !matchesHostIpcOwnerStamp(pluginSnap.value.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    let total = addCount(0, pluginSnap.value.slot);
    if (ports.cindySlot) {
      const cindy = readSafe(ports.cindySlot);
      if (!cindy.ok) return null;
      if (cindy.value) {
        const hasHandler = readSafe(() => cindy.value!.hasModelRequestHandler());
        if (!hasHandler.ok) return null;
        if (hasHandler.value) {
          if (typeof cindy.value.activeCount !== 'function') return null;
          const count = readSafe(() => cindy.value!.activeCount!());
          if (!count.ok) return null;
          total = addCount(total, count.value);
        }
      }
    }
    return addCount(total, readRetiringPlugins('slot'));
  }

  function remote(): MaintenanceCount {
    const admitted = readAdmissibleScope();
    if (!admitted) return null;
    const daemonTransitioning = ports.isRemoteDaemonTransitioning ? readSafe(ports.isRemoteDaemonTransitioning) : { ok: true as const, value: false };
    if (!daemonTransitioning.ok || daemonTransitioning.value) return null;
    const retiringCount = readRetiringDeviceLinks();
    if (retiringCount === null) return null;
    if (!activeDeviceLink) {
      if (admitted.scope.sessionMode === 'local') return retiringCount;
      return null;
    }
    if (!matchesHostIpcOwnerStamp(activeDeviceLink.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    const snap = readSafe(() => activeDeviceLink!.holder.maintenanceActivity());
    if (!snap.ok || !matchesHostIpcOwnerStamp(snap.value.ownerStamp, admitted.ownerStamp)) {
      return null;
    }
    return addCount(retiringCount, snap.value.count);
  }

  return {
    bindDrain(next: Pick<MaintenanceDrain, 'closed' | 'invalidate'>): void {
      drain = next;
    },
    noteBoundaryOrHold(): void {
      invalidateIfClosed();
    },
    setHostTerminal(holder: TerminalActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): number | null {
      if (activeHostTerminal && activeHostTerminal.holder !== holder) {
        retiringTerminals.add(activeHostTerminal.holder);
        invalidateIfClosed();
      }
      if (holder && isValidStamp(ownerStamp)) {
        retiringTerminals.delete(holder);
        const token = ++nextToken;
        activeHostTerminal = { token, holder, ownerStamp: { ...ownerStamp } };
        return token;
      }
      activeHostTerminal = null;
      return null;
    },
    retireHostTerminal(expected: TerminalActivityHolder, token?: number): boolean {
      if (
        activeHostTerminal
        && activeHostTerminal.holder === expected
        && (token === undefined || activeHostTerminal.token === token)
      ) {
        retiringTerminals.add(activeHostTerminal.holder);
        activeHostTerminal = null;
        invalidateIfClosed();
        return true;
      }
      return false;
    },
    setPluginRuntime(holder: PluginRuntimeActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): number | null {
      if (activePlugins && activePlugins.holder !== holder) {
        retiringPlugins.add(activePlugins.holder);
        invalidateIfClosed();
      }
      if (holder && isValidStamp(ownerStamp)) {
        retiringPlugins.delete(holder);
        const token = ++nextToken;
        activePlugins = { token, holder, ownerStamp: { ...ownerStamp } };
        return token;
      }
      activePlugins = null;
      return null;
    },
    retirePluginRuntime(expected: PluginRuntimeActivityHolder, token?: number): boolean {
      if (
        activePlugins
        && activePlugins.holder === expected
        && (token === undefined || activePlugins.token === token)
      ) {
        retiringPlugins.add(activePlugins.holder);
        activePlugins = null;
        invalidateIfClosed();
        return true;
      }
      return false;
    },
    setPluginGateway(holder: PluginGatewayActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): number | null {
      if (activePluginGateway && activePluginGateway.holder !== holder) {
        retiringGateways.add(activePluginGateway.holder);
        invalidateIfClosed();
      }
      if (holder && isValidStamp(ownerStamp)) {
        retiringGateways.delete(holder);
        const token = ++nextToken;
        activePluginGateway = { token, holder, ownerStamp: { ...ownerStamp } };
        return token;
      }
      activePluginGateway = null;
      return null;
    },
    retirePluginGateway(expected: PluginGatewayActivityHolder, token?: number): boolean {
      if (
        activePluginGateway
        && activePluginGateway.holder === expected
        && (token === undefined || activePluginGateway.token === token)
      ) {
        retiringGateways.add(activePluginGateway.holder);
        activePluginGateway = null;
        invalidateIfClosed();
        return true;
      }
      return false;
    },
    setDeviceLink(holder: DeviceLinkActivityHolder | null, ownerStamp: HostIpcOwnerStamp | null): number | null {
      if (activeDeviceLink && activeDeviceLink.holder !== holder) {
        retiringDeviceLinks.add(activeDeviceLink.holder);
        invalidateIfClosed();
      }
      if (holder && isValidStamp(ownerStamp)) {
        retiringDeviceLinks.delete(holder);
        const token = ++nextToken;
        activeDeviceLink = { token, holder, ownerStamp: { ...ownerStamp } };
        return token;
      }
      activeDeviceLink = null;
      return null;
    },
    retireDeviceLink(expected: DeviceLinkActivityHolder, token?: number): boolean {
      if (
        activeDeviceLink
        && activeDeviceLink.holder === expected
        && (token === undefined || activeDeviceLink.token === token)
      ) {
        retiringDeviceLinks.add(activeDeviceLink.holder);
        activeDeviceLink = null;
        invalidateIfClosed();
        return true;
      }
      return false;
    },
    retiringCounts(): { terminal: number; plugins: number; gateways: number; deviceLinks: number } {
      return {
        terminal: retiringTerminals.size,
        plugins: retiringPlugins.size,
        gateways: retiringGateways.size,
        deviceLinks: retiringDeviceLinks.size,
      };
    },
    probes: {
      terminal,
      ghost,
      slot,
      remote,
    },
  };
}

export type HostMaintenanceActivityController = ReturnType<typeof createHostMaintenanceActivityController>;
