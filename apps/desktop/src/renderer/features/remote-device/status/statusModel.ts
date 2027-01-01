import type { RemoteDesktopActiveSession } from '@cindy/device-link';
import { compareDevicesByName } from '@cindy/maker-shared/device-list';
import { relativeTime } from '@/components/settings/deviceLabels';
import type { CloudMachineKind, CloudMachineView } from '@/features/cloud-computers/cloudMachineView';
import type { TopologyNode } from '@/features/remote-connection-v2/topologyModel';
import type { UpdatePlan, UpdateRow } from '@/features/remote-connection-v2/updateAll/updatePlan';
import type { DeviceLinkConnectionIssueKind } from '../../../../shared/deviceLinkIpc';

export type Translate = (key: string, values?: Record<string, unknown>) => string;

export type StatusGroup = 'attention' | 'active' | 'online' | 'offline';
export type StatusPip = 'ok' | 'bad' | 'none';
export type StatusHere = 'using' | 'viewing' | 'executing';
export type StatusProblem = 'identity' | 'unresponsive';
export type StatusUpdate = 'downloading' | 'relaunching' | 'updating' | 'returning' | 'reconnecting' | 'failed' | 'lost';

export const STATUS_GROUPS: readonly StatusGroup[] = ['attention', 'active', 'online', 'offline'];
export const HIGH_LATENCY_MS = 300;
export const OFFLINE_FOLD_MIN = 4;
export const SEARCH_MIN_DEVICES = 13;

export interface StatusSession {
  peerId: string;
  name: string;
  controlling: boolean;
  mine: boolean;
  endable: boolean;
}

export interface StatusWake {
  ready: boolean;
  phase: 'waking' | 'waiting' | null;
  failed: boolean;
  blocked: 'outdated-proxy' | 'no-proxy' | null;
}

export interface StatusLegacyCloud {
  label: string;
  live: boolean;
  progress: boolean;
}

export interface StatusDevice {
  id: string;
  title: string;
  suffix?: string;
  development: boolean;
  actionName: string;
  source: DeviceLinkDeviceView | null;
  mobile: boolean;
  controllable: boolean;
  online: boolean;
  lastSeenAt: string | null;
  version: string | null;
  fresh: boolean;
  problem: StatusProblem | null;
  appNotRunning: boolean;
  peerRevoked: boolean;
  peerAllows: boolean;
  iControl: boolean;
  here: StatusHere | null;
  sessions: readonly StatusSession[];
  viewerOpen: boolean;
  tasks: number;
  busy: boolean;
  node: TopologyNode | null;
  wake: StatusWake;
  cloud: CloudMachineView | null;
  legacyCloud: StatusLegacyCloud | null;
  managedCloud: boolean;
  update: StatusUpdate | null;
  sshCommand: string | null;
  desktopReady: boolean;
  actionsReady: boolean;
}

export interface StatusHint {
  text: string;
  bad?: boolean;
  moving?: boolean;
}

export interface DeviceState {
  group: StatusGroup;
  line: string | null;
  hint: StatusHint | null;
  status: string;
  pip: StatusPip;
  moving: boolean;
  action: 'wake' | 'start' | 'disconnect' | null;
}

export interface StatusEntry {
  device: StatusDevice;
  state: DeviceState;
}

export type StatusGroups = Record<StatusGroup, StatusEntry[]>;

type CloudTableKind = Exclude<CloudMachineKind, 'running' | 'offline'>;

const CLOUD_ATTENTION: ReadonlySet<CloudMachineKind> = new Set(['blocked', 'lost', 'failed']);
const CLOUD_STILL: ReadonlySet<CloudMachineKind> = new Set(['stopped', 'unknown']);

export function cloudTableKind(device: Pick<StatusDevice, 'cloud'>): CloudTableKind | null {
  const kind = device.cloud?.kind;
  return kind && kind !== 'running' && kind !== 'offline' ? kind : null;
}

export function isCloudMoving(device: Pick<StatusDevice, 'cloud'>): boolean {
  const kind = cloudTableKind(device);
  return kind !== null && !CLOUD_ATTENTION.has(kind) && !CLOUD_STILL.has(kind);
}

