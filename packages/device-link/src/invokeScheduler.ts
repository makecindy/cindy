import { FILE_PEER_CHANNEL } from './filePeer.js';
import type { InvokePriority } from "./invokePolicy.js";
import { DeviceLinkError } from "./protocol.js";
import { parseSharedTaskPeer } from "./sharedTaskPeer.js";
import { parseProviderSharePeer } from './providerSharePeer.js';
import { diagnosticChannel, diagnosticRef } from './stallDiagnostics.js';

export interface InvokeDiagnostic {
  channel: string;
  request: string;
  latestHistory?: boolean;
  playbackRead?: boolean;
  remoteAgentBulk?: boolean;
  source?: 'renderer' | 'main' | 'mobile' | 'client';
}

const MAX_ACTIVE = 12;
const MAX_BACKGROUND_ACTIVE = 4;
const MAX_BACKGROUND_PER_CHANNEL = 2;
const BACKGROUND_SLOW_AGE_MS = 1_000;
const BACKGROUND_FAST_EXTRA_ACTIVE = 2;
const FOREGROUND_SLOW_BG_EXTRA_ACTIVE = 1;
const SUSPEND_WAKE_DRIFT_MS = 15_000;
const MAX_BACKGROUND_BULK_ACTIVE = Math.max(1, MAX_BACKGROUND_ACTIVE - 2);
const TASK_READ_RESERVE = 2;
const MAX_FILE_ACTIVE = MAX_ACTIVE - MAX_BACKGROUND_ACTIVE - TASK_READ_RESERVE;
const INTERACTIVE_EXTRA_ACTIVE = 2;
const DETAIL_RESERVE_DELAY_MS = 250;
const MAX_QUEUED = 128;
const MAX_BACKGROUND_QUEUED = 96;
const MAX_BACKGROUND_BULK_QUEUED = 64;

function capacityKey(peerId: string): string {
  return parseSharedTaskPeer(peerId)?.deviceId ?? parseProviderSharePeer(peerId)?.deviceId ?? peerId;
}

interface Job {
  peerId: string;
  priority: InvokePriority;
  channel?: string;
  diagnostic?: InvokeDiagnostic;
  file: boolean;
  backgroundBulk: boolean;
  sessionList: boolean;
  latestPage: boolean;
  latestTask?: string;
  taskDetails: boolean;
  detailWaitElapsed?: boolean;
  queuedAt: number;
  startedAt?: number;
  start(): void;
  cancel(error: DeviceLinkError): void;
}
interface PeerQueue {
  active: number;
  background: number;
  backgroundBulk: number;
  files: number;
  jobs: Job[];
  running: Set<Job>;
  detailPromoted?: boolean;
  sessionListPromoted?: boolean;
  slowBgTimer?: ReturnType<typeof setTimeout>;
}

type AdmissionReason = 'full' | 'expired' | 'slow';
type AdmissionObserver =
  | ((peer: string, reason: AdmissionReason, snapshot: Record<string, unknown>) => void)
  | { report(peer: string, reason: AdmissionReason, snapshot: () => Record<string, unknown>): void };

export class InvokeScheduler {
  private readonly peers = new Map<string, PeerQueue>();

  constructor(private readonly isPressured: (peerId: string) => boolean = () => false,
    private readonly observe?: AdmissionObserver,
    private readonly now: () => number = () => performance.now()) {}

  snapshot(peerId: string): Record<string, unknown> {
    const peer = this.peers.get(capacityKey(peerId));
    const now = this.now();
    const summarize = (jobs: Iterable<Job>) => {
      const groups = new Map<string, { channel: string; priority: InvokePriority; count: number; oldestMs: number; request: string; source: string }>();
      for (const job of jobs) {
        const channel = diagnosticChannel(job.diagnostic?.channel ?? 'unknown');
        const key = `${channel}:${job.priority}:${job.diagnostic?.source ?? 'client'}`;
        const age = Math.round(Math.max(0, now - (job.startedAt ?? job.queuedAt)));
        const group = groups.get(key) ?? { channel, priority: job.priority, count: 0, oldestMs: -1, request: 'unknown', source: job.diagnostic?.source ?? 'client' };
        group.count++;
        if (age > group.oldestMs) { group.oldestMs = age; group.request = diagnosticRef(job.diagnostic?.request); }
        groups.set(key, group);
      }
      const ranked = [...groups.values()].sort((a, b) => b.oldestMs - a.oldestMs || b.count - a.count);
      return { top: ranked.slice(0, 3), omittedGroups: Math.max(0, ranked.length - 3) };
    };
    return { active: peer?.active ?? 0, backgroundActive: peer?.background ?? 0, queued: peer?.jobs.length ?? 0,
      running: summarize(peer?.running ?? []), waiting: summarize(peer?.jobs ?? []) };
  }

