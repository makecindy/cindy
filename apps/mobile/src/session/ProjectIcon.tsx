import {
  PROJECT_AUTO_ICON_CHANNEL,
  parseAutomaticProjectIcon,
  type AutomaticProjectIcon,
} from "@cindy/maker-shared/project-alias-sync";
import { useEffect, useId, useState } from "react";
import { Defs, LinearGradient, Stop } from "react-native-svg";
import { Image, View } from "react-native";
import { Folder, Icon as LucideNodeIcon, type IconNode } from "lucide-react-native";
import { projectSymbolDrawing, projectSymbolPaintNode } from "@cindy/maker-shared";
import {
  parseProjectSymbol,
  parseProjectLetters,
  defaultProjectLetters,
  defaultProjectColor,
  projectIconInk,
  type ProjectIconColor,
  type ProjectIconGradientColor,
  isProjectImage,
  isProjectImageDraft,
  PROJECT_ICON_IMAGE_CHANNEL,
  isProjectIconGradient,
} from "@cindy/maker-shared/project-alias-sync";
import { useDeviceLinkActions } from "@/device-link/useDeviceLinkActions";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from "@/auth/authOwnerGeneration";
import { Text } from "@/components/AppText";
import {
  useTheme,
  typeScale,
  lineHeight,
  type ThemeColors,
  radius,
  fontWeight,
  iconStroke,
} from "@/theme";
import { projectIconGradientStops } from "@/theme/tokens";
import {
  matchesManualProjectIconHash,
  MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS,
  MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS,
} from "./projectIconDiskCache";
import {
  evictMobileProjectIconDiskCacheForDevice,
  openMobileProjectIconDiskCache,
  registerProjectIconDeviceEvictor,
} from "./projectIconDiskCacheExpo";
import { projectSymbolIcon } from "./projectSymbolIcons";

const PROJECT_IMAGE_SHA_RE = /^cindy-media:\/\/blobs\/([a-f0-9]{64})\.png$/;
const MOBILE_AUTOMATIC_PROJECT_ICON_OPTIONS = { format: "webp", maxSize: 96 } as const;
const ICON_CACHE_FAILURE_TTL_MS = 60_000;
const ICON_CACHE_MAX_ENTRIES = 256;
const MAX_CONCURRENT_AUTO_ICON_PER_DEVICE = 2;

interface DeviceAutoIconSlotQueue {
  active: number;
  waiters: Array<() => void>;
}

const autoIconDeviceQueues = new Map<string, DeviceAutoIconSlotQueue>();

async function runWithAutoIconDeviceSlot<T>(
  deviceId: string,
  task: () => Promise<T>,
): Promise<T> {
  let queue = autoIconDeviceQueues.get(deviceId);
  if (!queue) {
    queue = { active: 0, waiters: [] };
    autoIconDeviceQueues.set(deviceId, queue);
  }
  if (queue.active >= MAX_CONCURRENT_AUTO_ICON_PER_DEVICE) {
    await new Promise<void>((resolve) => {
      queue!.waiters.push(resolve);
    });
  }
  queue.active += 1;
  try {
    return await task();
  } finally {
    queue.active = Math.max(0, queue.active - 1);
    const next = queue.waiters.shift();
    if (next) {
      next();
    } else if (queue.active === 0 && autoIconDeviceQueues.get(deviceId) === queue) {
      autoIconDeviceQueues.delete(deviceId);
    }
  }
}

interface ManualMemoryEntry {
  deviceId: string;
  until: number;
  uri: string | null;
  promise?: Promise<string | null>;
}

interface AutoMemoryEntry {
  deviceId: string;
  until: number;
  value?: AutomaticProjectIcon | null;
  promise?: Promise<AutomaticProjectIcon | null>;
}

const manualCache = new Map<string, ManualMemoryEntry>();
const autoCache = new Map<string, AutoMemoryEntry>();
const deviceEvictGenerations = new Map<string, number>();
const autoIconListeners = new Set<() => void>();
let autoIconVersion = 0;

function hasDisplayableAutoIcon(value: AutomaticProjectIcon | null | undefined): boolean {
  return Boolean(value && !value.candidate && value.image);
}

function notifyAutoIconListeners(): void {
  autoIconVersion += 1;
  autoIconListeners.forEach((listener) => listener());
}

