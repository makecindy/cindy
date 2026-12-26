import { vi } from 'vitest';
import type { PeerAppUpdateIdleWait, PeerAppUpdateStatus } from '@cindy/device-link';
import type { CloudHostUpdateOperation, CloudHostUpdateStatusResult } from '../../../../../shared/cloudComputer';
import { createUpdateQueueRunner, type UpdateQueuePorts, type UpdateQueueRunner } from '../updateQueueRunner';
import type { UpdateQueueState } from '../updateQueueState';

export const OLD = '0.1.186';
export const LATEST = '0.1.193';
export const NEWER = '0.1.194';
export const FAKE_DOWNLOAD_MS = 20_000;
export const FAKE_RESTART_MS = 40_000;

type Outcome = 'updated' | 'lost' | 'download-failed' | 'same-version';

export interface FakeComputer {
  id: string;
  online: boolean;
  controllable: boolean;
  version: string;
  latest: string;
  outcome: Outcome;
  waitsItself: boolean;
  blockedBy: PeerAppUpdateIdleWait | null;
  tasks: number;
  idleSeconds: number | null;
  installing: 'downloading' | 'relaunching' | null;
  downloads: 'not-yet' | 'on-its-own' | 'done';
  waiting: boolean;
  askedByOthers: boolean;
  calledOff: boolean;
  blockedByWhenAsked: PeerAppUpdateIdleWait | null;
  viewed: boolean | null;
  feedDown: boolean;
  loses: 'request' | 'answer' | null;
  lastErrorCode?: string;
  silent: boolean;
  unattended: boolean;
  cloudId?: string;
  operation: CloudHostUpdateOperation | null;
  cloudOutcome: CloudHostUpdateOperation['status'];
}

export function computer(id: string, overrides: Partial<FakeComputer> = {}): FakeComputer {
  return {
    id,
    online: true,
    controllable: true,
    version: OLD,
    latest: LATEST,
    outcome: 'updated',
    waitsItself: true,
    blockedBy: null,
    tasks: 0,
    idleSeconds: 3_600,
    installing: null,
    downloads: 'not-yet',
    waiting: false,
    askedByOthers: false,
    calledOff: false,
    blockedByWhenAsked: null,
    viewed: false,
    feedDown: false,
    loses: null,
    silent: false,
    unattended: true,
    operation: null,
    cloudOutcome: 'updated',
    ...overrides,
  };
}