  private report(peer: string, reason: AdmissionReason, diagnostic?: InvokeDiagnostic, waitMs?: number): void {
    if (!this.observe) return;
    const snapshot = () => ({ ...this.snapshot(peer), channel: diagnosticChannel(diagnostic?.channel ?? 'unknown'),
      request: diagnosticRef(diagnostic?.request), source: diagnostic?.source ?? 'client', waitMs });
    try {
      if (typeof this.observe === 'function') this.observe(peer, reason, snapshot());
      else this.observe.report(peer, reason, snapshot);
    } catch { }
  }

  run<T>(
    peerId: string,
    priority: InvokePriority | boolean,
    waitMs: number | (() => number),
    run: () => Promise<T>,
    diagnostic?: InvokeDiagnostic,
    cancelWhileQueued?: AbortSignal,
    latestTask?: string,
  ): Promise<T> {
    if (cancelWhileQueued?.aborted) return Promise.reject(cancelWhileQueued.reason);
    const resolved: InvokePriority = typeof priority === "boolean"
      ? (priority ? "background" : "foreground")
      : priority;
    const background = resolved === "background";
    const backgroundBulk = background && diagnostic?.remoteAgentBulk === true;
    const file = resolved === 'foreground' && (
      diagnostic?.channel === 'file-browser:remote-op'
      || diagnostic?.channel === FILE_PEER_CHANNEL
      || diagnostic?.playbackRead === true
      || diagnostic?.remoteAgentBulk === true
    );
    const foregroundView = resolved === 'foreground' && (diagnostic?.source === 'mobile' || diagnostic?.source === 'renderer');
    const sessionList = background && diagnostic?.channel === 'local-db:sessions:list';
    const deviceId = capacityKey(peerId);
    let peer = this.peers.get(deviceId);
    if (!peer) {
      peer = { active: 0, background: 0, backgroundBulk: 0, files: 0, jobs: [], running: new Set() };
      this.peers.set(deviceId, peer);
    }
    const state = peer;
    const queueLimit = backgroundBulk
      ? MAX_BACKGROUND_BULK_QUEUED
      : (background && !sessionList) || file ? MAX_BACKGROUND_QUEUED : MAX_QUEUED;
    const capacity = this.admissionCapacity(state, this.now());
    if (
      state.jobs.length >= queueLimit
      && !(resolved === 'interactive' && state.active < capacity.interactive)
    ) {
      this.report(peerId, 'full', diagnostic);
      return Promise.reject(
        new DeviceLinkError(
          "BACKPRESSURE",
          "local remote invoke queue is full",
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const queuedWallAt = Date.now();
      const queuedMonoAt = this.now();
      const budget = () => (typeof waitMs === 'number' ? waitMs : waitMs());
      const elapsedSinceQueue = () => {
        const mono = Math.max(0, this.now() - queuedMonoAt);
        const wall = Math.max(0, Date.now() - queuedWallAt);
        if (wall - mono >= SUSPEND_WAKE_DRIFT_MS) return mono;
        return Math.max(mono, wall);
      };
      const remaining = () => budget() - elapsedSinceQueue();
      let armedWallAt = queuedWallAt;
      let armedMonoAt = queuedMonoAt;
      let armedDelayMs = Math.max(0, budget());
      const crossedSystemSuspend = (includeWall: boolean) => {
        const monoElapsed = Math.max(0, this.now() - armedMonoAt);
        const wallElapsed = includeWall ? Math.max(0, Date.now() - armedWallAt) : 0;
        return Math.max(monoElapsed, wallElapsed) - armedDelayMs >= SUSPEND_WAKE_DRIFT_MS;
      };
      const job: Job = {
        file,
        backgroundBulk,
        sessionList,
        channel: diagnostic?.channel,
        latestPage: foregroundView && diagnostic?.latestHistory === true,
        latestTask: foregroundView && diagnostic?.latestHistory ? latestTask : undefined,
        taskDetails: foregroundView && diagnostic?.channel === 'local-db:sessions:get',
        peerId,
        priority: resolved,
        diagnostic,
        queuedAt: queuedMonoAt,
        cancel: (error) => {
          cleanup();
          reject(new DeviceLinkError(error.code, error.message));
        },
        start: () => {
          cleanup();
          const suspended = crossedSystemSuspend(false);
          if (suspended || remaining() <= 0) {
            if (!suspended) {
              this.report(peerId, 'expired', diagnostic, Math.round(this.now() - job.queuedAt));
            }
            reject(
              new DeviceLinkError(
                "BACKPRESSURE",
                suspended ? "remote invoke expired across system suspend" : "remote invoke expired before dispatch",
              ),
            );
            return;
          }
          state.active++;
          job.startedAt = this.now();
          state.running.add(job);
          if (background) state.background++;
          if (backgroundBulk) state.backgroundBulk++;
          if (file) state.files++;
          const waitObserved = job.startedAt - job.queuedAt;
          const wallDelta = Math.max(0, Date.now() - queuedWallAt);
          if (waitObserved >= 1_000 && wallDelta - waitObserved < SUSPEND_WAKE_DRIFT_MS) {
            this.report(peerId, 'slow', diagnostic, Math.round(waitObserved));
          }
          let result: Promise<T>;
          try {
            result = run();
          } catch (error) {
            result = Promise.reject(error);
          }
          void result.then(resolve, reject).finally(() => {
            state.active--;
            state.running.delete(job);
            if (background) state.background--;
            if (backgroundBulk) state.backgroundBulk--;
            if (file) state.files--;
            this.drain(deviceId, state);
          });
        },
      };
      const expire = () => {
        const suspended = crossedSystemSuspend(true);
        if (!suspended && typeof waitMs !== 'number') {
          const left = remaining();
          if (left > 0) {
            armedWallAt = Date.now();
            armedMonoAt = this.now();
            armedDelayMs = Math.ceil(left);
            timer = setTimeout(expire, armedDelayMs);
            return;
          }
        }
        const index = state.jobs.indexOf(job);
        if (index < 0) return;
        if (!suspended) {
          this.report(peerId, 'expired', diagnostic, Math.round(this.now() - job.queuedAt));
        }
        state.jobs.splice(index, 1);
        job.cancel(
          new DeviceLinkError(
            "BACKPRESSURE",
            suspended ? "remote invoke expired across system suspend" : "remote invoke expired before dispatch",
          ),
        );
        this.drain(deviceId, state);
      };
      let timer = setTimeout(expire, armedDelayMs);
      let detailTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(detailTimer);
        cancelWhileQueued?.removeEventListener('abort', abort);
      };
      const abort = () => {
        const index = state.jobs.indexOf(job);
        if (index < 0) return;
        state.jobs.splice(index, 1);
        cleanup();
        reject(cancelWhileQueued?.reason);
        this.drain(deviceId, state);
      };
      state.jobs.push(job);
      cancelWhileQueued?.addEventListener('abort', abort, { once: true });
      if (cancelWhileQueued?.aborted) abort();
      else this.drain(deviceId, state);
      if (job.taskDetails && state.jobs.includes(job) && remaining() > DETAIL_RESERVE_DELAY_MS) {
        detailTimer = setTimeout(() => {
          job.detailWaitElapsed = true;
          this.drain(deviceId, state);
        }, DETAIL_RESERVE_DELAY_MS);
      }
    });
  }

