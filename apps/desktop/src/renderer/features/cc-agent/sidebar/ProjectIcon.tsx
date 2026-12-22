import {
  PROJECT_AUTO_ICON_CHANNEL,
  parseAutomaticProjectIcon,
  type AutomaticProjectIcon,
} from '@cindy/maker-shared/project-alias-sync';
import { isDeviceUnresponsiveRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { useEffect, useId, useState } from 'react';
import { Folder, Icon as LucideNodeIcon, type IconNode } from 'lucide-react';
import { isStrictBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import {
  parseProjectSymbol,
  parseProjectLetters,
  defaultProjectLetters,
  defaultProjectColor,
  isProjectImage,
  isProjectImageDraft,
  PROJECT_ICON_IMAGE_CHANNEL,
  isProjectIconGradient,
  projectIconGradientStopCount,
  PROJECT_ICON_SOFT_COLORS,
  PROJECT_ICON_UPLOAD_LIMIT,
} from '@cindy/maker-shared/project-alias-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { projectSymbolDrawing, projectSymbolPaintNode } from '@cindy/maker-shared/project-symbol-icons';
import { projectSymbolIcon } from './projectSymbolIcons';
import type { CachedAutomaticProjectIcon } from '../../../../shared/deviceLinkIpc';

function cachedProjectIconApi() {
  const api = window.electronAPI;
  return api?.hostClientMode ? undefined : api?.localDb?.projectAliases;
}

const MAX_PROJECT_ICON_BASE64_CHARS = Math.ceil(PROJECT_ICON_UPLOAD_LIMIT / 3) * 4;

function decodedBase64Bytes(payload: string): number {
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

function parseProjectIconImageSource(value: unknown): string | null {
  if (isProjectImage(value)) return value;
  if (typeof value !== 'string') return null;
  const parsed = parseBase64DataUrl(value, /^data:image\/(png|jpeg|webp);base64$/);
  if (
    !parsed
    || parsed.payload.length > MAX_PROJECT_ICON_BASE64_CHARS
    || !isStrictBase64Chars(parsed.payload)
    || decodedBase64Bytes(parsed.payload) > PROJECT_ICON_UPLOAD_LIMIT
  ) {
    return null;
  }
  return value;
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
  const gradientId = `project-icon-${useId().replace(/:/g, '')}`;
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
        ).then((data) => parseProjectIconImageSource(data)),
      typeof cachedImageApi === 'function',
    );
    void read.promise
      .then((data) => {
        if (active && isDataOwnerGenerationCurrent(owner))
          setLoaded({ identity: imageIdentity, retry, data: parseProjectIconImageSource(data) });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [imageIdentity, retry]);
  const cachedImage = iconCache.get(imageIdentity)?.value;
  const source = parseProjectIconImageSource(
    value === null && !automatic.result?.candidate
      ? automatic.result?.image
      : isProjectImageDraft(value)
        ? value
        : loaded?.identity === imageIdentity && loaded.retry === retry
          ? loaded.data
          : !retry && typeof cachedImage === 'string' ? cachedImage : null,
  );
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
    if (symbol && isProjectIconGradient(symbol.color)) {
      const count = projectIconGradientStopCount(symbol.color);
      const paint = `url(#${gradientId})`;
      const drawing = projectSymbolDrawing(symbol.name, symbol.color);
      return (
        <LucideNodeIcon
          iconNode={projectSymbolPaintNode(drawing.node, paint) as unknown as IconNode}
          size={size}
          strokeWidth={1.6}
          color={paint}
          fill={drawing.filled ? paint : 'none'}
        >
          <defs>
            <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="3" y1="3" x2="21" y2="21">
              {Array.from({ length: count }, (_, index) => (
                <stop key={index} offset={`${Math.round(index / (count - 1) * 100)}%`} stopColor={`var(--project-icon-${symbol.color}-${index})`} />
              ))}
            </linearGradient>
          </defs>
        </LucideNodeIcon>
      );
    }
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
            ? { color: PROJECT_ICON_SOFT_COLORS.some((item) => item === symbol.color) ? `var(--project-icon-soft-${symbol.color})` : `var(--task-tag-${symbol.color})` }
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
              : `color-mix(in srgb, var(--${PROJECT_ICON_SOFT_COLORS.some((item) => item === letters.color) ? 'project-icon-soft' : 'task-tag'}-${letters.color}) 80%, var(--project-contrast))`,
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

const FAILURE_TTL_MS = 60_000;
const MAX_CONCURRENT_AUTO_ICON_READS = 32;

type IconValue = CachedAutomaticProjectIcon | string | null;
interface IconEntry {
  until: number;
  pending: boolean;
  value?: IconValue;
  promise: Promise<IconValue>;
  preview?: Promise<CachedAutomaticProjectIcon | null>;
  subscribers: number;
  started?: boolean;
  aborted?: boolean;
  abortQueued?: () => void;
}
const iconCache = new Map<string, IconEntry>();

interface QueuedAutoIconRead {
  isActive: () => boolean;
  start: () => void;
  cancel: () => void;
}

let activeAutoIconReads = 0;
let autoIconReadGeneration = 0;
const autoIconReadQueue: QueuedAutoIconRead[] = [];

function pumpAutoIconReadQueue(): void {
  while (activeAutoIconReads < MAX_CONCURRENT_AUTO_ICON_READS && autoIconReadQueue.length > 0) {
    const next = autoIconReadQueue.shift()!;
    if (!next.isActive()) {
      next.cancel();
      continue;
    }
    activeAutoIconReads++;
    next.start();
  }
}

function enqueueAutoIconRead(
  read: () => Promise<IconValue>,
  isActive: () => boolean,
  onStart: () => void,
): { promise: Promise<IconValue>; abortQueued: () => void } {
  if (!isActive()) {
    return { promise: Promise.resolve(null), abortQueued: () => {} };
  }
  let settled = false;
  let started = false;
  let resolvePromise!: (value: IconValue) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<IconValue>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const runRead = () => {
    started = true;
    onStart();
    const generation = autoIconReadGeneration;
    Promise.resolve()
      .then(read)
      .then(
        (value) => {
          settled = true;
          resolvePromise(value);
        },
        (error: unknown) => {
          settled = true;
          rejectPromise(error);
        },
      )
      .finally(() => {
        if (generation === autoIconReadGeneration) {
          activeAutoIconReads = Math.max(0, activeAutoIconReads - 1);
          pumpAutoIconReadQueue();
        }
      });
  };

  if (activeAutoIconReads < MAX_CONCURRENT_AUTO_ICON_READS) {
    activeAutoIconReads++;
    runRead();
    return { promise, abortQueued: () => {} };
  }

  const task: QueuedAutoIconRead = {
    isActive,
    start: runRead,
    cancel: () => {
      if (settled || started) return;
      settled = true;
      resolvePromise(null);
    },
  };
  autoIconReadQueue.push(task);

  const abortQueued = () => {
    if (settled || started) return;
    const index = autoIconReadQueue.indexOf(task);
    if (index >= 0) autoIconReadQueue.splice(index, 1);
    task.cancel();
  };

  return { promise, abortQueued };
}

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
  autoIconReadGeneration++;
  activeAutoIconReads = 0;
  while (autoIconReadQueue.length > 0) {
    autoIconReadQueue.shift()!.cancel();
  }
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
      false,
      deviceId && typeof cachedAutoApi === 'function'
        ? () => cachedAutoApi({ ...request, fetch: false }).then(parseCachedAutoIcon)
        : undefined,
      {
        queueAutoRead: true,
        canStart: () => isDataOwnerGenerationCurrent(owner),
      },
    );
    item.subscribers++;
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
      item.subscribers = Math.max(0, item.subscribers - 1);
      if (item.subscribers === 0 && item.pending && !item.started) {
        item.aborted = true;
        item.abortQueued?.();
        if (iconCache.get(identity) === item) {
          iconCache.delete(identity);
        }
      }
    };
  }, [identity, enabled, retry]);
  const cached = enabled && !retry ? iconCache.get(identity)?.value : undefined;
  if (enabled && state?.identity === identity && state.retry === retry) return state;
  return { result: cached && typeof cached !== 'string' ? cached : null, loading: enabled && cached === undefined };
}