export function mergeSessions(input: {
  sessions: readonly RemoteDesktopActiveSession[];
  sessionsSupported: boolean;
  viewerOpen: boolean;
  selfId: string | null;
  nameOf: (deviceId: string) => string;
}): StatusSession[] {
  const byPeer = new Map<string, StatusSession>();
  for (const session of input.sessions) {
    const known = byPeer.get(session.peerDeviceId);
    byPeer.set(session.peerDeviceId, {
      peerId: session.peerDeviceId,
      name: input.nameOf(session.peerDeviceId),
      controlling: session.controlling || known?.controlling === true,
      mine: session.peerDeviceId === input.selfId,
      endable: input.sessionsSupported,
    });
  }
  const merged = [...byPeer.values()].sort((a, b) => Number(b.mine) - Number(a.mine));
  if (!input.viewerOpen || merged.some((session) => session.mine)) return merged;
  return [
    {
      peerId: input.selfId ?? '',
      name: '',
      controlling: true,
      mine: true,
      endable: input.sessionsSupported && input.selfId !== null,
    },
    ...merged,
  ];
}

const isAway = (device: StatusDevice): boolean => !device.online || cloudTableKind(device) !== null;

export function isRestarting(device: Pick<StatusDevice, 'update' | 'problem'>): boolean {
  if (device.problem === 'identity' || device.update === null) return false;
  return ['relaunching', 'updating', 'returning', 'reconnecting'].includes(device.update);
}

export function isWithinReach(device: StatusDevice): boolean {
  return !isAway(device) && device.problem === null;
}

export interface DeviceAbilities {
  ready: boolean;
  desktop: boolean;
  terminal: boolean;
}

export function deviceAbilities(device: StatusDevice): DeviceAbilities {
  const settled = isWithinReach(device) && !isRestarting(device);
  const allowed = settled && device.controllable && !device.peerRevoked && device.peerAllows && device.iControl;
  return {
    ready: allowed && device.actionsReady,
    desktop: allowed && device.desktopReady,
    terminal: settled && device.sshCommand !== null,
  };
}

function offlineStatus(device: StatusDevice, t: Translate): string {
  return device.lastSeenAt
    ? t('statusDevices.device.status.offlineSince', { time: relativeTime(device.lastSeenAt, t) })
    : t('statusDevices.device.status.offline');
}

export function sessionText(session: StatusSession, t: Translate): string {
  if (session.mine) return t(`statusDevices.device.session.${session.controlling ? 'youControl' : 'youView'}`);
  return t(`statusDevices.device.session.${session.controlling ? 'peerControls' : 'peerViews'}`, { name: session.name });
}

export function activityFacts(device: StatusDevice, t: Translate): string[] {
  const facts: string[] = [];
  if (device.here) facts.push(t(`statusDevices.device.here.${device.here}`));
  if (device.sessions.length === 1) {
    facts.push(sessionText(device.sessions[0]!, t));
  } else if (device.sessions.length > 1) {
    const mine = device.sessions.some((session) => session.mine);
    facts.push(
      mine
        ? t('statusDevices.device.session.youAndOthers', { count: device.sessions.length - 1 })
        : t('statusDevices.device.session.several', { count: device.sessions.length }),
    );
  }
  if (device.appNotRunning) return facts;
  if (device.tasks > 0) {
    facts.push(t(`statusDevices.device.${facts.length > 0 ? 'tasks' : 'tasksRunning'}`, { count: device.tasks }));
  } else if (device.busy && !device.here) {
    facts.push(t('settings.devices.status.busy'));
  }
  return facts;
}

function quietHint(device: StatusDevice, t: Translate): StatusHint | null {
  const say = (key: string) => t(`statusDevices.device.hint.${key}`);
  if (device.update && device.update !== 'failed' && device.update !== 'lost') return { text: say('updating'), moving: true };
  if (device.update) return { text: say('updateFailed'), bad: true };
  if (device.appNotRunning) return { text: t('settings.devices.status.appNotRunning') };
  if (device.fresh) return { text: t('remoteDevice.statusModal.card.newBadge') };
  if (device.legacyCloud?.progress) return { text: device.legacyCloud.label, moving: true };
  if (device.controllable) {
    if (device.peerRevoked) return { text: say('peerRevoked') };
    if (!device.peerAllows) return { text: say('peerOff') };
    if (!device.iControl) return { text: say('controlOff') };
  }
  if (device.node?.status === 'connecting') return { text: say('connecting'), moving: true };
  if ((device.node?.rttMs ?? 0) >= HIGH_LATENCY_MS) return { text: say('slow') };
  return null;
}

