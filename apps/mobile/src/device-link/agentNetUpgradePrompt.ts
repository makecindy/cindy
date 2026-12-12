import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  navigateRemoteSettings,
  parseSettingsNavigationTarget,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import type { DeviceLinkInvokeOptions } from './DeviceLinkContext';

export const AGENT_NET_SETTINGS_TAB = 'remote-control' as const;
export const AGENT_NET_SETTINGS_SECTION = 'remoteControl.v2' as const;

export type AgentNetUpgradePromptMode = 'hidden' | 'enable' | 'update';

export interface AgentNetUpgradePeerInput {
  deviceId: string;
  online: boolean;
  isSelf?: boolean;
  platform?: string | null;
  appVersion?: string | null;
  remoteControlEnabled?: boolean;
  usesLegacyTransport: boolean;
}

export interface AgentNetConfirmationInput {
  status: string;
  agentNetActive: boolean;
  directoryPending: boolean;
  connectionIssue?: { kind?: string } | null;
}

export interface AgentNetPromptStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const DISMISSED_STORAGE_PREFIX = 'mobile:agent-net-prompt-dismissed:v1:';
const MAX_DISMISSED_DEVICES = 64;
export const MAX_CACHED_DISMISSED_SCOPES = 8;
const CLOUD_DEVICE_PREFIX = 'cloud-device-';
const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux', 'desktop']);
const MIN_AGENT_NET_SWITCH_VERSION = [0, 1, 133] as const;
const MIN_SETTINGS_NAVIGATE_VERSION = [0, 1, 137] as const;
const SEMVER_PREFIX_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

function meetsMinVersion(
  appVersion: string | null | undefined,
  minimum: readonly [number, number, number],
): boolean {
  if (!appVersion) return false;
  const match = SEMVER_PREFIX_RE.exec(appVersion.trim());
  if (!match) return false;
  const parsed: readonly [number, number, number] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ];
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i]! > minimum[i]!) return true;
    if (parsed[i]! < minimum[i]!) return false;
  }
  return true;
}

export function agentNetUpgradeStorageKey(scope: string): string | null {
  const normalized = scope.trim();
  if (!normalized) return null;
  return `${DISMISSED_STORAGE_PREFIX}${encodeURIComponent(normalized)}`;
}

export function supportsAgentNetSwitch(appVersion: string | null | undefined): boolean {
  return meetsMinVersion(appVersion, MIN_AGENT_NET_SWITCH_VERSION);
}

export function supportsRemoteSettingsNavigation(appVersion: string | null | undefined): boolean {
  return meetsMinVersion(appVersion, MIN_SETTINGS_NAVIGATE_VERSION);
}

export function buildAgentNetSettingsTarget(deviceId: string): SettingsNavigationTarget | null {
  return parseSettingsNavigationTarget({
    tab: AGENT_NET_SETTINGS_TAB,
    deviceId,
    section: AGENT_NET_SETTINGS_SECTION,
  });
}

export function canConfirmMobileLegacyDeviceLink(input: AgentNetConfirmationInput): boolean {
  if (input.status !== 'online' || !input.agentNetActive || input.directoryPending) {
    return false;
  }
  const issueKind = input.connectionIssue?.kind;
  return issueKind !== 'device-removed' && issueKind !== 'agent-net-revoked';
}

export function isLegacyDeviceLinkDesktop(
  peer: AgentNetUpgradePeerInput | null | undefined,
  transportConfirmed: boolean,
): boolean {
  if (!transportConfirmed || !peer) return false;
  if (!peer.online || peer.isSelf === true || !peer.usesLegacyTransport) return false;
  if (!peer.deviceId || isSharedTaskPeer(peer.deviceId)) return false;
  if (peer.deviceId.startsWith(CLOUD_DEVICE_PREFIX)) return false;
  const platform = peer.platform?.trim().toLowerCase() ?? '';
  return DESKTOP_PLATFORMS.has(platform);
}

export function resolveAgentNetUpgradePromptMode(
  peer: AgentNetUpgradePeerInput | null | undefined,
  transportConfirmed: boolean,
): AgentNetUpgradePromptMode {
  if (!isLegacyDeviceLinkDesktop(peer, transportConfirmed)) return 'hidden';
  return supportsAgentNetSwitch(peer?.appVersion) ? 'enable' : 'update';
}

export function canOpenAgentNetSettings(
  peer: AgentNetUpgradePeerInput | null | undefined,
  transportConfirmed: boolean,
): boolean {
  if (resolveAgentNetUpgradePromptMode(peer, transportConfirmed) !== 'enable') return false;
  if (peer?.remoteControlEnabled === false) return false;
  return supportsRemoteSettingsNavigation(peer?.appVersion);
}

