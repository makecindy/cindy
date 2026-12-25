import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { app, BrowserWindow } from 'electron';

import type { AgentIslandCompanionSnapshot, AgentIslandPillSnapshot } from '../../shared/agentIsland.js';
import { createLogger } from '../logger.js';
import { stringifyWellFormedJson } from '../utils/nativeJson.js';

const log = createLogger('agent-island:live-activity');
const requireNative = createRequire(__filename);

const ADDON_RELATIVE_PATH = 'tools/agent-island/cindy-agent-activity.node';
const MIN_DARWIN_VERSION: readonly [number, number] = [27, 3];
const MIN_NATIVE_INTERVAL_MS = 1000;
const START_RETRY_MS = 15_000;
const SYSTEM_STATUS_TTL_MS = 30_000;
const MAX_COMPANION_JPEG_LENGTH = 2048;

export interface AgentIslandLiveActivityState {
  status: 'running' | 'attention' | 'completed';
  runningCount: number;
  attentionCount: number;
  attentionTotal: number;
  title: string;
  taskUrl?: string;
  detail: string;
  summary: string;
  completedCount: number;
  completedLabel: string;
  companion?: AgentIslandLiveActivityCompanion;
  mascot: string;
  countLabels?: AgentIslandLiveActivityCountLabels;
}

export interface AgentIslandLiveActivityCompanion {
  hue: string;
  glyph: string;
  glyphIsInitial: boolean;
  imageJpeg?: string;
}

export interface AgentIslandLiveActivityCountLabels {
  attention: string;
  inProgress: string;
  pending: string;
  unread: string;
}

export interface AgentIslandLiveActivityStrings {
  countLabels?: AgentIslandLiveActivityCountLabels;
  needsInput: string;
  running: string;
  completed: string;
  error: string;
  runningCount: (count: number) => string;
  alsoRunningCount: (count: number) => string;
  waitingCount: (count: number) => string;
}

export function agentIslandLiveActivityStateFromPill(
  pill: AgentIslandPillSnapshot,
  mascot: string,
  strings: AgentIslandLiveActivityStrings,
  companion?: AgentIslandCompanionSnapshot,
  taskUrl?: string,
): AgentIslandLiveActivityState | null {
  const state = liveActivityStatusFromPill(pill, mascot, strings);
  if (state && taskUrl) state.taskUrl = taskUrl;
  if (!state || state.status === 'running' || !companion) return state;
  const imageJpeg = companion.imageJpeg && companion.imageJpeg.length <= MAX_COMPANION_JPEG_LENGTH
    ? companion.imageJpeg
    : undefined;
  return {
    ...state,
    companion: {
      hue: companion.hue,
      glyph: companion.glyph,
      glyphIsInitial: companion.glyphIsInitial,
      ...(imageJpeg ? { imageJpeg } : {}),
    },
  };
}

function liveActivityStatusFromPill(
  pill: AgentIslandPillSnapshot,
  mascot: string,
  strings: AgentIslandLiveActivityStrings,
): AgentIslandLiveActivityState | null {
  const running = pill.runningSessionCount;
  const waiting = pill.pendingInteractionCount;
  if (running === 0 && pill.attentionCount === 0) return null;
  const completedLabel = pill.priorityStatus === 'error' ? strings.error : strings.completed;
  const base = {
    runningCount: running,
    attentionCount: waiting,
    attentionTotal: pill.attentionCount,
    title: pill.priorityCompactTitle,
    mascot,
    completedCount: pill.unreadCompletedCount,
    completedLabel,
    ...(strings.countLabels ? { countLabels: strings.countLabels } : {}),
  };
  if (pill.priorityStatus === 'needs-interaction') {
    const summary = running > 0
      ? strings.alsoRunningCount(running)
      : waiting > 1 ? strings.waitingCount(waiting) : '';
    return { ...base, status: 'attention', detail: strings.needsInput, summary };
  }
  if (pill.priorityStatus === 'running') {
    return { ...base, status: 'running', detail: strings.running, summary: running > 1 ? strings.runningCount(running) : '' };
  }
  if (pill.priorityStatus === 'completed' || pill.priorityStatus === 'error') {
    const detail = pill.priorityStatus === 'error' ? strings.error : strings.completed;
    return { ...base, status: 'completed', detail, summary: running > 0 ? strings.alsoRunningCount(running) : '' };
  }
  return null;
}