  hasForegroundBacklog(peerId: string): boolean {
    const state = this.peers.get(capacityKey(peerId));
    return !!state && (state.jobs.some(job => job.priority !== 'background')
      || [...state.running].some(job => job.priority === 'interactive'));
  }

  hasQueued(peerId: string): boolean {
    const state = this.peers.get(capacityKey(peerId));
    return !!state && state.jobs.some((job) => job.peerId === peerId);
  }

  cancel(peerId: string, error: DeviceLinkError): void {
    const deviceId = capacityKey(peerId);
    const state = this.peers.get(deviceId);
    if (!state) return;
    const cancelled = state.jobs.filter((job) => job.peerId === peerId);
    state.jobs = state.jobs.filter((job) => job.peerId !== peerId);
    for (const job of cancelled) job.cancel(error);
    this.drain(deviceId, state);
  }

  clear(error: DeviceLinkError, keep?: (peerId: string) => boolean): void {
    for (const [deviceId, state] of this.peers) {
      for (const job of state.jobs.splice(0)) {
        if (keep?.(job.peerId)) state.jobs.push(job);
        else job.cancel(error);
      }
      this.drain(deviceId, state);
    }
  }

  private clearSlowBgTimer(state: PeerQueue): void {
    if (state.slowBgTimer !== undefined) {
      clearTimeout(state.slowBgTimer);
      state.slowBgTimer = undefined;
    }
  }

