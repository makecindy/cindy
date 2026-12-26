import type { AutoUpdateWindow, PeerAppUpdateIdleInstall, PeerAppUpdateIdleWait } from '@cindy/device-link';
import { isCloudHostUpdateInProgress, type CloudHostUpdateStatusResult } from '../../../../shared/cloudComputer';
import { isAtLeastVersion } from '../../device-link/cloudHostUpdate';
import { mayBeOwnDownload, type PeerUpdateEntry } from '../peerAppUpdate';
import { hasReachedVersion } from './updateQueueRunner';
import {
  isAwayWithRequest,
  isMovingItem,
  isOpenItem,
  isQueueHalted,
  type UpdateQueueFailure,
  type UpdateQueueItem,
  type UpdateQueueState,
  type UpdateQueueTarget,
} from './updateQueueState';

export type UpdateAccessBlock = 'peer-off' | 'peer-revoked' | 'control-off' | 'identity';
export type UpdateBlock = UpdateAccessBlock | 'service' | 'cloud-outdated' | 'unsupported' | 'password';
export type UpdateMovingStep = 'downloading' | 'relaunching' | 'updating' | 'reconnecting';

export interface UpdatePlanDevice {
  id: string;
  online: boolean;
  version: string | null;
  block: UpdateAccessBlock | null;
  silent: boolean;
  direct: boolean;
  busy: boolean;
  cloudId?: string;
}

export type UpdateRowState =
  | { kind: 'idle' }
  | { kind: 'queued' }
  | { kind: 'waiting'; waitingFor: PeerAppUpdateIdleWait; tasks: number }
  | { kind: 'moving'; step: UpdateMovingStep; expected?: true }
  | { kind: 'done' }
  | { kind: 'failed'; reason: Exclude<UpdateQueueFailure, 'manual'> }
  | { kind: 'skipped' };

export interface UpdateRow {
  id: string;
  cloudId?: string;
  from: string | null;
  to: string | null;
  state: UpdateRowState;
  hasBackgroundWork: boolean;
}

export interface UpdateBlockedRow {
  id: string;
  from: string | null;
  block: UpdateBlock;
}

export type UpdateSelfState = 'current' | 'pending' | 'downloading' | 'relaunching' | 'waiting' | 'done' | 'unknown';

export interface UpdateSelfPlan {
  from: string | null;
  to: string | null;
  state: UpdateSelfState;
  downloaded: boolean;
  tasks: number;
  hasBackgroundWork: boolean;
  idleInstall: PeerAppUpdateIdleInstall | null;
}

export type UpdatePhase = 'none' | 'ready' | 'running' | 'waiting' | 'halted' | 'failed' | 'last' | 'done';

export interface UpdatePlan {
  phase: UpdatePhase;
  on: boolean;
  checking: boolean;
  rows: UpdateRow[];
  away: UpdateRow[];
  blocked: UpdateBlockedRow[];
  skipped: UpdateRow[];
  self: UpdateSelfPlan;
  done: number;
  total: number;
  target: string | null;
  latest: string | null;
}

export interface UpdatePlanInput {
  devices: readonly UpdatePlanDevice[];
  selfVersion: string | null;
  selfEntry: PeerUpdateEntry | undefined;
  entries: ReadonlyMap<string, PeerUpdateEntry>;
  cloud: ReadonlyMap<string, CloudHostUpdateStatusResult | null>;
  queue: UpdateQueueState | null;
}

const isPrerelease = (version: string): boolean => version.includes('-');

function knownVersion(entry: PeerUpdateEntry | undefined): string | null {
  if (entry?.kind === 'available' || entry?.kind === 'updating') return entry.targetVersion;
  return entry?.kind === 'up-to-date' ? entry.currentVersion : null;
}

function newest(versions: readonly (string | null)[]): string | null {
  return versions.reduce<string | null>(
    (best, version) => (version && (!best || hasReachedVersion(version, best)) ? version : best),
    null,
  );
}

type Offer =
  | { kind: 'none' }
  | { kind: 'unknown' }
  | { kind: 'blocked'; block: UpdateBlock }
  | { kind: 'away'; to: string | null }
  | { kind: 'moving'; step: UpdateMovingStep; to: string | null }
  | {
      kind: 'available';
      from: string | null;
      to: string;
      waitingFor: PeerAppUpdateIdleWait | null;
      tasks: number;
      hasBackgroundWork: boolean;
    };

