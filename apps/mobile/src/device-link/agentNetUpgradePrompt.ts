import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  SETTINGS_NAVIGATE_CHANNEL,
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
  await invoke(deviceId, SETTINGS_NAVIGATE_CHANNEL, [target], { noResultCache: true });
  return true;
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
  const inflight = new Map<string, Promise<readonly string[]>>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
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
      const cached = cache.get(key);
      if (cached) return cached;
      const pending = inflight.get(key);
      if (pending) return pending;
      const request = storage.getItem(key)
        .then((raw) => {
          const parsed = parseDismissedList(raw);
          const merged = cache.get(key);
          if (merged) {
            const combined = [...new Set([...parsed, ...merged])].slice(-MAX_DISMISSED_DEVICES);
            cache.set(key, combined);
          } else {
            cache.set(key, parsed);
          }
          emit();
          return cache.get(key)!;
        })
        .catch(() => {
          if (!cache.has(key)) cache.set(key, []);
          return cache.get(key)!;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, request);
      return request;
    },

    async dismiss(scope: string, deviceId: string): Promise<void> {
      const key = agentNetUpgradeStorageKey(scope);
      const trimmedId = deviceId.trim();
      if (!key || !trimmedId) return;
      const existing = cache.get(key) ?? [];
      const next = [...existing.filter((id) => id !== trimmedId), trimmedId].slice(-MAX_DISMISSED_DEVICES);
      cache.set(key, next);
      emit();
      try {
        await storage.setItem(key, JSON.stringify(next));
      } catch {
      }
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    reset(): void {
      cache.clear();
      inflight.clear();
      emit();
    },
  };
}

export const mobileAgentNetPromptDismissals = createAgentNetPromptDismissalStore();