  private hasSlowBackground(state: PeerQueue, now: number): boolean {
    return [...state.running].some(job =>
      job.priority === 'background' && now - (job.startedAt ?? job.queuedAt) >= BACKGROUND_SLOW_AGE_MS,
    );
  }

  private admissionCapacity(state: PeerQueue, now: number) {
    const slowBackgroundExtra = this.hasSlowBackground(state, now) ? FOREGROUND_SLOW_BG_EXTRA_ACTIVE : 0;
    return {
      foreground: MAX_ACTIVE,
      slowBackgroundForeground: MAX_ACTIVE + slowBackgroundExtra,
      latestOrTaskDetail: MAX_ACTIVE + INTERACTIVE_EXTRA_ACTIVE - 1 + slowBackgroundExtra,
      interactive: MAX_ACTIVE + INTERACTIVE_EXTRA_ACTIVE + slowBackgroundExtra,
      slowBackgroundExtra,
    };
  }

  private scheduleSlowBgWake(deviceId: string, state: PeerQueue, now: number): void {
    this.clearSlowBgTimer(state);
    if (state.background >= MAX_BACKGROUND_ACTIVE + BACKGROUND_FAST_EXTRA_ACTIVE) return;
    if (state.active >= MAX_ACTIVE + INTERACTIVE_EXTRA_ACTIVE + FOREGROUND_SLOW_BG_EXTRA_ACTIVE) return;
    const hasWaitingCandidate = state.jobs.some((job) =>
      (job.priority === 'foreground' && !job.file && state.active >= MAX_ACTIVE)
      || (job.priority === 'interactive' && state.active >= MAX_ACTIVE + INTERACTIVE_EXTRA_ACTIVE)
      || (job.priority === 'background' && !!job.channel && !this.isPressured(job.peerId)),
    );
    if (!hasWaitingCandidate) return;
    let earliestRemaining = Number.POSITIVE_INFINITY;
    for (const job of state.running) {
      if (job.priority !== 'background') continue;
      const age = now - (job.startedAt ?? job.queuedAt);
      if (age >= BACKGROUND_SLOW_AGE_MS) return;
      earliestRemaining = Math.min(earliestRemaining, BACKGROUND_SLOW_AGE_MS - age);
    }
    if (!Number.isFinite(earliestRemaining) || earliestRemaining <= 0) return;
    state.slowBgTimer = setTimeout(() => {
      state.slowBgTimer = undefined;
      if (this.peers.get(deviceId) === state) this.drain(deviceId, state);
    }, Math.ceil(earliestRemaining));
    (state.slowBgTimer as unknown as { unref?: () => void }).unref?.();
  }