export function createFleet(computers: FakeComputer[], initial: UpdateQueueState | null = null) {
  let state = initial;
  let runner: UpdateQueueRunner | null = null;
  let registered = new Set(computers.map((item) => item.id));
  let selfVersion = OLD;
  let watched = false;
  let operations = 0;
  const requests: string[] = [];
  const updated = vi.fn();
  const find = (id: string) => computers.find((item) => item.id === id)!;
  const changed = () => runner?.sync();

  const startInstall = (item: FakeComputer) => {
    item.installing = 'downloading';
    item.waiting = false;
    item.askedByOthers = false;
    item.lastErrorCode = undefined;
    setTimeout(() => {
      if (item.outcome === 'download-failed') {
        item.installing = null;
        item.lastErrorCode = 'download_failed';
        return;
      }
      item.installing = 'relaunching';
      item.online = false;
      changed();
      if (item.outcome === 'lost') return;
      setTimeout(() => {
        item.installing = null;
        item.tasks = 0;
        if (item.outcome === 'updated') item.version = item.latest;
        item.online = true;
        changed();
      }, FAKE_RESTART_MS);
    }, FAKE_DOWNLOAD_MS);
  };

  const receive = <T>(item: FakeComputer, act: () => void, answer: () => T): T | { ok: false; code: string } => {
    const lost = item.loses;
    if (lost) item.loses = null;
    if (!item.online || item.silent || lost === 'request') return { ok: false, code: 'NOT_CONNECTED' };
    act();
    return lost === 'answer' ? { ok: false, code: 'NOT_CONNECTED' } : answer();
  };

  const stateOf = (item: FakeComputer): PeerAppUpdateStatus['state'] => {
    if (item.feedDown) return 'failed';
    if (item.version === item.latest) return 'up-to-date';
    if (item.downloads === 'on-its-own') return 'downloading';
    return item.downloads === 'done' ? 'ready' : 'available';
  };

  const statusOf = (item: FakeComputer): PeerAppUpdateStatus => {
    const waitsItself = item.waitsItself && item.unattended;
    const base = {
      version: 1,
      currentVersion: item.version,
      ...(waitsItself ? { idleInstallSupported: true } : {}),
    };
    if (item.installing) {
      return {
        ...base,
        state: item.installing,
        targetVersion: item.latest,
        ...(waitsItself ? { installing: true as const } : {}),
      };
    }
    const state = stateOf(item);
    const isAskedFor = item.waiting || item.askedByOthers;
    const request = {
      ...(isAskedFor ? { idleInstall: { targetVersion: item.latest, waitingFor: item.blockedBy ?? 'unknown' } } : {}),
      ...(item.calledOff ? { idleInstallDeclined: true as const } : {}),
    };
    if (state === 'up-to-date' || state === 'failed') return { ...base, ...request, state };
    const isUnclear = state === 'downloading' && !waitsItself;
    return {
      ...base,
      ...request,
      state,
      targetVersion: item.latest,
      unattendedInstallSupported: item.unattended,
      ...(isUnclear ? {} : { busy: item.tasks > 0, activeTaskCount: item.tasks }),
      ...(waitsItself ? { idleBlockedBy: item.blockedBy } : {}),
      ...(item.lastErrorCode ? { lastErrorCode: item.lastErrorCode } : {}),
    };
  };

  const ports: UpdateQueuePorts = {
    read: () => state,
    change: (update) => {
      const previous = state;
      if (state) state = update(state);
      if (state !== previous) changed();
    },
    devices: () => computers.filter((item) => registered.has(item.id)).map((item) => ({
      id: item.id,
      online: item.online,
      version: item.version,
      controllable: item.controllable,
      busy: item.tasks > 0,
    })),
    isRegistered: (id) => registered.has(id),
    selfVersion: () => selfVersion,
    status: async (id) => {
      const item = find(id);
      requests.push(`status ${id}`);
      if (!item.online || item.silent) return { ok: false, code: 'NOT_CONNECTED' };
      return { ok: true, status: statusOf(item) };
    },
    install: async (id) => {
      const item = find(id);
      requests.push(`install ${id}`);
      return receive(item, () => startInstall(item), () => ({
        ok: true as const, phase: 'downloading' as const, targetVersion: item.latest,
      }));
    },
    installWhenIdle: async (id) => {
      const item = find(id);
      requests.push(`when-idle ${id}`);
      return receive(item, () => {
        item.calledOff = false;
        item.blockedBy = item.blockedByWhenAsked ?? item.blockedBy;
        item.blockedByWhenAsked = null;
        if (item.blockedBy) item.waiting = true;
        else startInstall(item);
      }, () => ({ ok: true as const, status: statusOf(item) }));
    },
    cancelIdleInstall: async (id) => {
      const item = find(id);
      requests.push(`cancel ${id}`);
      return receive(item, () => {
        item.waiting = false;
      }, () => ({ ok: true as const, status: statusOf(item) }));
    },
    idleSeconds: async (id) => {
      requests.push(`idle-seconds ${id}`);
      return find(id).idleSeconds;
    },
    isViewed: async (id) => find(id).viewed,
    cloudStatus: async (computerId) => {
      const item = computers.find((candidate) => candidate.cloudId === computerId)!;
      requests.push(`cloud-status ${item.id}`);
      const result: CloudHostUpdateStatusResult = {
        supported: true,
        available: item.version !== item.latest,
        reason: null,
        latest: { version: item.latest },
        operation: item.operation,
      };
      return result;
    },
    cloudInstall: async ({ computerId, operationId, force }) => {
      const item = computers.find((candidate) => candidate.cloudId === computerId)!;
      requests.push(`cloud-install ${item.id}${force ? ' force' : ''}`);
      const operation: CloudHostUpdateOperation = {
        id: operationId,
        status: 'running',
        fromVersion: item.version,
        toVersion: item.latest,
        message: null,
        requestedAt: null,
        finishedAt: null,
      };
      item.operation = operation;
      setTimeout(() => {
        item.operation = { ...operation, status: item.cloudOutcome };
        if (item.cloudOutcome === 'updated') item.version = item.latest;
        changed();
      }, FAKE_RESTART_MS);
      return { ok: true, operationId };
    },
    newOperationId: () => `op-${(operations += 1)}`,
    updated,
    watched: () => watched,
    now: () => Date.now(),
    later: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };

  const open = () => {
    runner?.dispose();
    runner = createUpdateQueueRunner(ports);
    runner.sync();
  };
  open();

  return {
    ports,
    updated,
    requests,
    installs: () => requests.filter((entry) => /^(install|when-idle|cloud-install) /.test(entry)),
    find,
    changed,
    state: () => state,
    item: (id: string) => state?.items.find((candidate) => candidate.id === id) ?? null,
    steps: () => Object.fromEntries((state?.items ?? []).map((item) => [
      item.id,
      item.reason ?? item.waitingFor ?? item.step,
    ])),
    apply(update: (current: UpdateQueueState | null) => UpdateQueueState | null) {
      state = update(state);
      changed();
    },
    becomeIdle(id: string) {
      const item = find(id);
      item.blockedBy = null;
      item.tasks = 0;
      if (item.waiting || item.askedByOthers) startInstall(item);
    },
    callOff(id: string) {
      const item = find(id);
      item.calledOff = item.waiting;
      item.waiting = false;
      item.askedByOthers = false;
    },
    setOnline(id: string, online: boolean) {
      find(id).online = online;
      changed();
    },
    remove(id: string) {
      registered = new Set([...registered].filter((candidate) => candidate !== id));
      changed();
    },
    setSelfVersion(version: string) {
      selfVersion = version;
      changed();
    },
    watch(next: boolean) {
      watched = next;
      runner?.refresh();
    },
    restart() {
      open();
    },
    dispose() {
      runner?.dispose();
    },
  };
}