export async function openRemoteAgentNetSettings(
  invoke: (
    deviceId: string,
    channel: string,
    args?: unknown[],
    opts?: DeviceLinkInvokeOptions,
  ) => Promise<unknown>,
  deviceId: string,
): Promise<boolean> {
  const target = buildAgentNetSettingsTarget(deviceId);
  if (!target) return false;
  try {
    await navigateRemoteSettings(
      target,
      (targetDeviceId, channel, args) => invoke(targetDeviceId, channel, args, { noResultCache: true }),
      () => undefined,
    );
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'SETTINGS_NAVIGATION_UNAVAILABLE') {
      return false;
    }
    throw error;
  }
}

function mergeDismissedLists(base: readonly string[], additions: readonly string[]): string[] {
  const additionSet = new Set(additions);
  return [...base.filter((id) => !additionSet.has(id)), ...additions].slice(-MAX_DISMISSED_DEVICES);
}

function parseDismissedList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out.slice(-MAX_DISMISSED_DEVICES);
  } catch {
    return [];
  }
}

export interface AgentNetPromptDismissalStore {
  isDismissed(scope: string, deviceId: string): boolean;
  load(scope: string): Promise<readonly string[]>;
  dismiss(scope: string, deviceId: string): Promise<void>;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

export function createAgentNetPromptDismissalStore(
  storage: AgentNetPromptStorage = AsyncStorage,
): AgentNetPromptDismissalStore {
  const cache = new Map<string, string[]>();
  const hydrated = new Set<string>();
  const inflight = new Map<string, Promise<boolean>>();
  const writeQueues = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let generation = 0;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const pruneCache = () => {
    if (cache.size <= MAX_CACHED_DISMISSED_SCOPES) return;
    for (const candidateKey of cache.keys()) {
      if (cache.size <= MAX_CACHED_DISMISSED_SCOPES) break;
      if (inflight.has(candidateKey) || writeQueues.has(candidateKey)) continue;
      cache.delete(candidateKey);
      hydrated.delete(candidateKey);
    }
  };

  const touchCache = (key: string, value: string[]) => {
    cache.delete(key);
    cache.set(key, value);
    pruneCache();
  };

  const ensureLoaded = (key: string): Promise<boolean> => {
    if (hydrated.has(key)) {
      const cached = cache.get(key) ?? [];
      touchCache(key, cached);
      return Promise.resolve(true);
    }
    const pending = inflight.get(key);
    if (pending) return pending;
    const gen = generation;
    const request = storage.getItem(key)
      .then((raw) => {
        if (gen !== generation) return false;
        const parsed = parseDismissedList(raw);
        const pendingInMemory = cache.get(key);
        const merged = pendingInMemory ? mergeDismissedLists(parsed, pendingInMemory) : parsed;
        touchCache(key, merged);
        hydrated.add(key);
        emit();
        return true;
      })
      .catch(() => {
        if (gen !== generation) return false;
        if (!cache.has(key)) touchCache(key, []);
        return false;
      })
      .finally(() => {
        if (inflight.get(key) === request) {
          inflight.delete(key);
        }
        pruneCache();
      });
    inflight.set(key, request);
    return request;
  };

  return {
    isDismissed(scope: string, deviceId: string): boolean {
      const key = agentNetUpgradeStorageKey(scope);
      if (!key || !deviceId) return false;
      return cache.get(key)?.includes(deviceId) === true;
    },

    async load(scope: string): Promise<readonly string[]> {
      const key = agentNetUpgradeStorageKey(scope);
      if (!key) return [];
      await ensureLoaded(key);
      return cache.get(key) ?? [];
    },

    async dismiss(scope: string, deviceId: string): Promise<void> {
      const key = agentNetUpgradeStorageKey(scope);
      const trimmedId = deviceId.trim();
      if (!key || !trimmedId) return;
      const existing = cache.get(key) ?? [];
      const optimistic = mergeDismissedLists(existing, [trimmedId]);
      touchCache(key, optimistic);
      emit();

      const gen = generation;
      const previous = writeQueues.get(key) ?? Promise.resolve();
      const nextWrite = previous
        .catch(() => undefined)
        .then(async () => {
          if (gen !== generation) return;
          const loaded = await ensureLoaded(key);
          if (gen !== generation || !loaded) return;
          const current = cache.get(key) ?? [];
          const persisted = current.includes(trimmedId)
            ? current
            : mergeDismissedLists(current, [trimmedId]);
          if (persisted !== current) {
            touchCache(key, persisted);
            emit();
          }
          try {
            await storage.setItem(key, JSON.stringify(persisted));
          } catch {
          }
        });
      const tracked = nextWrite.finally(() => {
        if (writeQueues.get(key) === tracked) {
          writeQueues.delete(key);
        }
        pruneCache();
      });
      writeQueues.set(key, tracked);
      return tracked;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    reset(): void {
      generation += 1;
      cache.clear();
      hydrated.clear();
      inflight.clear();
      writeQueues.clear();
      emit();
    },
  };
}

export const mobileAgentNetPromptDismissals = createAgentNetPromptDismissalStore();