  private drain(deviceId: string, state: PeerQueue): void {
    while (state.jobs.length) {
      const now = this.now();
      const capacity = this.admissionCapacity(state, now);
      let index = -1;
      if (state.active < capacity.interactive) {
        index = state.jobs.findIndex((job) => job.priority === "interactive");
      }
      if (index < 0 && state.active < capacity.latestOrTaskDetail) {
        const running = [...state.running];
        const pages = running.filter(job => job.latestPage);
        if (!pages.length) index = state.jobs.findIndex(job => job.latestPage);
        else if (pages.length === 1 && pages[0].latestTask && state.active <= MAX_ACTIVE + capacity.slowBackgroundExtra) {
          const current = pages[0];
          index = state.jobs.findIndex(job => job.latestPage && !!job.latestTask
            && (job.peerId !== current.peerId || job.latestTask !== current.latestTask));
        }
        if (index < 0 && !running.some(job => job.taskDetails)) {
          index = state.jobs.findIndex(job => job.detailWaitElapsed);
        }
      }
      if (index < 0 && state.active < capacity.foreground) {
        index = state.jobs.findIndex(job => job.priority === 'foreground' && (!job.file || state.files < MAX_FILE_ACTIVE));
        if (index >= 0) {
          const details = !state.detailPromoted && !state.jobs[index].taskDetails
            ? state.jobs.findIndex(job => job.taskDetails) : -1;
          state.detailPromoted = details >= 0 && ![...state.running].some(job => job.taskDetails);
          if (state.detailPromoted) index = details;
        }
        if (index < 0) {
          const runningBgChannels = new Map<string, number>();
          const slowBgChannels = new Set<string>();
          for (const runningJob of state.running) {
            if (runningJob.priority !== 'background' || !runningJob.channel) continue;
            runningBgChannels.set(runningJob.channel, (runningBgChannels.get(runningJob.channel) ?? 0) + 1);
            if (now - (runningJob.startedAt ?? runningJob.queuedAt) >= BACKGROUND_SLOW_AGE_MS) {
              slowBgChannels.add(runningJob.channel);
            }
          }
          const canRunBackground = (job: Job) =>
            job.priority === 'background'
            && (!job.backgroundBulk || state.backgroundBulk < MAX_BACKGROUND_BULK_ACTIVE)
            && state.background < (this.isPressured(job.peerId) ? 1 : MAX_BACKGROUND_ACTIVE);
          index = state.jobs.findIndex(job => !job.backgroundBulk && canRunBackground(job));
          if (index < 0) index = state.jobs.findIndex(canRunBackground);
          if (index >= 0) {
            if (this.isPressured(state.jobs[index].peerId)) {
              const sessionIndex = !state.sessionListPromoted && !state.jobs[index].sessionList
                ? state.jobs.findIndex(job => job.sessionList) : -1;
              state.sessionListPromoted = sessionIndex >= 0 && ![...state.running].some(job => job.sessionList);
              if (state.sessionListPromoted) index = sessionIndex;
            } else {
              state.sessionListPromoted = false;
              const pickedChannel = state.jobs[index].channel;
              if (pickedChannel && (runningBgChannels.get(pickedChannel) ?? 0) >= MAX_BACKGROUND_PER_CHANNEL) {
                const fairIndex = state.jobs.findIndex((job) =>
                  canRunBackground(job)
                  && (!job.channel || (runningBgChannels.get(job.channel) ?? 0) < MAX_BACKGROUND_PER_CHANNEL),
                );
                if (fairIndex >= 0) index = fairIndex;
              }
            }
          } else {
            index = state.background === MAX_BACKGROUND_ACTIVE && ![...state.running].some(job => job.sessionList)
              ? state.jobs.findIndex(job => job.sessionList && !this.isPressured(job.peerId))
              : -1;
            if (
              index < 0
              && state.background < MAX_BACKGROUND_ACTIVE + BACKGROUND_FAST_EXTRA_ACTIVE
              && state.active < MAX_ACTIVE - TASK_READ_RESERVE
              && slowBgChannels.size > 0
            ) {
              index = state.jobs.findIndex((job) =>
                job.priority === 'background'
                && (!job.backgroundBulk || state.backgroundBulk < MAX_BACKGROUND_BULK_ACTIVE)
                && !!job.channel
                && !this.isPressured(job.peerId)
                && !slowBgChannels.has(job.channel)
                && (runningBgChannels.get(job.channel) ?? 0) < MAX_BACKGROUND_PER_CHANNEL,
              );
            }
          }
        }
      } else if (
        index < 0
        && state.active < capacity.slowBackgroundForeground
        && state.background > 0
      ) {
        const hasSlowBg = this.hasSlowBackground(state, now);
        if (hasSlowBg) {
          const hasRunningLatestPage = [...state.running].some(job => job.latestPage);
          if (!hasRunningLatestPage) {
            index = state.jobs.findIndex((job) =>
              job.priority === 'foreground' && !job.file && !job.latestPage && !job.taskDetails,
            );
          }
        }
      }
      if (index < 0) break;
      state.jobs.splice(index, 1)[0].start();
    }
    if (!state.active && !state.jobs.length) {
      this.clearSlowBgTimer(state);
      this.peers.delete(deviceId);
    } else {
      this.scheduleSlowBgWake(deviceId, state, this.now());
    }
  }
}