function sharedIconRequest(
  identity: string,
  read: () => Promise<AutomaticProjectIcon | string | null>,
  keepManualImage = false,
  probe?: () => Promise<CachedAutomaticProjectIcon | null>,
  options?: { queueAutoRead?: boolean; canStart?: () => boolean },
) {
  const item = iconCache.get(identity);
  if (!item || item.until <= Date.now()) {
    const previous = item?.value;
    if (!item && iconCache.size >= 256) {
      for (const [candidateKey, candidate] of iconCache) {
        if (!candidate.pending && candidate.subscribers === 0) {
          iconCache.delete(candidateKey);
          if (iconCache.size < 256) break;
        }
      }
    }
    let failed = false;
    const queueAutoRead = Boolean(options?.queueAutoRead);
    const preview = probe ? Promise.resolve().then(probe).catch(() => null) : undefined;
    const entry: IconEntry = {
      until: Infinity,
      pending: true,
      value: previous,
      preview,
      subscribers: 0,
      promise: Promise.resolve()
        .then(async () => {
          const cached = await preview;
          if (entry.aborted || (queueAutoRead && entry.subscribers <= 0)) {
            entry.aborted = true;
            return entry.value ?? null;
          }
          if (cached) {
            entry.value = cached;
            if (typeof cached.cacheExpiresAt === 'number' && cached.cacheExpiresAt > Date.now()) return cached;
          }
          if (queueAutoRead) {
            const queued = enqueueAutoIconRead(
              read,
              () => !entry.aborted && entry.subscribers > 0 && (options?.canStart ? options.canStart() : true),
              () => {
                entry.started = true;
              },
            );
            entry.abortQueued = queued.abortQueued;
            return queued.promise;
          }
          return read();
        })
        .then((value) => {
          if (entry.aborted) return entry.value ?? null;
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
          entry.abortQueued = undefined;
          if (entry.aborted) return;
          const value = entry.value;
          const finishedAt = Date.now();
          const expiresAt = value && typeof value === 'object' ? value.cacheExpiresAt : undefined;
          entry.until = !failed && typeof expiresAt === 'number' && expiresAt > finishedAt
            ? expiresAt
            : !failed && keepManualImage && typeof value === 'string' && value
              ? Infinity
              : finishedAt + FAILURE_TTL_MS;
        }),
    };
    iconCache.set(identity, entry);
    return entry;
  }
  return item;
}