function setAutoEntryValue(entry: AutoMemoryEntry, nextValue: AutomaticProjectIcon | null): void {
  const previous = entry.value;
  entry.value = nextValue;
  const prevVisible = hasDisplayableAutoIcon(previous);
  const nextVisible = hasDisplayableAutoIcon(nextValue);
  if (prevVisible !== nextVisible || (nextVisible && previous?.image !== nextValue?.image)) {
    notifyAutoIconListeners();
  }
}

export function subscribeAutomaticProjectIconCache(listener: () => void): () => void {
  autoIconListeners.add(listener);
  return () => {
    autoIconListeners.delete(listener);
  };
}

export function getAutomaticProjectIconCacheVersion(): number {
  return autoIconVersion;
}

function trimMap<K, V>(map: Map<K, V>): void {
  while (map.size >= ICON_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

subscribeMobileAuthOwner(() => {
  clearProjectIconCache();
});

export function clearProjectIconCache(): void {
  const hadAuto = autoCache.size > 0;
  manualCache.clear();
  autoCache.clear();
  deviceEvictGenerations.clear();
  if (hadAuto) notifyAutoIconListeners();
}

function clearProjectIconMemoryForDevice(deviceId: string): void {
  deviceEvictGenerations.set(deviceId, (deviceEvictGenerations.get(deviceId) ?? 0) + 1);
  for (const [key, entry] of manualCache.entries()) {
    if (entry.deviceId === deviceId) manualCache.delete(key);
  }
  let removedAuto = false;
  for (const [key, entry] of autoCache.entries()) {
    if (entry.deviceId === deviceId) {
      autoCache.delete(key);
      removedAuto = true;
    }
  }
  if (removedAuto) notifyAutoIconListeners();
}

registerProjectIconDeviceEvictor(clearProjectIconMemoryForDevice);

export function evictProjectIconsForDevice(deviceId: string): void {
  const trimmed = deviceId.trim();
  if (!trimmed) return;
  clearProjectIconMemoryForDevice(trimmed);
  void evictMobileProjectIconDiskCacheForDevice(trimmed);
}

function extractProjectImageSha(value: string | null): string | null {
  if (!isProjectImage(value)) return null;
  return PROJECT_IMAGE_SHA_RE.exec(value)?.[1] ?? null;
}

function resolveManualIcon(
  identity: string,
  owner: ReturnType<typeof getMobileAuthOwner>,
  deviceId: string,
  blobSha256: string,
  readRemote: () => Promise<string | null>,
): Promise<string | null> {
  const now = Date.now();
  const existing = manualCache.get(identity);
  if (existing) {
    if (existing.promise) return existing.promise;
    if (existing.uri !== null || existing.until > now) {
      return Promise.resolve(existing.uri);
    }
  }
  if (!existing) trimMap(manualCache);
  const deviceGen = deviceEvictGenerations.get(deviceId) ?? 0;
  const isStillValid = () =>
    isMobileAuthOwnerCurrent(owner) &&
    (deviceEvictGenerations.get(deviceId) ?? 0) === deviceGen;

  const entry: ManualMemoryEntry = {
    deviceId,
    until: now + ICON_CACHE_FAILURE_TTL_MS,
    uri: existing?.uri ?? null,
  };
  const task = (async (): Promise<string | null> => {
    const disk = await openMobileProjectIconDiskCache(owner).catch(() => null);
    if (!isStillValid()) return null;
    if (disk) {
      const hit = await disk.lookupManual(deviceId, blobSha256).catch(() => null);
      if (!isStillValid()) return null;
      if (hit) {
        entry.uri = hit;
        entry.until = Infinity;
        return hit;
      }
    }
    const raw = await readRemote().catch(() => null);
    if (!isStillValid()) return null;
    if (typeof raw === "string" && matchesManualProjectIconHash(raw, blobSha256)) {
      const persisted = disk
        ? await disk.storeManual(deviceId, blobSha256, raw).catch(() => null)
        : null;
      if (!isStillValid()) return null;
      const finalUri = persisted ?? raw;
      entry.uri = finalUri;
      entry.until = Infinity;
      return finalUri;
    }
    entry.until = Date.now() + ICON_CACHE_FAILURE_TTL_MS;
    return null;
  })().finally(() => {
    if (manualCache.get(identity) === entry) {
      entry.promise = undefined;
    }
  });
  entry.promise = task;
  manualCache.set(identity, entry);
  return task;
}

function resolveAutoIcon(
  identity: string,
  owner: ReturnType<typeof getMobileAuthOwner>,
  deviceId: string,
  projectKey: string,
  readRemote: () => Promise<AutomaticProjectIcon | null>,
): Promise<AutomaticProjectIcon | null> {
  const now = Date.now();
  const existing = autoCache.get(identity);
  if (existing) {
    if (existing.promise) return existing.promise;
    if (existing.until > now && existing.value !== undefined) {
      return Promise.resolve(existing.value);
    }
  }
  if (!existing) trimMap(autoCache);
  const deviceGen = deviceEvictGenerations.get(deviceId) ?? 0;
  const isStillValid = () =>
    isMobileAuthOwnerCurrent(owner) &&
    (deviceEvictGenerations.get(deviceId) ?? 0) === deviceGen;

  const previous = existing?.value;
  const entry: AutoMemoryEntry = {
    deviceId,
    until: now + ICON_CACHE_FAILURE_TTL_MS,
    value: previous,
  };

  const fetchAndStore = async (
    disk: Awaited<ReturnType<typeof openMobileProjectIconDiskCache>>,
    fallback: AutomaticProjectIcon | null | undefined,
  ): Promise<AutomaticProjectIcon | null> => {
    const remote = await runWithAutoIconDeviceSlot(deviceId, () =>
      isStillValid() ? readRemote() : Promise.resolve(null),
    ).catch(() => null);
    if (!isStillValid()) return null;
    if (remote) {
      const persisted = disk
        ? await disk.storeAuto(deviceId, projectKey, remote).catch(() => remote)
        : remote;
      if (!isStillValid()) return null;
      setAutoEntryValue(entry, persisted);
      entry.until =
        Date.now() +
        (persisted.image
          ? MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS
          : MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS);
      return persisted;
    }
    setAutoEntryValue(entry, fallback ?? null);
    entry.until = Date.now() + ICON_CACHE_FAILURE_TTL_MS;
    return entry.value ?? null;
  };

  const task = (async (): Promise<AutomaticProjectIcon | null> => {
    const disk = await openMobileProjectIconDiskCache(owner).catch(() => null);
    if (!isStillValid()) return null;
    if (disk && previous === undefined) {
      const hit = await disk.lookupAuto(deviceId, projectKey).catch(() => null);
      if (!isStillValid()) return null;
      if (hit) {
        setAutoEntryValue(entry, hit.result);
        if (hit.fresh) {
          entry.until = hit.expiresAt;
          return hit.result;
        }
        const refreshTask = fetchAndStore(disk, hit.result)
          .finally(() => {
            if (autoCache.get(identity) === entry && entry.promise === refreshTask) {
              entry.promise = undefined;
            }
          });
        entry.promise = refreshTask;
        return hit.result;
      }
    }
    return fetchAndStore(disk, previous);
  })().finally(() => {
    if (autoCache.get(identity) === entry && entry.promise === task) {
      entry.promise = undefined;
    }
  });
  entry.promise = task;
  autoCache.set(identity, entry);
  return task;
}

export function ProjectIcon({
  value,
  projectKey,
  projectName,
  deviceId,
  automaticEnabled = true,
  size = 24,
}: {
  value: string | null;
  projectKey: string;
  projectName: string;
  deviceId?: string | null;
  automaticEnabled?: boolean;
  size?: number;
}) {
  const gradientId = `project-icon-${useId().replace(/:/g, '')}`;
  const { invoke } = useDeviceLinkActions();
  const { colors, mode } = useTheme();
  const owner = getMobileAuthOwner();
  const blobSha = extractProjectImageSha(value);
  const imageIdentity = JSON.stringify([
    owner,
    deviceId ?? null,
    projectKey,
    value,
  ]);
  const [failure, setFailure] = useState<{ identity: string; source: string; retry: boolean } | null>(null);
  const currentFailure = failure?.identity === imageIdentity ? failure : null;
  const retry = Boolean(currentFailure && (currentFailure.retry || currentFailure.source.startsWith("file://")));
  const automatic = useAutomaticProjectIcon(
    projectKey,
    deviceId,
    value === null && automaticEnabled && !!projectKey,
    retry,
  );
  const [loaded, setLoaded] = useState<{
    identity: string;
    retry: boolean;
    data: string | null;
  } | null>(null);
  useEffect(() => {
    if (!blobSha || !deviceId) return;
    let active = true;
    const capturedOwner = getMobileAuthOwner();
    void resolveManualIcon(
      imageIdentity,
      capturedOwner,
      deviceId,
      blobSha,
      () =>
        invoke(deviceId, PROJECT_ICON_IMAGE_CHANNEL, [{ projectKey }]).then(
          (data) => (typeof data === "string" ? data : null),
        ),
    )
      .then((data) => {
        if (
          active &&
          isMobileAuthOwnerCurrent(capturedOwner)
        ) {
          setLoaded({ identity: imageIdentity, retry, data });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [blobSha, deviceId, imageIdentity, invoke, projectKey, retry]);
  const cachedManualUri = blobSha && !retry ? manualCache.get(imageIdentity)?.uri ?? null : null;
  const source =
    value === null && !automatic.result?.candidate
      ? automatic.result?.image
      : isProjectImageDraft(value)
        ? value
        : loaded?.identity === imageIdentity && loaded.retry === retry
          ? loaded.data
          : cachedManualUri;
  if (source && !(currentFailure?.source === source && currentFailure.retry === retry))
    return (
      <Image
        source={{ uri: source }}
        style={{
          width: size,
          height: size,
          borderRadius: size * 0.25,
          overflow: "hidden",
        }}
        onError={() => {
          if (blobSha && manualCache.get(imageIdentity)?.uri === source) {
            manualCache.delete(imageIdentity);
          }
          if (value === null && source.startsWith("file://")) {
            const key = JSON.stringify([owner, deviceId, projectKey]);
            const entry = autoCache.get(key);
            if (!entry?.promise && entry?.value?.image === source) {
              autoCache.delete(key);
              notifyAutoIconListeners();
            }
          }
          setFailure({ identity: imageIdentity, source, retry });
        }}
      />
    );
  const symbol = parseProjectSymbol(value);
  const letters =
    parseProjectLetters(value) ??
    (!value || isProjectImage(value) || isProjectImageDraft(value)
      ? {
          text: defaultProjectLetters(projectName),
          color: defaultProjectColor(projectName),
        }
      : null);
  if (letters) {
    const white = letters.color === "white";
    const ink =
      letters.color === "default"
        ? colors.textPrimary
        : projectIconInk(
            projectIconColor(colors, letters.color),
            mode === "dark",
          );
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size * 0.25,
          backgroundColor: white ? colors.taskTagWhite : `${ink}24`,
          ...(white ? { borderWidth: 1, borderColor: colors.border } : {}),
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        }}
      >
        <Text
          numberOfLines={1}
          allowFontScaling={false}
          adjustsFontSizeToFit
          style={{
            color: white ? colors.taskTagWhiteCheck : ink,
            textAlign: "center",
            fontWeight: fontWeight.semibold,
            fontSize: size >= 32 ? typeScale.title : typeScale.micro,
            lineHeight: size >= 32 ? lineHeight.title : lineHeight.micro,
          }}
        >
          {letters.text}
        </Text>
      </View>
    );
  }
  const compactSymbolSize = size * 0.75;
  const Icon = symbol ? projectSymbolIcon(symbol.name, symbol.color) : Folder;
  if (symbol && isProjectIconGradient(symbol.color)) {
    const stops = projectIconGradientStops[mode][symbol.color];
    const paint = `url(#${gradientId})`;
    const drawing = projectSymbolDrawing(symbol.name, symbol.color);
    return (
      <LucideNodeIcon
        iconNode={projectSymbolPaintNode(drawing.node, paint) as unknown as IconNode}
        size={size}
        color={paint}
        fill={drawing.filled ? paint : "none"}
        strokeWidth={iconStroke.project}
      >
        <Defs>
          <LinearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1={3} y1={3} x2={21} y2={21}>
            {stops.map((color, index) => (
              <Stop key={index} offset={`${Math.round(index / (stops.length - 1) * 100)}%`} stopColor={color} />
            ))}
          </LinearGradient>
        </Defs>
      </LucideNodeIcon>
    );
  }
  if (symbol?.color === "white")
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: radius.pill,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.taskTagWhite,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon
          size={compactSymbolSize}
          color={colors.taskTagWhiteCheck}
          strokeWidth={iconStroke.project}
        />
      </View>
    );
  if (!value || isProjectImage(value) || value.startsWith("symbol:"))
    return (
      <Icon
        size={size}
        color={projectIconColor(colors, symbol?.color ?? "default")}
        strokeWidth={iconStroke.project}
      />
    );
  return (
    <Text
      style={{
        color: colors.textPrimary,
        textAlign: "center",
        fontSize: size >= 32 ? typeScale.largeTitle : typeScale.title,
        lineHeight: size >= 32 ? lineHeight.largeTitle : lineHeight.title,
      }}
    >
      {value}
    </Text>
  );
}

export function projectIconColor(
  colors: ThemeColors,
  color: ProjectIconColor,
): string {
  if (isProjectIconGradient(color)) return colors.textPrimary;
  const palette: Record<Exclude<ProjectIconColor, ProjectIconGradientColor>, string> = {
    default: colors.textPrimary,
    peach: colors.projectIconSoftPeach,
    apricot: colors.projectIconSoftApricot,
    butter: colors.projectIconSoftButter,
    lime: colors.projectIconSoftLime,
    mint: colors.projectIconSoftMint,
    aqua: colors.projectIconSoftAqua,
    sky: colors.projectIconSoftSky,
    periwinkle: colors.projectIconSoftPeriwinkle,
    lilac: colors.projectIconSoftLilac,
    orchid: colors.projectIconSoftOrchid,
    sakura: colors.projectIconSoftSakura,
    rosy: colors.projectIconSoftRosy,
    blue: colors.taskTagBlue,
    purple: colors.taskTagPurple,
    pink: colors.taskTagPink,
    red: colors.taskTagRed,
    orange: colors.taskTagOrange,
    green: colors.taskTagGreen,
    teal: colors.taskTagTeal,
    yellow: colors.taskTagYellow,
    gray: colors.taskTagGray,
    coral: colors.taskTagCoral,
    indigo: colors.taskTagIndigo,
    white: colors.taskTagWhite,
  };
  return palette[color];
}

export function hasCachedAutomaticProjectIcon(
  deviceId: string | null | undefined,
  projectKey: string,
): boolean {
  if (!deviceId || !projectKey) return false;
  const owner = getMobileAuthOwner();
  const entry = autoCache.get(JSON.stringify([owner, deviceId, projectKey]))?.value;
  return hasDisplayableAutoIcon(entry);
}

export function prefetchAutomaticProjectIcon(
  deviceId: string | null | undefined,
  projectKey: string,
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>,
): void {
  if (!deviceId || !projectKey) return;
  const owner = getMobileAuthOwner();
  const identity = JSON.stringify([owner, deviceId, projectKey]);
  void resolveAutoIcon(
    identity,
    owner,
    deviceId,
    projectKey,
    () =>
      Promise.resolve(
        invoke(deviceId, PROJECT_AUTO_ICON_CHANNEL, [
          { projectKey, ...MOBILE_AUTOMATIC_PROJECT_ICON_OPTIONS },
        ]),
      ).then(parseAutomaticProjectIcon),
  );
}

export function useAutomaticProjectIcon(
  projectKey: string,
  deviceId: string | null | undefined,
  enabled = true,
  retry = false,
) {
  const { invoke } = useDeviceLinkActions();
  const owner = getMobileAuthOwner();
  const identity = JSON.stringify([owner, deviceId, projectKey]);
  const [state, setState] = useState<{
    identity: string;
    retry: boolean;
    result: AutomaticProjectIcon | null;
    loading: boolean;
  } | null>(() => {
    const cached = enabled ? autoCache.get(identity)?.value : undefined;
    return cached !== undefined
      ? { identity, retry, result: cached, loading: false }
      : null;
  });
  useEffect(() => {
    if (!enabled || !deviceId) return;
    let live = true;
    const cached = autoCache.get(identity)?.value;
    if (cached === undefined) {
      setState({ identity, retry, result: null, loading: true });
    }
    const publish = (result: AutomaticProjectIcon | null) => {
      if (live && isMobileAuthOwnerCurrent(owner)) {
        setState({ identity, retry, result, loading: false });
      }
    };
    const initial = resolveAutoIcon(
      identity,
      owner,
      deviceId,
      projectKey,
      () =>
        Promise.resolve(
          invoke(deviceId, PROJECT_AUTO_ICON_CHANNEL, [
            { projectKey, ...MOBILE_AUTOMATIC_PROJECT_ICON_OPTIONS },
          ], { background: true }),
        ).then(parseAutomaticProjectIcon),
    );
    const entry = autoCache.get(identity);
    void initial.then((result) => {
      if (autoCache.get(identity) !== entry) return;
      publish(entry?.value ?? result);
      const refresh = entry?.promise;
      if (refresh && refresh !== initial) void refresh.then(publish);
    });
    return () => {
      live = false;
    };
  }, [deviceId, enabled, identity, invoke, projectKey, retry]);
  const cached = enabled && !retry ? autoCache.get(identity)?.value : undefined;
  if (enabled && state?.identity === identity && state.retry === retry) return state;
  return {
    result: cached ?? null,
    loading: enabled && !!deviceId && cached === undefined,
  };
}