function alertFor(
  previous: AgentIslandLiveActivityState | null,
  next: AgentIslandLiveActivityState,
): { title: string; body: string } | undefined {
  const asksMore = next.attentionCount > (previous?.attentionCount ?? 0);
  const finishedMore = previous !== null && next.completedCount > previous.completedCount;
  if (!asksMore && !finishedMore) return undefined;
  if (finishedMore && next.status !== 'completed' && next.status !== 'attention') {
    return { title: next.title, body: next.completedLabel };
  }
  return { title: next.title, body: next.summary ? `${next.detail} · ${next.summary}` : next.detail };
}

interface NativeAgentActivity {
  apply(command: string): string;
}

interface NativeReply {
  ok?: boolean;
  result?: string;
  error?: string;
  enabled?: boolean;
}

export interface AgentIslandLiveActivityDeps {
  platform: NodeJS.Platform;
  darwinRelease: string;
  load: () => NativeAgentActivity | null;
  now: () => number;
  appName: string;
  hasVisibleWindow: () => boolean;
}

function defaultLoad(): NativeAgentActivity | null {
  const base = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  const addon = path.join(base, ADDON_RELATIVE_PATH);
  if (!fs.existsSync(addon)) return null;
  return requireNative(addon) as NativeAgentActivity;
}

function darwinAtLeast(release: string, [major, minor]: readonly [number, number]): boolean {
  const [releaseMajor = 0, releaseMinor = 0] = release.split('.').map((part) => Number.parseInt(part, 10) || 0);
  return releaseMajor > major || (releaseMajor === major && releaseMinor >= minor);
}

function sameState(a: AgentIslandLiveActivityState | null, b: AgentIslandLiveActivityState | null): boolean {
  if (a === null || b === null) return a === b;
  return a.status === b.status
    && a.runningCount === b.runningCount
    && a.attentionCount === b.attentionCount
    && a.attentionTotal === b.attentionTotal
    && a.taskUrl === b.taskUrl
    && a.title === b.title
    && a.detail === b.detail
    && a.summary === b.summary
    && a.completedCount === b.completedCount
    && a.completedLabel === b.completedLabel
    && a.countLabels?.attention === b.countLabels?.attention
    && a.countLabels?.inProgress === b.countLabels?.inProgress
    && a.countLabels?.pending === b.countLabels?.pending
    && a.countLabels?.unread === b.countLabels?.unread
    && a.companion?.hue === b.companion?.hue
    && a.companion?.glyph === b.companion?.glyph
    && a.companion?.glyphIsInitial === b.companion?.glyphIsInitial
    && a.companion?.imageJpeg === b.companion?.imageJpeg
    && a.mascot === b.mascot;
}

export class AgentIslandLiveActivity {
  private readonly deps: AgentIslandLiveActivityDeps;
  private native: NativeAgentActivity | null | undefined;
  private enabled = true;
  private suppressed = false;
  private desired: AgentIslandLiveActivityState | null = null;
  private applied: AgentIslandLiveActivityState | null | undefined;
  private active = false;
  private lastNativeAt = Number.NEGATIVE_INFINITY;
  private retryAfter = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private startBlocked = false;
  private systemAllowed = false;
  private systemCheckedAt = Number.NEGATIVE_INFINITY;

  constructor(deps: Partial<AgentIslandLiveActivityDeps> = {}) {
    this.deps = {
      platform: process.platform,
      darwinRelease: os.release(),
      load: defaultLoad,
      now: Date.now,
      appName: 'Cindy',
      hasVisibleWindow: () => BrowserWindow.getAllWindows().some((window) => window.isVisible() && !window.isMinimized()),
      ...deps,
    };
  }