function createVersionGuide(input: UpdatePlanInput) {
  const versions = [
    knownVersion(input.selfEntry),
    ...[...input.entries.values()].map(knownVersion),
    ...(input.queue?.items.map((item) => (item.cloudId ? null : item.to)) ?? []),
  ].filter((version): version is string => version !== null);
  const stable = newest(versions.filter((version) => !isPrerelease(version)));
  const preview = newest(versions);
  return {
    latest: stable ?? preview,
    behind(version: string | null): string | null {
      if (!version) return null;
      const to = isPrerelease(version) ? preview : stable;
      return to && !hasReachedVersion(version, to) ? to : null;
    },
  };
}

type VersionGuide = ReturnType<typeof createVersionGuide>;

function peerOffer(device: UpdatePlanDevice, entry: PeerUpdateEntry | undefined, guide: VersionGuide): Offer {
  const behind = guide.behind(device.version);
  if (!device.online) return behind ? { kind: 'away', to: behind } : { kind: 'none' };
  if (device.block) return behind ? { kind: 'blocked', block: device.block } : { kind: 'none' };
  if (device.silent) return behind ? { kind: 'away', to: behind } : { kind: 'none' };
  switch (entry?.kind) {
    case 'available': {
      if (entry.policy?.unattendedInstallSupported === false) return { kind: 'blocked', block: 'password' };
      const waitingFor = entry.idleInstall?.waitingFor ?? entry.idleBlockedBy ?? (entry.busy ? 'tasks' : null);
      return {
        kind: 'available',
        from: entry.currentVersion,
        to: entry.targetVersion,
        waitingFor,
        tasks: entry.activeTaskCount ?? 0,
        hasBackgroundWork: entry.hasNonResumableBackgroundWork === true,
      };
    }
    case 'updating':
      if (!mayBeOwnDownload(entry)) return { kind: 'moving', step: entry.phase, to: entry.targetVersion };
      return {
        kind: 'available',
        from: entry.currentVersion,
        to: entry.targetVersion,
        waitingFor: device.busy ? 'tasks' : null,
        tasks: 0,
        hasBackgroundWork: false,
      };
    case 'up-to-date':
      return { kind: 'none' };
    case 'unsupported':
      if (!behind) return { kind: 'none' };
      return { kind: 'blocked', block: entry.policy?.runtimeKind === 'host' ? 'service' : 'unsupported' };
    case 'unavailable':
      return behind ? { kind: 'away', to: behind } : { kind: 'none' };
    default:
      return { kind: 'unknown' };
  }
}

function cloudOffer(
  device: UpdatePlanDevice,
  status: CloudHostUpdateStatusResult | null | undefined,
  guide: VersionGuide,
): Offer {
  if (status === undefined) return { kind: 'unknown' };
  if (status === null) {
    const newer = guide.behind(device.version);
    return newer ? { kind: 'away', to: newer } : { kind: 'none' };
  }
  if (isCloudHostUpdateInProgress(status.operation?.status)) {
    return { kind: 'moving', step: 'updating', to: status.operation?.toVersion ?? status.latest?.version ?? null };
  }
  const to = status.latest?.version ?? null;
  const behind = to ? !isAtLeastVersion(device.version, to) : guide.behind(device.version) !== null;
  if (!behind) return { kind: 'none' };
  if (status.reason === 'host_outdated') return { kind: 'blocked', block: 'cloud-outdated' };
  if (!device.online || status.reason === 'not_running' || status.reason === 'expired') return { kind: 'away', to };
  if (!status.supported || !status.available || !to) return { kind: 'none' };
  return {
    kind: 'available',
    from: device.version,
    to,
    waitingFor: device.busy ? 'tasks' : null,
    tasks: 0,
    hasBackgroundWork: false,
  };
}

function queuedState(item: UpdateQueueItem): UpdateRowState {
  if (isAwayWithRequest(item)) return { kind: 'moving', step: 'reconnecting', expected: true };
  if (isMovingItem(item)) return { kind: 'moving', step: item.step as UpdateMovingStep };
  if (item.step === 'done') return { kind: 'done' };
  if (item.step === 'failed' && item.reason && item.reason !== 'manual') return { kind: 'failed', reason: item.reason };
  if (item.waitingFor) return { kind: 'waiting', waitingFor: item.waitingFor, tasks: item.tasks ?? 0 };
  return { kind: 'queued' };
}