export function describeDevice(device: StatusDevice, t: Translate): DeviceState {
  const base = { line: null, hint: null, pip: 'none', moving: false, action: null } as const;
  const say = (key: string) => t(`statusDevices.device.${key}`);
  if (device.update === 'reconnecting') {
    return {
      ...base,
      group: 'attention',
      line: say('line.reconnecting'),
      status: say('status.reconnecting'),
      pip: 'bad',
      moving: true,
    };
  }
  if (device.update === 'lost' && !device.online) {
    return {
      ...base,
      group: 'attention',
      line: t('statusDevices.update.failed.lost'),
      status: offlineStatus(device, t),
      pip: 'bad',
    };
  }
  const table = cloudTableKind(device);
  if (table) {
    const status = t(`statusDevices.cloud.status.${table}`);
    if (CLOUD_ATTENTION.has(table)) {
      return { ...base, group: 'attention', line: t(`statusDevices.cloud.line.${table}`), status, pip: 'bad' };
    }
    const moving = isCloudMoving(device);
    return {
      ...base,
      group: 'offline',
      hint: { text: t(`statusDevices.cloud.hint.${table}`), moving },
      status,
      moving,
      action: table === 'stopped' && device.cloud?.start ? 'start' : null,
    };
  }
  if (isRestarting(device)) {
    const step = device.update === 'returning' ? 'reconnecting' : 'relaunching';
    return {
      ...base,
      group: 'online',
      hint: quietHint(device, t),
      status: say(`status.${device.cloud ? 'updating' : step}`),
      moving: true,
    };
  }
  if (!device.online && device.legacyCloud) {
    const { label, live, progress } = device.legacyCloud;
    if (live && !progress) {
      return {
        ...base,
        group: 'offline',
        hint: { text: t('statusDevices.cloud.line.lost') },
        status: t('statusDevices.cloud.status.lost'),
      };
    }
    return { ...base, group: 'offline', hint: { text: label, moving: progress }, status: label, moving: progress };
  }
  if (!device.online) {
    if (device.wake.phase) {
      return {
        ...base,
        group: 'offline',
        hint: {
          text: t(device.wake.phase === 'waking' ? 'settings.devices.wol.waking' : 'settings.devices.wol.waitingOnline'),
          moving: true,
        },
        status: say(`status.${device.wake.phase}`),
        moving: true,
      };
    }
    const seen = device.lastSeenAt ? { text: relativeTime(device.lastSeenAt, t) } : null;
    return {
      ...base,
      group: 'offline',
      hint: device.wake.failed ? { text: say('hint.wakeFailed'), bad: true } : seen,
      status: offlineStatus(device, t),
      action: device.wake.ready ? 'wake' : null,
    };
  }
  if (device.problem) {
    return {
      ...base,
      group: 'attention',
      line: say(`line.${device.problem}`),
      status: say(`status.${device.problem}`),
      pip: 'bad',
    };
  }
  const online = [
    t('settings.devices.status.online'),
    device.appNotRunning ? t('settings.devices.status.appNotRunning') : null,
  ].filter(Boolean).join(t('statusDevices.factSeparator'));
  const facts = activityFacts(device, t);
  if (facts.length > 0) {
    return {
      ...base,
      group: 'active',
      line: facts.join(t('statusDevices.factSeparator')),
      hint: device.update || device.appNotRunning ? quietHint(device, t) : null,
      status: online,
      pip: 'ok',
      action: device.here ? 'disconnect' : null,
    };
  }
  return { ...base, group: 'online', hint: quietHint(device, t), status: online, pip: 'ok' };
}

export function toEntry(device: StatusDevice, t: Translate): StatusEntry {
  return { device, state: describeDevice(device, t) };
}

