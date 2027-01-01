import type { CloudMachineView } from '@/features/cloud-computers/cloudMachineView';
import type { TopologyNode } from '@/features/remote-connection-v2/topologyModel';
import type { StatusDevice, StatusWake, Translate } from '../statusModel';

export const NOW = Date.parse('2026-12-25T08:00:00Z');
export const LATEST = '0.1.193';

export const t: Translate = (key, values) =>
  values && Object.keys(values).length > 0 ? `${key}(${Object.values(values).join(',')})` : key;

export const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

export const NO_WAKE: StatusWake = { ready: false, phase: null, failed: false, blocked: null };

export function node(overrides: Partial<TopologyNode> = {}): TopologyNode {
  return {
    id: 'mini',
    name: 'Mac mini',
    platform: 'darwin',
    modelLabel: null,
    isMobile: false,
    status: 'direct',
    path: 'direct',
    controlLinkOpen: true,
    rttMs: 12,
    flow: null,
    flowText: null,
    busy: false,
    lastSeenAt: null,
    controlling: false,
    attention: null,
    remoteControlEnabled: true,
    controlEnabled: true,
    appVersion: LATEST,
    ...overrides,
  };
}

export function statusDevice(overrides: Partial<StatusDevice> = {}): StatusDevice {
  const title = overrides.title ?? 'Mac mini';
  return {
    id: 'mini',
    title,
    development: false,
    actionName: title,
    source: null,
    mobile: false,
    controllable: true,
    online: true,
    lastSeenAt: null,
    version: LATEST,
    fresh: false,
    problem: null,
    appNotRunning: false,
    peerRevoked: false,
    peerAllows: true,
    iControl: true,
    here: null,
    sessions: [],
    viewerOpen: false,
    tasks: 0,
    busy: false,
    node: node(),
    wake: NO_WAKE,
    cloud: null,
    legacyCloud: null,
    managedCloud: false,
    update: null,
    sshCommand: null,
    desktopReady: true,
    actionsReady: true,
    ...overrides,
  };
}

export function cloudMachine(kind: CloudMachineView['kind'], overrides: Partial<CloudMachineView> = {}): CloudMachineView {
  return {
    kind,
    powerFailed: false,
    submitting: false,
    price: '',
    renewal: '',
    specs: [],
    system: [],
    refresh: () => undefined,
    ...overrides,
  };
}