function selfPlan(input: UpdatePlanInput): UpdateSelfPlan {
  const entry = input.selfEntry;
  const queued = input.queue?.self ?? null;
  const base = {
    from: input.selfVersion,
    to: null as string | null,
    downloaded: false,
    tasks: 0,
    hasBackgroundWork: false,
    idleInstall: null as PeerAppUpdateIdleInstall | null,
  };
  if (queued?.done) return { ...base, from: queued.from, to: input.selfVersion, state: 'done' };
  switch (entry?.kind) {
    case 'available':
      return {
        from: entry.currentVersion,
        to: entry.targetVersion,
        downloaded: entry.ready,
        tasks: entry.activeTaskCount ?? 0,
        hasBackgroundWork: entry.hasNonResumableBackgroundWork === true,
        idleInstall: entry.idleInstall ?? null,
        state: entry.idleInstall ? 'waiting' : 'pending',
      };
    case 'updating':
      return { ...base, from: entry.currentVersion, to: entry.targetVersion, state: entry.phase };
    case 'up-to-date':
      return { ...base, from: entry.currentVersion, state: 'current' };
    case 'unsupported':
      return { ...base, state: 'current' };
    default:
      return queued && !queued.idle
        ? { ...base, from: queued.from, to: queued.to, state: 'pending' }
        : { ...base, state: 'unknown' };
  }
}

function rank(device: UpdatePlanDevice, state: UpdateRowState): number {
  return (state.kind === 'waiting' ? 4 : 0) + (device.cloudId ? 2 : 0) + (device.direct ? 0 : 1);
}

function commonTarget(rows: readonly UpdateRow[], self: UpdateSelfPlan): string | null {
  const versions = new Set([
    ...rows.map((row) => row.to),
    ...(self.state === 'current' || self.state === 'unknown' ? [] : [self.to]),
  ].filter((version): version is string => Boolean(version)));
  return versions.size === 1 ? [...versions][0]! : null;
}

