import {
  clampAppearanceWindowZoom,
  normalizeAppearanceSettings,
  type AppearanceSettings,
} from '../shared/appearanceSettings.js';
import { throwIpcError } from './utils/ipcValidate.js';

export interface HostWindowZoomBinding {
  readonly connectionId: string | number;
  readonly ownerKey: string;
}

export type AuthoritativeAppearanceState =
  | {
      readonly status: 'ready';
      readonly disk: AppearanceSettings;
      readonly diskCustomizedKeys: readonly string[];
      readonly diskRevision: string;
      readonly hasThemeDefaults: boolean;
      readonly composed: AppearanceSettings;
    }
  | { readonly status: 'unreadable' };

export interface HostWindowZoomUpdateOptions {
  checkCaller?: () => void;
  checkDelivery?: () => void;
}

export interface HostWindowZoomPorts {
  checkAuthority(): void;
  readBinding(): HostWindowZoomBinding | null;
  readAuthoritative(): AuthoritativeAppearanceState;
  invoke(patch: { windowZoom: number }): Promise<unknown>;
  publish(settings: AppearanceSettings): void;
}

export interface HostAppearancePushGuard {
  canDeliver(): boolean;
  readBinding(): HostWindowZoomBinding | null;
  readAuthoritative(): AuthoritativeAppearanceState;
  readonly sourceBinding?: HostWindowZoomBinding | null;
}

export interface HostWindowZoomController {
  update(
    delta: number | null,
    ports: HostWindowZoomPorts,
    options?: HostWindowZoomUpdateOptions,
  ): Promise<AppearanceSettings>;
  deliverHostPush(
    rawValue: unknown,
    guard: HostAppearancePushGuard,
    deliver: (settings: AppearanceSettings) => void,
  ): boolean;
  reset(): void;
}

const ZOOM_EPSILON = 1e-6;
const MAX_DEFERRED_PUSHES = 32;

const SYNTHETIC_APPEARANCE_KEYS = new Set<string>([
  'customizedKeys',
  'customWallpaperUrl',
  'customWallpaperFallbackUrl',
  'singleWallpaperUrlDuringPlaylist',
]);

const DISK_PERSISTED_APPEARANCE_KEYS = [
  'density',
  'motion',
  'uiFamily',
  'codeFamily',
  'uiSize',
  'codeSize',
  'terminalFamily',
  'terminalSize',
  'windowZoom',
  'wallpaperId',
  'wallpaperOverlay',
  'wallpaperVisibility',
  'desktopVisibility',
  'wallpaperBlur',
  'wallpaperMotion',
  'hideDockOnClose',
  'appIcon',
  'uiFontResource',
  'codeFontResource',
  'terminalFontResource',
  'bodyFont',
  'bodyFontResource',
  'reading',
  'contentStyle',
  'uiFontTraits',
  'codeFontTraits',
  'themeColors',
] as const satisfies readonly (keyof AppearanceSettings)[];

function sameZoom(a: number, b: number): boolean {
  return Math.abs(a - b) <= ZOOM_EPSILON;
}

function sameBinding(
  a: HostWindowZoomBinding | null | undefined,
  b: HostWindowZoomBinding | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.connectionId === b.connectionId && a.ownerKey === b.ownerKey;
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function sameFieldValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= ZOOM_EPSILON;
  }
  return stableJson(a) === stableJson(b);
}

function normalizedCustomizedKeys(keys: readonly string[]): string[] {
  return [...new Set(keys.filter((key) => !SYNTHETIC_APPEARANCE_KEYS.has(key)))].sort();
}