const seenAt = (device: StatusDevice): number => {
  const at = device.lastSeenAt ? Date.parse(device.lastSeenAt) : Number.NaN;
  return Number.isNaN(at) ? 0 : at;
};

const byName = (a: StatusEntry, b: StatusEntry): number =>
  Number(b.device.fresh) - Number(a.device.fresh)
  || compareDevicesByName(
    { deviceId: a.device.id, name: a.device.title },
    { deviceId: b.device.id, name: b.device.title },
  );

const lostUpdate = ({ device }: StatusEntry): boolean =>
  device.update === 'reconnecting' || (device.update === 'lost' && !device.online);

export function groupEntries(entries: readonly StatusEntry[], query = ''): StatusGroups {
  const wanted = query.trim().toLowerCase();
  const groups: StatusGroups = { attention: [], active: [], online: [], offline: [] };
  for (const entry of entries) {
    if (!wanted || entry.device.actionName.toLowerCase().includes(wanted)) groups[entry.state.group].push(entry);
  }
  groups.attention.sort(
    (a, b) =>
      Number(lostUpdate(b)) - Number(lostUpdate(a))
      || Number(a.device.problem === 'unresponsive') - Number(b.device.problem === 'unresponsive')
      || byName(a, b),
  );
  groups.active.sort((a, b) => Number(b.device.here !== null) - Number(a.device.here !== null) || byName(a, b));
  groups.online.sort(byName);
  groups.offline.sort((a, b) => seenAt(b.device) - seenAt(a.device) || byName(a, b));
  return groups;
}

export function rowText({ device, state: { line, hint } }: StatusEntry): {
  line: string | null;
  lineBad: boolean;
  hint: StatusHint | null;
} {
  const tagged = Boolean(device.suffix) || device.development;
  if (!tagged || line || !hint || hint.moving) return { line, lineBad: false, hint };
  return { line: hint.text, lineBad: hint.bad === true, hint: null };
}

export function staysVisibleWhenFolded({ device, state }: StatusEntry): boolean {
  return Boolean(state.hint?.moving) || device.wake.failed;
}

export type DeviceCallout =
  | 'cloud-blocked'
  | 'cloud-lost'
  | 'cloud-failed'
  | 'identity'
  | 'unresponsive'
  | 'update-lost'
  | 'wake-failed'
  | 'wake-outdated'
  | 'wake-none'
  | 'peer-revoked'
  | 'peer-off'
  | 'control-off';

export function deviceCallout(device: StatusDevice): DeviceCallout | null {
  const table = cloudTableKind(device);
  if (table === 'blocked' || table === 'lost' || table === 'failed') return `cloud-${table}`;
  if (device.cloud?.powerFailed) return 'cloud-failed';
  if (isRestarting(device)) return null;
  if (device.update === 'lost' && !device.online) return 'update-lost';
  if (table) return null;
  if (!device.online) {
    if (device.wake.phase) return null;
    if (device.wake.failed) return 'wake-failed';
    if (device.wake.blocked === 'outdated-proxy') return 'wake-outdated';
    return device.wake.blocked === 'no-proxy' ? 'wake-none' : null;
  }
  if (device.problem) return device.problem;
  if (!device.controllable) return null;
  if (device.peerRevoked) return 'peer-revoked';
  if (!device.peerAllows) return 'peer-off';
  return device.iControl ? null : 'control-off';
}

export type SelfIssue =
  | 'removed'
  | 'auth'
  | 'limit'
  | 'version'
  | 'twin'
  | 'replaced'
  | 'unstable'
  | 'relay-down'
  | 'enrollment-untrusted'
  | 'standby'
  | 'connecting'
  | 'stopped';

const ACCOUNT_ISSUES: Partial<Record<DeviceLinkConnectionIssueKind, SelfIssue>> = {
  'device-removed': 'removed',
  'auth-failed': 'auth',
  'too-many-connections': 'limit',
  'version-mismatch': 'version',
};
const LINK_ISSUES: Partial<Record<DeviceLinkConnectionIssueKind, SelfIssue>> = {
  replaced: 'replaced',
  unstable: 'unstable',
  'agent-net-relay-down': 'relay-down',
};