export function buildUpdatePlan(input: UpdatePlanInput): UpdatePlan {
  const { devices, queue } = input;
  const guide = createVersionGuide(input);
  const itemById = new Map(queue?.items.map((item) => [item.id, item]));
  const skippedIds = new Set(queue?.skipped);
  const orderById = new Map(queue?.items.map((item, index) => [item.id, index]));
  const on = queue?.on === true;
  const rows: { row: UpdateRow; order: number }[] = [];
  const away: UpdateRow[] = [];
  const blocked: UpdateBlockedRow[] = [];
  const skipped: UpdateRow[] = [];
  let checking = input.selfEntry?.kind === 'checking';

  for (const device of devices) {
    const item = itemById.get(device.id);
    const offer = device.cloudId
      ? cloudOffer(device, input.cloud.get(device.cloudId), guide)
      : peerOffer(device, input.entries.get(device.id), guide);
    const row = (state: UpdateRowState, to: string | null): UpdateRow => ({
      id: device.id,
      ...(device.cloudId ? { cloudId: device.cloudId } : {}),
      from: item?.from ?? (offer.kind === 'available' ? offer.from : device.version),
      to: item?.to ?? to,
      state,
      hasBackgroundWork: offer.kind === 'available' && offer.hasBackgroundWork,
    });
    if (offer.kind === 'unknown' && device.online) checking = true;
    if (item && !(item.step === 'failed' && item.reason === 'manual')) {
      const waitsOutOfReach = isOpenItem(item) && item.now === undefined;
      if (waitsOutOfReach && device.online && device.block && !device.cloudId) {
        blocked.push({ id: device.id, from: device.version, block: device.block });
      } else if (isOpenItem(item) && (!device.online || device.silent || item.unreachable)) {
        away.push(row({ kind: 'queued' }, item.to));
      } else {
        rows.push({ row: row(queuedState(item), item.to), order: orderById.get(device.id)! });
      }
      continue;
    }
    if (item && offer.kind === 'none') continue;
    switch (offer.kind) {
      case 'blocked':
        blocked.push({ id: device.id, from: device.version, block: offer.block });
        break;
      case 'away':
        if (skippedIds.has(device.id)) skipped.push(row({ kind: 'skipped' }, offer.to));
        else away.push(row({ kind: 'queued' }, offer.to));
        break;
      case 'moving':
        rows.push({ row: row({ kind: 'moving', step: offer.step }, offer.to), order: 1_000 });
        break;
      case 'available': {
        const state: UpdateRowState = offer.waitingFor
          ? { kind: 'waiting', waitingFor: offer.waitingFor, tasks: offer.tasks }
          : { kind: 'idle' };
        if (item) blocked.push({ id: device.id, from: device.version, block: 'unsupported' });
        else if (on) skipped.push(row({ kind: 'skipped' }, offer.to));
        else rows.push({ row: row(state, offer.to), order: 2_000 + rank(device, state) });
        break;
      }
      default:
        break;
    }
  }

  rows.sort((a, b) => a.order - b.order);
  const listed = rows.map(({ row }) => row);
  const self = selfPlan(input);
  const selfDue = self.state === 'pending';
  const selfMoving = self.state === 'downloading' || self.state === 'relaunching';
  const selfCounts = selfDue || selfMoving || self.state === 'done';
  const moving = listed.filter((row) => row.state.kind === 'moving');
  const failed = listed.filter((row) => row.state.kind === 'failed');
  const startable = listed.filter((row) => row.state.kind === 'idle' || (!on && row.state.kind === 'waiting'));
  const waiting = listed.filter((row) => row.state.kind === 'waiting');
  const queued = listed.filter((row) => row.state.kind === 'queued');
  const finished = listed.filter((row) => row.state.kind === 'done');

  const phase = ((): UpdatePhase => {
    if (!on) {
      if (startable.length > 0 || selfDue) return 'ready';
      if (moving.length > 0 || waiting.length > 0 || queued.length > 0 || selfMoving) return 'running';
      return failed.length > 0 ? 'failed' : 'none';
    }
    const hasMore = queued.length + waiting.length + away.length > 0 || selfDue;
    if (queue && isQueueHalted(queue) && hasMore) return 'halted';
    if (moving.length > 0 || queued.length > 0 || selfMoving) return 'running';
    if (waiting.length > 0) return 'waiting';
    if (failed.length > 0) return 'failed';
    if (selfDue) return 'last';
    return finished.length > 0 || self.state === 'done' ? 'done' : 'none';
  })();
  const total = phase === 'ready'
    ? startable.length + failed.length + Number(selfDue)
    : listed.length + Number(selfCounts);

  return {
    phase,
    on,
    checking,
    rows: listed,
    away,
    blocked,
    skipped,
    self,
    done: finished.length + Number(self.state === 'done'),
    total,
    target: commonTarget(listed, self),
    latest: guide.latest,
  };
}

export function updateTargets(plan: UpdatePlan): UpdateQueueTarget[] {
  const failed = plan.rows.filter((row) => row.state.kind === 'failed');
  const others = plan.rows.filter((row) => row.state.kind !== 'failed' && row.state.kind !== 'done');
  return [
    ...[...others, ...failed, ...plan.away].map((row) => ({
      id: row.id,
      ...(row.cloudId ? { cloudId: row.cloudId } : {}),
      from: row.from,
      to: row.to,
    })),
    ...plan.blocked
      .filter((row) => row.block === 'peer-off' || row.block === 'peer-revoked' || row.block === 'control-off')
      .map((row) => ({ id: row.id, from: row.from, to: null })),
  ];
}

export interface AutoUpdateSummary {
  ids: string[];
  on: number;
  window: AutoUpdateWindow | null | undefined;
}

export function summarizeAutoUpdate(
  entries: ReadonlyMap<string, PeerUpdateEntry>,
  ids: readonly string[],
): AutoUpdateSummary {
  const policies = ids.flatMap((id) => {
    const entry = entries.get(id);
    const policy = entry && 'policy' in entry ? entry.policy : undefined;
    return policy?.canManageAutoUpdate && policy.autoRelaunchOnIdle !== undefined ? [{ id, policy }] : [];
  });
  const windows = new Set(policies.map(({ policy }) => JSON.stringify(policy.autoUpdateWindow ?? null)));
  return {
    ids: policies.map(({ id }) => id),
    on: policies.filter(({ policy }) => policy.autoRelaunchOnIdle).length,
    window: windows.size === 1 ? policies[0]!.policy.autoUpdateWindow ?? null : undefined,
  };
}

export const isLostRow = (row: UpdateRow): boolean => row.state.kind === 'failed' && row.state.reason === 'lost';