export function matchesAuthoritativeAppearanceDisk(
  candidate: AppearanceSettings,
  auth: Extract<AuthoritativeAppearanceState, { status: 'ready' }>,
): boolean {
  if (!sameZoom(candidate.windowZoom, auth.composed.windowZoom)) {
    return false;
  }
  const hasPlaylistOverride = auth.composed.singleWallpaperUrlDuringPlaylist !== undefined;
  const diskKeys = normalizedCustomizedKeys(auth.diskCustomizedKeys);
  for (const key of diskKeys) {
    if (key === 'wallpaperId' && hasPlaylistOverride) continue;
    const typedKey = key as keyof AppearanceSettings;
    if (!sameFieldValue(candidate[typedKey], auth.composed[typedKey])) {
      return false;
    }
  }
  if (!auth.hasThemeDefaults) {
    for (const key of DISK_PERSISTED_APPEARANCE_KEYS) {
      if (key === 'wallpaperId') {
        if (hasPlaylistOverride) continue;
        if (!sameFieldValue(candidate.wallpaperId, auth.composed.wallpaperId)) return false;
        continue;
      }
      if (!sameFieldValue(candidate[key], auth.disk[key])) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(candidate.customizedKeys)) {
    const candidateKeys = normalizedCustomizedKeys(candidate.customizedKeys);
    if (stableJson(candidateKeys) !== stableJson(diskKeys)) {
      return false;
    }
  }
  return true;
}

export function reconcileReplyWithAuthoritative(
  replySettings: AppearanceSettings,
  auth: Extract<AuthoritativeAppearanceState, { status: 'ready' }>,
): AppearanceSettings {
  if (matchesAuthoritativeAppearanceDisk(replySettings, auth)) {
    return replySettings;
  }
  return auth.composed;
}

interface LifecycleSession {
  readonly id: number;
  readonly binding: HostWindowZoomBinding;
  tail: Promise<void>;
  pendingUpdates: number;
  deferredPushes: AppearanceSettings[];
}

export function createHostWindowZoomController(): HostWindowZoomController {
  let nextSessionId = 0;
  let session: LifecycleSession | null = null;

  const ensureSession = (binding: HostWindowZoomBinding): LifecycleSession => {
    if (session && sameBinding(session.binding, binding)) {
      return session;
    }
    const created: LifecycleSession = {
      id: ++nextSessionId,
      binding,
      tail: Promise.resolve(),
      pendingUpdates: 0,
      deferredPushes: [],
    };
    session = created;
    return created;
  };

  return {
    reset() {
      session = null;
    },

    update(delta, ports, options) {
      if (delta !== null && (typeof delta !== 'number' || !Number.isFinite(delta))) {
        throwIpcError('INVALID_PARAMS', 'windowZoom delta must be a finite number or null');
      }
      options?.checkCaller?.();
      ports.checkAuthority();
      const originBinding = ports.readBinding();
      if (!originBinding) {
        throwIpcError('PRECONDITION_FAILED', 'Appearance authority unavailable');
      }
      const originSession = ensureSession(originBinding);
      originSession.pendingUpdates += 1;

      const execute = async (): Promise<AppearanceSettings> => {
        let publishedInTurn: AppearanceSettings | null = null;
        try {
          if (originSession !== session || !sameBinding(originBinding, ports.readBinding())) {
            throwIpcError('PRECONDITION_FAILED', 'Appearance lifecycle changed');
          }
          options?.checkCaller?.();
          ports.checkAuthority();
          const beforeAuth = ports.readAuthoritative();
          if (beforeAuth.status !== 'ready') {
            throwIpcError('INTERNAL', 'Unable to read appearance settings');
          }
          const nextZoom = clampAppearanceWindowZoom(
            delta === null ? 1 : beforeAuth.composed.windowZoom + delta,
          );
          const rawReply = await ports.invoke({ windowZoom: nextZoom });
          if (originSession !== session || !sameBinding(originBinding, ports.readBinding())) {
            throwIpcError('PRECONDITION_FAILED', 'Appearance lifecycle changed');
          }
          options?.checkDelivery?.();
          ports.checkAuthority();
          const afterAuth = ports.readAuthoritative();
          if (afterAuth.status !== 'ready') {
            throwIpcError('INTERNAL', 'Unable to read appearance settings');
          }
          const replySettings = normalizeAppearanceSettings(rawReply);
          const finalSettings = reconcileReplyWithAuthoritative(replySettings, afterAuth);
          publishedInTurn = finalSettings;
          ports.publish(finalSettings);
          return finalSettings;
        } finally {
          originSession.pendingUpdates = Math.max(0, originSession.pendingUpdates - 1);
          if (
            originSession.pendingUpdates === 0
            && originSession === session
            && originSession.deferredPushes.length > 0
          ) {
            const queued = originSession.deferredPushes.splice(0);
            try {
              if (sameBinding(originBinding, ports.readBinding())) {
                ports.checkAuthority();
                const drainAuth = ports.readAuthoritative();
                if (drainAuth.status === 'ready') {
                  let chosen: AppearanceSettings | null = null;
                  for (const item of queued) {
                    if (matchesAuthoritativeAppearanceDisk(item, drainAuth)) {
                      chosen = item;
                    }
                  }
                  if (
                    chosen
                    && (publishedInTurn === null || stableJson(chosen) !== stableJson(publishedInTurn))
                  ) {
                    ports.publish(chosen);
                  }
                }
              }
            } catch {
            }
          }
        }
      };

      const run = originSession.tail.then(execute, execute);
      originSession.tail = run.then(() => undefined, () => undefined);
      return run;
    },

    deliverHostPush(rawValue, guard, deliver) {
      if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
        return false;
      }
      if (!guard.canDeliver()) {
        return false;
      }
      const currentBinding = guard.readBinding();
      if (!currentBinding) {
        return false;
      }
      if (guard.sourceBinding !== undefined && !sameBinding(guard.sourceBinding, currentBinding)) {
        return false;
      }
      const activeSession = ensureSession(currentBinding);
      const candidate = normalizeAppearanceSettings(rawValue);
      if (activeSession.pendingUpdates > 0) {
        if (activeSession.deferredPushes.length >= MAX_DEFERRED_PUSHES) {
          activeSession.deferredPushes.shift();
        }
        activeSession.deferredPushes.push(candidate);
        return false;
      }
      const auth = guard.readAuthoritative();
      if (auth.status !== 'ready') {
        return false;
      }
      if (!matchesAuthoritativeAppearanceDisk(candidate, auth)) {
        return false;
      }
      deliver(candidate);
      return true;
    },
  };
}