export function resolveSelfIssue(input: {
  linkStatus: 'stopped' | 'connecting' | 'online';
  issue: { kind: string } | null;
  twin: boolean;
  standby: boolean;
  untrustedEnrollment?: boolean;
}): SelfIssue | null {
  const kind = input.issue?.kind as DeviceLinkConnectionIssueKind | undefined;
  const account = kind && ACCOUNT_ISSUES[kind];
  if (account) return account;
  if (input.twin) return 'twin';
  if (input.untrustedEnrollment && !input.standby) return 'enrollment-untrusted';
  const link = kind && LINK_ISSUES[kind];
  if (link) return link;
  if (input.standby) return 'standby';
  return input.linkStatus === 'online' ? null : input.linkStatus;
}

export type StatusListState = 'signed-out' | 'loading' | 'error' | 'blocked' | 'ready';

export function resolveListState(input: {
  signedIn: boolean;
  stateKnown: boolean;
  hasDevices: boolean;
  failed: boolean;
  linkStatus: 'stopped' | 'connecting' | 'online';
  issue: SelfIssue | null;
}): StatusListState {
  if (!input.signedIn) return 'signed-out';
  if (input.hasDevices) return 'ready';
  const blockedByIssue = input.issue !== null && input.issue !== 'connecting' && input.issue !== 'relay-down';
  if (input.stateKnown && (blockedByIssue || input.linkStatus === 'stopped')) return 'blocked';
  return input.failed ? 'error' : 'loading';
}

export interface StatusVisitor {
  id: string;
  name: string;
  here: StatusHere;
}

export interface SelfSummary {
  line: string;
  dot: 'bad' | 'active' | null;
  moving: boolean;
}

export function summarizeSelf(
  input: {
    issue: SelfIssue | null;
    twinName: string;
    visitors: readonly StatusVisitor[];
    allowed: boolean;
    permissionGap: boolean;
  },
  t: Translate,
): SelfSummary {
  if (input.issue) {
    return {
      line: t(`statusDevices.self.issue.${input.issue}.line`, { name: input.twinName }),
      dot: input.issue === 'connecting' ? null : 'bad',
      moving: input.issue === 'connecting',
    };
  }
  const [visitor] = input.visitors;
  if (visitor) {
    return {
      line: input.visitors.length === 1
        ? t(`statusDevices.self.visitor.${visitor.here}`, { name: visitor.name })
        : t('statusDevices.self.visitors', { count: input.visitors.length }),
      dot: 'active',
      moving: false,
    };
  }
  if (!input.allowed) return { line: t('statusDevices.self.notAllowed'), dot: null, moving: false };
  return {
    line: t(`statusDevices.self.${input.permissionGap ? 'permissionGap' : 'allowed'}`),
    dot: input.permissionGap ? 'active' : null,
    moving: false,
  };
}

export function updateMark(plan: UpdatePlan, id: string): StatusUpdate | null {
  const row = plan.rows.find((candidate) => candidate.id === id);
  if (!row) return null;
  if (row.state.kind === 'moving') return row.state.expected ? 'returning' : row.state.step;
  if (row.state.kind !== 'failed') return null;
  return row.state.reason === 'lost' ? 'lost' : 'failed';
}

export type UpdateRowText = { key: string; values?: Record<string, unknown> };

export function waitText(row: UpdateRow, device: StatusDevice | undefined): UpdateRowText {
  const key = (name: string, values?: Record<string, unknown>): UpdateRowText => ({
    key: `statusDevices.update.wait.${name}`,
    ...(values ? { values } : {}),
  });
  if (row.state.kind !== 'waiting') return key('busy');
  switch (row.state.waitingFor) {
    case 'tasks': {
      const count = row.state.tasks || device?.tasks || 0;
      return count > 0 ? key('tasks', { count }) : key('busy');
    }
    case 'remote': {
      const sessions = device?.sessions ?? [];
      if (sessions.some((session) => session.mine)) return key('you');
      if (sessions.length === 1) return key('peer', { name: sessions[0]!.name });
      if (sessions.length > 1) return key('peers', { count: sessions.length });
      return device?.here ? key('here') : key('remote');
    }
    case 'person':
      return key('person');
    default:
      return key('unknown');
  }
}
