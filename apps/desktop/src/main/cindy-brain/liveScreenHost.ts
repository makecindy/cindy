import {
  LIVE_SCREEN_BUTTON_ICONS,
  LIVE_SCREEN_BUTTON_ID,
  LIVE_SCREEN_ID,
  LIVE_SCREEN_MAX_TOUCHES,
  LIVE_SCREEN_PLATFORMS,
  type LiveScreenButton,
  type LiveScreenPlatform,
  type RemoteLiveScreen,
} from '@cindy/device-link';
import {
  ghostInstallApprovalToken,
  type GhostPipeNodeResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import {
  installedGhostStoragePart,
  installedGhostLogicalIdentity,
  pluginStoragePart,
} from '../../shared/pluginIdentity.js';

export type LiveScreenEvent =
  | {
      kind: 'touch';
      touches: { id: number; x: number; y: number; phase: string }[];
      edge?: string;
    }
  | { kind: 'press'; button: string }
  | { kind: 'text'; text: string }
  | { kind: 'key'; code: string; modifiers?: string[] }
  | { kind: 'release' };

export interface LiveScreenDescriptor {
  platform: LiveScreenPlatform;
  width: number;
  height: number;
  cornerRadius: number;
  maxTouches: number;
  keyboard: boolean;
  buttons: LiveScreenButton[];
}

export interface LiveScreenOpened {
  url: string;
  screen: LiveScreenDescriptor;
}

export interface LiveScreenHostDeps {
  onDispatched?(plugin: string, ghost: InstalledGhost): void;
  plugins(): InstalledGhost[];
  request(
    instanceId: string,
    method: string,
    params: unknown,
    timeoutMs: number,
    options: { recordActivity: boolean; onDispatched?: (ghost: InstalledGhost) => void },
  ): Promise<GhostPipeNodeResult>;
  locale(): 'zh-CN' | 'en';
  now?: () => number;
  warn?: (message: string, meta: Record<string, unknown>) => void;
}

export class LiveScreenError extends Error {}

const LIST_TIMEOUT_MS = 5_000;
const OPEN_TIMEOUT_MS = 15_000;
const INPUT_TIMEOUT_MS = 10_000;
export const LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS = 30_000;
export const LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS = 300_000;
export const LIVE_SCREEN_LIST_TIMEOUT_SUSPEND_THRESHOLD = 3;
const MAX_SCREENS = 64;
const MAX_TASKS = 32;
const ICONS = new Set<string>(LIVE_SCREEN_BUTTON_ICONS);
const STATES = new Set(['running', 'starting', 'off']);
const TASK_ID = /^[A-Za-z0-9-]{1,64}$/;
const OPEN_ERRORS = new Set(['NOT_FOUND', 'NOT_RUNNING', 'DISABLED', 'UNSUPPORTED']);

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function isLiveScreenFrameUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const port = Number(url.port);
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      Number.isInteger(port) &&
      port > 1023 &&
      port <= 65535 &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function parseLiveScreenDescriptor(value: unknown): LiveScreenDescriptor | null {
  const v = record(value);
  if (!v || !LIVE_SCREEN_PLATFORMS.includes(v.platform as LiveScreenPlatform)) return null;
  const size = (n: unknown) =>
    Number.isInteger(n) && (n as number) >= 16 && (n as number) <= 16_384;
  if (!size(v.width) || !size(v.height)) return null;
  const radius =
    typeof v.cornerRadius === 'number' && Number.isFinite(v.cornerRadius)
      ? Math.min(0.5, Math.max(0, v.cornerRadius))
      : 0;
  const touches = Number.isInteger(v.maxTouches)
    ? Math.min(LIVE_SCREEN_MAX_TOUCHES, Math.max(0, v.maxTouches as number))
    : 0;
  const buttons: LiveScreenButton[] = [];
  for (const raw of Array.isArray(v.buttons) ? v.buttons.slice(0, 16) : []) {
    const button = record(raw);
    const id =
      typeof button?.id === 'string' && LIVE_SCREEN_BUTTON_ID.test(button.id) ? button.id : null;
    const label = text(button?.label, 64);
    if (!id || !label || !ICONS.has(button!.icon as string) || buttons.some((b) => b.id === id))
      continue;
    buttons.push({ id, icon: button!.icon as LiveScreenButton['icon'], label });
  }
  return {
    platform: v.platform as LiveScreenPlatform,
    width: v.width as number,
    height: v.height as number,
    cornerRadius: radius,
    maxTouches: touches,
    keyboard: v.keyboard === true,
    buttons,
  };
}

function parseScreens(plugin: InstalledGhost, value: unknown): RemoteLiveScreen[] {
  const list = record(value)?.screens;
  if (!Array.isArray(list)) return [];
  const pluginId = installedGhostStoragePart(plugin);
  const screens: RemoteLiveScreen[] = [];
  for (const raw of list.slice(0, MAX_SCREENS)) {
    const v = record(raw);
    const id = typeof v?.id === 'string' && LIVE_SCREEN_ID.test(v.id) ? v.id : null;
    const name = text(v?.name, 128);
    if (!v || !id || !name || !LIVE_SCREEN_PLATFORMS.includes(v.platform as LiveScreenPlatform))
      continue;
    if (!STATES.has(v.state as string) || screens.some((screen) => screen.id === id)) continue;
    const taskIds = Array.isArray(v.taskIds)
      ? [
          ...new Set(
            v.taskIds.filter(
              (task): task is string => typeof task === 'string' && TASK_ID.test(task),
            ),
          ),
        ].slice(0, MAX_TASKS)
      : [];
    screens.push({
      plugin: pluginId,
      pluginIdentity: pluginStoragePart(installedGhostLogicalIdentity(plugin)),
      pluginName: plugin.manifest.name,
      id,
      name,
      platform: v.platform as LiveScreenPlatform,
      state: v.state as RemoteLiveScreen['state'],
      taskIds,
    });
  }
  return screens;
}

interface InFlightList {
  fingerprint: string;
  discardResult: boolean;
  skipBackoff: boolean;
  promise: Promise<RemoteLiveScreen[]>;
}

interface ListBackoffState {
  fingerprint: string;
  failures: number;
  consecutiveTimeouts: number;
  failedAt: number;
  retryAt: number;
  suspended: boolean;
}

function providerFingerprint(ghost: InstalledGhost): string {
  return [
    pluginStoragePart(installedGhostLogicalIdentity(ghost)),
    ghost.dir,
    ghost.manifest.version ?? '',
    ghostInstallApprovalToken(ghost.approval),
  ].join('\0');
}

export class LiveScreenHost {
  private readonly screenChanges = new Map<string, Map<string, Promise<unknown>>>();
  private readonly openScreens = new Map<string, Set<string>>();
  private readonly inFlightLists = new Map<string, InFlightList>();
  private readonly listBackoffs = new Map<string, ListBackoffState>();
  private readonly now: () => number;

  constructor(private readonly deps: LiveScreenHostDeps) {
    this.now = deps.now ?? Date.now;
  }

  hasActiveScreenFor(plugin: string): boolean {
    return (this.openScreens.get(plugin)?.size ?? 0) > 0;
  }

  clearPlugin(plugin: string, options?: { preserveListBackoff?: boolean }): void {
    this.screenChanges.delete(plugin);
    this.openScreens.delete(plugin);
    const inFlight = this.inFlightLists.get(plugin);
    if (inFlight) {
      inFlight.discardResult = true;
      this.inFlightLists.delete(plugin);
    }
    if (!options?.preserveListBackoff) {
      this.listBackoffs.delete(plugin);
    }
  }

  resetListBackoff(plugin: string): void {
    this.listBackoffs.delete(plugin);
    const inFlight = this.inFlightLists.get(plugin);
    if (inFlight) inFlight.skipBackoff = true;
  }

  clearAll(): void {
    this.screenChanges.clear();
    this.openScreens.clear();
    for (const inFlight of this.inFlightLists.values()) {
      inFlight.discardResult = true;
    }
    this.inFlightLists.clear();
    this.listBackoffs.clear();
  }

  private providers(): InstalledGhost[] {
    return this.deps
      .plugins()
      .filter(
        (ghost) =>
          ghost.enabled && ghost.manifest.liveScreen === true && Boolean(ghost.manifest.node),
      );
  }

  private provider(plugin: string): InstalledGhost {
    const ghost = this.providers().find((item) => installedGhostStoragePart(item) === plugin);
    if (!ghost) throw new LiveScreenError('DESKTOP_SCREEN_UNAVAILABLE');
    return ghost;
  }

  private currentProviderFingerprint(plugin: string): string | null {
    const ghost = this.providers().find((item) => installedGhostStoragePart(item) === plugin);
    return ghost ? providerFingerprint(ghost) : null;
  }

  private recordListFailure(plugin: string, fingerprint: string, error: unknown): void {
    if (this.currentProviderFingerprint(plugin) !== fingerprint) return;
    const errorCode =
      error instanceof Error && error.message ? error.message : 'DESKTOP_SCREEN_FAILED';
    const isTimeout = errorCode === 'DESKTOP_SCREEN_TIMEOUT';
    const previous = this.listBackoffs.get(plugin);
    const prev = previous && previous.fingerprint === fingerprint ? previous : null;
    const failures = (prev?.failures ?? 0) + 1;
    const consecutiveTimeouts = isTimeout ? (prev?.consecutiveTimeouts ?? 0) + 1 : 0;
    const suspended = consecutiveTimeouts >= LIVE_SCREEN_LIST_TIMEOUT_SUSPEND_THRESHOLD;
    const failedAt = this.now();
    const backoffMs = suspended
      ? null
      : Math.min(
          LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1),
          LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS,
        );
    this.listBackoffs.set(plugin, {
      fingerprint,
      failures,
      consecutiveTimeouts,
      failedAt,
      retryAt: suspended ? Number.POSITIVE_INFINITY : failedAt + backoffMs!,
      suspended,
    });
    if (suspended) {
      this.deps.warn?.('liveScreen.list suspended after repeated timeouts', {
        plugin,
        errorCode,
        failures,
        consecutiveTimeouts,
      });
    } else {
      this.deps.warn?.('liveScreen.list failed; backing off plugin', {
        plugin,
        errorCode,
        failures,
        consecutiveTimeouts,
        backoffMs,
      });
    }
  }

  private listProvider(
    ghost: InstalledGhost,
    options?: { bypassBackoff?: boolean },
  ): Promise<RemoteLiveScreen[]> {
    const plugin = installedGhostStoragePart(ghost);
    const logical = pluginStoragePart(installedGhostLogicalIdentity(ghost));
    const fingerprint = providerFingerprint(ghost);
    const currentNow = this.now();

    const backoff = this.listBackoffs.get(plugin);
    if (backoff) {
      if (backoff.fingerprint !== fingerprint) {
        this.listBackoffs.delete(plugin);
      } else if (
        !options?.bypassBackoff &&
        (backoff.suspended || (currentNow >= backoff.failedAt && currentNow < backoff.retryAt))
      ) {
        return Promise.resolve([]);
      }
    }

    const existing = this.inFlightLists.get(plugin);
    if (existing && !existing.discardResult && existing.fingerprint === fingerprint) {
      return existing.promise;
    }
    if (existing) existing.discardResult = true;

    const entry: InFlightList = {
      fingerprint,
      discardResult: false,
      skipBackoff: false,
      promise: Promise.resolve([]),
    };
    entry.promise = (async () => {
      try {
        const raw = await this.call(plugin, 'liveScreen.list', {}, LIST_TIMEOUT_MS, logical);
        if (entry.discardResult) return [];
        if (this.currentProviderFingerprint(plugin) === fingerprint) {
          this.listBackoffs.delete(plugin);
        }
        return parseScreens(ghost, raw);
      } catch (error) {
        if (!entry.discardResult && !entry.skipBackoff) {
          this.recordListFailure(plugin, fingerprint, error);
        }
        return [];
      } finally {
        if (this.inFlightLists.get(plugin) === entry) {
          this.inFlightLists.delete(plugin);
        }
      }
    })();

    this.inFlightLists.set(plugin, entry);
    return entry.promise;
  }

  private async call(
    plugin: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    identity?: string,
    recordActivity = false,
  ): Promise<Record<string, unknown>> {
    const ghost = this.provider(plugin);
    const logical = pluginStoragePart(installedGhostLogicalIdentity(ghost));
    if (identity !== undefined && identity !== logical)
      throw new LiveScreenError('DESKTOP_SCREEN_UNAVAILABLE');
    const reply = await this.deps.request(
      installedGhostStoragePart(ghost),
      method,
      { ...params, _locale: this.deps.locale() },
      timeoutMs,
      recordActivity && this.deps.onDispatched
        ? { recordActivity, onDispatched: current => this.deps.onDispatched?.(plugin, current) }
        : { recordActivity },
    );
    if (pluginStoragePart(installedGhostLogicalIdentity(this.provider(plugin))) !== logical)
      throw new LiveScreenError('DESKTOP_SCREEN_UNAVAILABLE');
    if (!reply.ok)
      throw new LiveScreenError(
        reply.errorCode === 'TIMEOUT' ? 'DESKTOP_SCREEN_TIMEOUT' : 'DESKTOP_SCREEN_UNAVAILABLE',
      );
    const result = record(reply.result);
    if (!result || result.ok !== true) {
      const code =
        typeof result?.errorCode === 'string' && OPEN_ERRORS.has(result.errorCode)
          ? `DESKTOP_SCREEN_${result.errorCode}`
          : 'DESKTOP_SCREEN_FAILED';
      throw new LiveScreenError(code);
    }
    return result;
  }

  async list(options?: { bypassBackoffFor?: string }): Promise<RemoteLiveScreen[]> {
    const providers = this.providers();
    const activePlugins = new Set(providers.map((ghost) => installedGhostStoragePart(ghost)));
    for (const plugin of [...this.listBackoffs.keys()]) {
      if (!activePlugins.has(plugin)) this.listBackoffs.delete(plugin);
    }
    const bypassPlugin = options?.bypassBackoffFor;
    const targets =
      bypassPlugin !== undefined
        ? providers.filter((ghost) => installedGhostStoragePart(ghost) === bypassPlugin)
        : providers;
    const results = await Promise.all(
      targets.map((ghost) =>
        this.listProvider(ghost, {
          bypassBackoff: bypassPlugin === installedGhostStoragePart(ghost),
        }),
      ),
    );
    return results.flat().slice(0, MAX_SCREENS);
  }

  private async boundedChange<T>(request: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LiveScreenError('DESKTOP_SCREEN_TIMEOUT')), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([request, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async changeScreen<T>(
    plugin: string,
    id: string,
    change: (current: () => boolean) => Promise<T>,
  ): Promise<T> {
    const screens = this.screenChanges.get(plugin) ?? new Map<string, Promise<unknown>>();
    this.screenChanges.set(plugin, screens);
    const current = () => this.screenChanges.get(plugin) === screens;
    const previous = screens.get(id);
    const run = () => {
      if (!current()) throw new LiveScreenError('DESKTOP_SCREEN_UNAVAILABLE');
      return change(current);
    };
    const pending = previous ? previous.then(run, run) : run();
    screens.set(id, pending);
    try {
      return await pending;
    } finally {
      if (screens.get(id) === pending) screens.delete(id);
      if (current() && screens.size === 0) this.screenChanges.delete(plugin);
    }
  }

  open(
    plugin: string,
    id: string,
    identity?: string,
    options?: { reconnect: boolean },
  ): Promise<LiveScreenOpened> {
    return this.changeScreen(plugin, id, async (current) => {
      const interactive = !options?.reconnect;
      const result = await this.boundedChange(
        this.call(plugin, 'liveScreen.open', { id }, OPEN_TIMEOUT_MS, identity, interactive),
        OPEN_TIMEOUT_MS,
      );
      if (!current()) throw new LiveScreenError('DESKTOP_SCREEN_UNAVAILABLE');
      const screen = parseLiveScreenDescriptor(result.screen);
      if (!isLiveScreenFrameUrl(result.url) || !screen)
        throw new LiveScreenError('DESKTOP_SCREEN_FAILED');
      if (interactive) this.resetListBackoff(plugin);
      const active = this.openScreens.get(plugin) ?? new Set<string>();
      active.add(id);
      this.openScreens.set(plugin, active);
      return { url: result.url, screen };
    });
  }

  async input(
    plugin: string,
    id: string,
    events: LiveScreenEvent[],
    identity?: string,
  ): Promise<void> {
    const interactive = events.some((event) => event.kind !== 'release');
    await this.call(
      plugin, 'liveScreen.input', { id, events }, INPUT_TIMEOUT_MS, identity, interactive,
    );
  }

  async control(
    plugin: string,
    id: string,
    options: { fps?: number; keyframe?: boolean },
    identity?: string,
  ): Promise<void> {
    await this.call(plugin, 'liveScreen.control', { id, ...options }, INPUT_TIMEOUT_MS, identity);
  }

  close(plugin: string, id: string, identity?: string): Promise<void> {
    return this.changeScreen(plugin, id, async (current) => {
      try {
        await this.boundedChange(
          this.call(plugin, 'liveScreen.close', { id }, INPUT_TIMEOUT_MS, identity),
          INPUT_TIMEOUT_MS,
        );
      } finally {
        const active = this.openScreens.get(plugin);
        if (current() && active) {
          active.delete(id);
          if (active.size === 0) this.openScreens.delete(plugin);
        }
      }
    });
  }
}
