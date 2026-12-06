import {
  PROJECT_AUTO_ICON_CHANNEL,
  parseAutomaticProjectIcon,
  type AutomaticProjectIcon,
} from '@cindy/maker-shared/project-alias-sync';
import { isDeviceUnresponsiveRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { useEffect, useState } from 'react';
import { Folder } from 'lucide-react';
import {
  parseProjectSymbol,
  parseProjectLetters,
  defaultProjectLetters,
  defaultProjectColor,
  isProjectImage,
  isProjectImageDraft,
  PROJECT_ICON_IMAGE_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { projectSymbolIcon } from './projectSymbolIcons';
import type { CachedAutomaticProjectIcon } from '../../../../shared/deviceLinkIpc';

function cachedProjectIconApi() {
  const api = window.electronAPI;
  return api?.hostClientMode ? undefined : api?.localDb?.projectAliases;
}

export function ProjectIcon({
  value,
  projectKey,
  projectName,
  deviceId,
  automaticEnabled = true,
  size = 20,
}: {
  value: string | null;
  projectKey: string;
  projectName: string;
  automaticEnabled?: boolean;
  deviceId?: string | null;
  size?: number;
}) {
  const owner = getDataOwnerGeneration();
  const imageIdentity = JSON.stringify([
    owner,
    deviceId ?? null,
    projectKey,
    value,
  ]);
  const [failure, setFailure] = useState<{ identity: string; source: string; retry: boolean } | null>(null);
  const currentFailure = failure?.identity === imageIdentity ? failure : null;
  const retry = Boolean(currentFailure && (currentFailure.retry || isProjectImage(currentFailure.source)));
  const automatic = useAutomaticProjectIcon(
    projectKey,
    deviceId,
    value === null && automaticEnabled && !!projectKey,
    retry,
  );
  const [loaded, setLoaded] = useState<{ identity: string; retry: boolean; data: string | null } | null>(null);
  useEffect(() => {
    if (!isProjectImage(value)) return;
    let active = true;
    const owner = getDataOwnerGeneration();
    const cachedImageApi = cachedProjectIconApi()?.cachedIconImage;
    const read = sharedIconRequest(
      imageIdentity,
      () =>
        Promise.resolve(
          typeof cachedImageApi === 'function'
            ? cachedImageApi({
                deviceId: deviceId ?? null,
                projectKey,
                icon: value,
                fetch: true,
              })
            : deviceId
              ? window.electronAPI.deviceLink.invoke(
                  deviceId,
                  PROJECT_ICON_IMAGE_CHANNEL,
                  [{ projectKey }],
                  { background: true },
                )
              : window.electronAPI.localDb.projectAliases.iconImage({ projectKey }),
        ).then((data) => (typeof data === 'string' ? data : null)),
      typeof cachedImageApi === 'function'
        ? { successTtlMs: Infinity, failureTtlMs: FAILURE_TTL_MS }
        : undefined,
    );
    void read.promise
      .then((data) => {
        if (active && isDataOwnerGenerationCurrent(owner))
          setLoaded({ identity: imageIdentity, retry, data: typeof data === 'string' ? data : null });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [imageIdentity, retry]);
  const cachedImage = iconCache.get(imageIdentity)?.value;
  const source =
    value === null && !automatic.result?.candidate
      ? automatic.result?.image
      : isProjectImageDraft(value)
        ? value
        : loaded?.identity === imageIdentity && loaded.retry === retry
          ? loaded.data
          : !retry && typeof cachedImage === 'string' ? cachedImage : null;
  if (source && !(currentFailure?.source === source && currentFailure.retry === retry))
    return (
      <img
        src={source}
        alt=""
        width={size}
        height={size}
        className="shrink-0 rounded-[25%] object-cover"
        onError={() => {
          if (isProjectImage(source)) {
            const key = value === null ? JSON.stringify([owner, deviceId, projectKey]) : imageIdentity;
            const entry = iconCache.get(key);
            const cached = entry?.value;
            if (!entry?.pending && (typeof cached === 'string' ? cached : cached?.image) === source) {
              iconCache.delete(key);
            }
          }
          setFailure({ identity: imageIdentity, source, retry });
        }}
      />
    );
  if (value?.startsWith('symbol:')) {
    const symbol = parseProjectSymbol(value);
    const Icon = symbol ? projectSymbolIcon(symbol.name, symbol.color) : Folder;
    if (symbol?.color === 'white')
      return (
        <span
          className="inline-flex shrink-0 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--task-tag-white)] text-[var(--task-tag-white-check)]"
          style={{ width: size, height: size }}
        >
          <Icon size={size * 0.75} strokeWidth={1.6} />
        </span>
      );
    return (
      <Icon
        size={size}
        strokeWidth={1.6}
        style={
          symbol && symbol.color !== 'default'
            ? { color: `var(--task-tag-${symbol.color})` }
            : { color: 'var(--text-primary)' }
        }
      />
    );
  }
  const letters =
    parseProjectLetters(value) ??
    (!value || isProjectImage(value) || isProjectImageDraft(value)
      ? { text: defaultProjectLetters(projectName), color: defaultProjectColor(projectName) }
      : null);
  if (letters) {
    const white = letters.color === 'white';
    return (
      <span
        data-project-monogram
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[25%] ${white ? 'border border-[var(--border-default)] bg-[var(--task-tag-white)]' : '[--project-contrast:black] dark:[--project-contrast:white]'}`}
        style={{
          width: size,
          height: size,
          backgroundColor: white ? undefined : 'color-mix(in srgb, currentColor 14%, transparent)',
          color: white
            ? 'var(--task-tag-white-check)'
            : letters.color === 'default'
              ? 'var(--text-primary)'
              : `color-mix(in srgb, var(--task-tag-${letters.color}) 80%, var(--project-contrast))`,
        }}
        aria-hidden
      >
        <svg viewBox="0 0 32 32" className="size-full" focusable="false">
          <text
            x="16"
            y="16"
            dominantBaseline="central"
            textAnchor="middle"
            fill="currentColor"
            fontSize="16"
            fontWeight="600"
            textLength={Array.from(letters.text).length > 1 ? 22 : 12}
            lengthAdjust="spacingAndGlyphs"
          >
            {letters.text}
          </text>
        </svg>
      </span>
    );
  }
  if (value)
    return (
      <span
        className={`flex items-center justify-center ${size >= 32 ? 'text-28' : size >= 24 ? 'text-20' : 'text-15'}`}
        style={{ width: size, height: size }}
        aria-hidden
      >
        {value}
      </span>
    );
  return <Folder size={size} strokeWidth={1.6} color="var(--text-primary)" />;
}

// Shared by list and settings previews: one host request per account/device/project.
// Persistent disk cache (Main `projectIconCache`) handles cross-restart reuse; in-memory
// TTLs match Main/Host so scrolling, remounts and popovers do not re-hit IPC or Device-Link.
const FAILURE_TTL_MS = 60_000;
const AUTO_ICON_HIT_TTL_MS = 24 * 60 * 60_000;
const AUTO_ICON_MISS_TTL_MS = 60 * 60_000;

type IconValue = CachedAutomaticProjectIcon | string | null;
interface IconEntry {
  until: number;
  pending: boolean;
  value?: IconValue;
  promise: Promise<IconValue>;
  preview?: Promise<CachedAutomaticProjectIcon | null>;
}
interface IconCachePolicy {
  successTtlMs: number;
  emptyTtlMs?: number;
  failureTtlMs: number;
}
const iconCache = new Map<string, IconEntry>();

function parseCachedAutoIcon(value: CachedAutomaticProjectIcon | null): CachedAutomaticProjectIcon | null {
  const draft = parseAutomaticProjectIcon(value);
  if (draft) return { ...draft, cacheExpiresAt: value?.cacheExpiresAt };
  if (!value || typeof value !== 'object') return null;
  const v = value;
  return (v.image === null || isProjectImage(v.image) || isProjectImageDraft(v.image)) &&
    typeof v.source === 'string' &&
    v.source.length <= 2048 &&
    ['local', 'website', 'github', 'none'].includes(v.kind) &&
    typeof v.candidate === 'boolean'
    ? v
    : null;
}

export function __resetProjectIconCacheForTests(): void {
  iconCache.clear();
}

export function useAutomaticProjectIcon(
  projectKey: string,
  deviceId: string | null | undefined,
  enabled = true,
  retry = false,
) {
  const owner = getDataOwnerGeneration();
  const identity = JSON.stringify([owner, deviceId, projectKey]);
  const [state, setState] = useState<{
    identity: string;
    retry: boolean;
    result: AutomaticProjectIcon | null;
    loading: boolean;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const cachedAutoApi = cachedProjectIconApi()?.cachedAutoIcon;
    const request = { deviceId: deviceId ?? null, projectKey };
    const item = sharedIconRequest(
      identity,
      () => typeof cachedAutoApi === 'function'
        ? cachedAutoApi({ ...request, fetch: true }).then(parseCachedAutoIcon)
        : Promise.resolve(
            deviceId
              ? window.electronAPI.deviceLink.invoke(
                  deviceId,
                  PROJECT_AUTO_ICON_CHANNEL,
                  [{ projectKey }],
                  { background: true },
                )
              : window.electronAPI.localDb.projectAliases.autoIcon({ projectKey }),
          ).then(parseAutomaticProjectIcon),
      typeof cachedAutoApi === 'function'
        ? {
            successTtlMs: AUTO_ICON_HIT_TTL_MS,
            emptyTtlMs: AUTO_ICON_MISS_TTL_MS,
            failureTtlMs: FAILURE_TTL_MS,
          }
        : undefined,
      deviceId && typeof cachedAutoApi === 'function'
        ? () => cachedAutoApi({ ...request, fetch: false }).then(parseCachedAutoIcon)
        : undefined,
    );
    void item.preview?.then((result) => {
      if (!retry && result && live && isDataOwnerGenerationCurrent(owner))
        setState({ identity, retry, result, loading: false });
    });
    void item.promise.then((result) => {
      if (live && isDataOwnerGenerationCurrent(owner))
        setState({ identity, retry, result: typeof result === 'string' ? null : result, loading: false });
    });
    return () => {
      live = false;
    };
  }, [identity, enabled, retry]);
  const cached = enabled && !retry ? iconCache.get(identity)?.value : undefined;
  if (enabled && state?.identity === identity && state.retry === retry) return state;
  return { result: cached && typeof cached !== 'string' ? cached : null, loading: enabled && cached === undefined };
}

function sharedIconRequest(
  identity: string,
  read: () => Promise<AutomaticProjectIcon | string | null>,
  policy?: IconCachePolicy,
  probe?: () => Promise<CachedAutomaticProjectIcon | null>,
) {
  let item = iconCache.get(identity);
  if (!item || item.until < Date.now()) {
    const previous = item?.value;
    if (!item && iconCache.size >= 256) {
      const oldest = iconCache.keys().next();
      if (!oldest.done) iconCache.delete(oldest.value);
    }
    let failed = false;
    const preview = probe ? Promise.resolve().then(probe).catch(() => null) : undefined;
    const entry: IconEntry = {
      until: Infinity,
      pending: true,
      value: previous,
      preview,
      promise: Promise.resolve()
        .then(async () => {
          const cached = await preview;
          if (cached) {
            entry.value = cached;
            if (typeof cached.cacheExpiresAt === 'number' && cached.cacheExpiresAt > Date.now()) return cached;
          }
          return read();
        })
        .then((value) => {
          if (probe && !value) {
            failed = true;
            return entry.value ?? null;
          }
          entry.value = value;
          return value;
        })
        .catch((error: unknown) => {
          failed = true;
          entry.value = probe ? entry.value :
            isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)
              ? previous
              : null;
          return entry.value ?? null;
        })
        .finally(() => {
          entry.pending = false;
          entry.preview = undefined;
          if (!policy) {
            entry.until = Date.now() + FAILURE_TTL_MS;
            return;
          }
          if (failed) {
            entry.until = Date.now() + policy.failureTtlMs;
            return;
          }
          const value = entry.value;
          if (value && typeof value === 'object' && typeof value.cacheExpiresAt === 'number') {
            entry.until = value.cacheExpiresAt;
            return;
          }
          const hasImage =
            typeof value === 'string' ? value.length > 0 : Boolean(value && value.image);
          if (hasImage) {
            entry.until =
              policy.successTtlMs === Infinity ? Infinity : Date.now() + policy.successTtlMs;
          } else if (value && typeof value === 'object' && policy.emptyTtlMs !== undefined) {
            entry.until = Date.now() + policy.emptyTtlMs;
          } else {
            entry.until = Date.now() + policy.failureTtlMs;
          }
        }),
    };
    iconCache.set(identity, entry);
    return entry;
  }
  return item;
}