  isSupported(): boolean {
    return this.loadNative() !== null;
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.schedule();
  }

  setSuppressed(suppressed: boolean): void {
    if (this.suppressed === suppressed) return;
    this.suppressed = suppressed;
    if (suppressed) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (this.loadNative() && (this.active || this.applied === undefined)) {
        this.flush();
      }
      return;
    }
    this.retryAfter = 0;
    this.schedule();
  }

  sync(state: AgentIslandLiveActivityState | null): void {
    if (sameState(this.desired, state)) return;
    this.desired = state;
    this.schedule();
  }

  ownsAlerts(): boolean {
    const native = this.loadNative();
    if (!native || !this.enabled || this.suppressed || this.startBlocked) return false;
    const now = this.deps.now();
    if (now - this.systemCheckedAt >= SYSTEM_STATUS_TTL_MS) {
      this.systemCheckedAt = now;
      try {
        const reply = JSON.parse(native.apply(JSON.stringify({ action: 'status' }))) as NativeReply;
        this.systemAllowed = reply.ok === true && reply.enabled === true;
      } catch (error) {
        log.warn('Live Activity status check failed', error);
        this.systemAllowed = false;
      }
    }
    return this.systemAllowed && (this.active || this.deps.hasVisibleWindow());
  }

  notifyWindowVisible(): void {
    if (this.active || this.suppressed || this.retryAfter === 0) return;
    this.retryAfter = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.schedule();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.native && (this.active || this.applied === undefined)) this.call({ action: 'end', wait: true });
    this.active = false;
  }

  private target(): AgentIslandLiveActivityState | null {
    return this.enabled && !this.suppressed ? this.desired : null;
  }

  private loadNative(): NativeAgentActivity | null {
    if (this.native !== undefined) return this.native;
    this.native = null;
    if (this.deps.platform !== 'darwin' || !darwinAtLeast(this.deps.darwinRelease, MIN_DARWIN_VERSION)) {
      return null;
    }
    try {
      this.native = this.deps.load();
    } catch (error) {
      log.warn('Live Activity addon failed to load', error);
    }
    return this.native;
  }

  private schedule(): void {
    if (this.timer) return;
    const native = this.loadNative();
    if (!native) return;
    const now = this.deps.now();
    const wait = Math.max(0, this.lastNativeAt + MIN_NATIVE_INTERVAL_MS - now, this.retryAfter - now);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
    this.timer.unref?.();
  }

  private flush(): void {
    const target = this.target();
    if (this.applied !== undefined && sameState(this.applied, target) && (target === null || this.active)) return;
    if (this.applied === undefined) {
      this.call({ action: 'end' });
      this.applied = null;
    }
    if (target === null) {
      if (this.active) {
        this.call({ action: 'end' });
        this.active = false;
      }
      this.applied = null;
      return;
    }
    const alert = this.active ? alertFor(this.applied ?? null, target) : undefined;
    const reply = this.call({ action: 'sync', appName: this.deps.appName, state: target, alert });
    if (reply?.ok) {
      if (reply.result === 'started') log.info('Live Activity started');
      this.active = true;
      this.applied = target;
      this.retryAfter = 0;
      this.startBlocked = false;
      return;
    }
    this.active = false;
    this.applied = null;
    this.startBlocked = !String(reply?.error ?? '').includes('visibility');
    this.retryAfter = this.deps.now() + START_RETRY_MS;
    log.info('Live Activity start deferred', { reason: reply?.error ?? 'unknown' });
    this.schedule();
  }

  private call(command: Record<string, unknown>): NativeReply | null {
    if (!this.native) return null;
    this.lastNativeAt = this.deps.now();
    try {
      return JSON.parse(this.native.apply(stringifyWellFormedJson(command))) as NativeReply;
    } catch (error) {
      log.warn('Live Activity native call failed', { action: command.action, error });
      return null;
    }
  }
}
