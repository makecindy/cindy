import { isRelayPublicKey } from '@cindy/device-link';
import type { DeviceCertificate } from '@cindy/agent-net-protocol';
import { DEFAULT_RELAY_PORT } from '../../shared/selfHostedRelay.js';

export const RELAY_CONFIG_DIR = 'device-link-relay';
export const RELAY_CONFIG_FILE = 'config.json';
export const RELAY_CONFIG_VERSION = 2;
export const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RelayRole = 'owner' | 'member';
export type RelayOrigin = 'host' | 'server' | 'join';

export interface ActiveRelay {
  relayId: string;
  name: string;
  baseUrl: string;
  role: RelayRole;
  origin: RelayOrigin;
  deviceId: string;
  ownerPublicKey: string;
  shared?: { ownerName: string | null };
}

export interface RelayHostSettings {
  enabled: boolean;
  port: number;
  listenAll: boolean;
  externalUrl: string | null;
  relayId: string | null;
}

export interface RelayDeployment {
  sshHostId: string;
  address: string;
  baseUrl: string;
  relayId: string;
  name: string;
  ownerPublicKey: string;
  relayVersion: string;
  deployedAt: string;
  complete: boolean;
  updateIncomplete?: boolean;
}

export interface RelayConfig {
  version: typeof RELAY_CONFIG_VERSION;
  active: ActiveRelay | null;
  host: RelayHostSettings;
  deployments: RelayDeployment[];
}

export interface RelaySecrets {
  credential: string;
  seed: string;
  agentNet?: {
    version: 2;
    signingPrivateKey: string;
    transportPrivateKey: string;
    certificate: DeviceCertificate;
    rootPublicKey: string;
  };
}

export const DEFAULT_RELAY_CONFIG: Readonly<RelayConfig> = Object.freeze({
  version: RELAY_CONFIG_VERSION,
  active: null,
  host: Object.freeze({ enabled: false, port: DEFAULT_RELAY_PORT, listenAll: false, externalUrl: null, relayId: null }),
  deployments: Object.freeze([]) as unknown as RelayDeployment[],
});

export function defaultRelayConfig(): RelayConfig {
  return {
    version: RELAY_CONFIG_VERSION,
    active: null,
    host: { ...DEFAULT_RELAY_CONFIG.host },
    deployments: [],
  };
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseActive(raw: unknown): ActiveRelay | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (
    !isString(a.relayId) ||
    !RELAY_ID_PATTERN.test(a.relayId) ||
    !isString(a.name) ||
    !isString(a.baseUrl) ||
    (a.role !== 'owner' && a.role !== 'member') ||
    (a.origin !== 'host' && a.origin !== 'server' && a.origin !== 'join') ||
    !isString(a.deviceId) ||
    !isRelayPublicKey(a.ownerPublicKey)
  ) {
    return null;
  }
  const shared = a.shared && typeof a.shared === 'object' ? (a.shared as Record<string, unknown>) : null;
  return {
    relayId: a.relayId,
    name: a.name,
    baseUrl: a.baseUrl,
    role: a.role,
    origin: a.origin,
    deviceId: a.deviceId,
    ownerPublicKey: a.ownerPublicKey,
    ...(shared ? { shared: { ownerName: isString(shared.ownerName) ? shared.ownerName.slice(0, 64) : null } } : {}),
  };
}

function parseDeployment(raw: unknown): RelayDeployment | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (
    !isString(d.sshHostId) ||
    !isString(d.address) ||
    !isString(d.baseUrl) ||
    !isString(d.relayId) ||
    !RELAY_ID_PATTERN.test(d.relayId) ||
    !isString(d.name) ||
    !isRelayPublicKey(d.ownerPublicKey) ||
    typeof d.relayVersion !== 'string' ||
    !isString(d.deployedAt)
  ) {
    return null;
  }
  return {
    sshHostId: d.sshHostId,
    address: d.address,
    baseUrl: d.baseUrl,
    relayId: d.relayId,
    name: d.name,
    ownerPublicKey: d.ownerPublicKey,
    relayVersion: d.relayVersion,
    deployedAt: d.deployedAt,
    complete: d.complete === true,
    ...(d.complete === true && d.updateIncomplete === true ? { updateIncomplete: true } : {}),
  };
}

function parseDeployments(value: Record<string, unknown>): RelayDeployment[] {
  const raw = Array.isArray(value.deployments) ? value.deployments : [value.deployment];
  const result: RelayDeployment[] = [];
  for (const item of raw) {
    const deployment = parseDeployment(item);
    if (deployment && !result.some((d) => d.relayId === deployment.relayId || d.sshHostId === deployment.sshHostId)) {
      result.push(deployment);
    }
  }
  return result;
}

export function parseRelayConfig(raw: unknown): RelayConfig {
  if (!raw || typeof raw !== 'object') return defaultRelayConfig();
  const value = raw as Record<string, unknown>;
  const host = (value.host ?? {}) as Partial<RelayHostSettings>;
  const current = value.version === RELAY_CONFIG_VERSION;
  return {
    version: RELAY_CONFIG_VERSION,
    active: current ? parseActive(value.active) : null,
    host: {
      enabled: current && host.enabled === true,
      port: typeof host.port === 'number' && Number.isInteger(host.port) ? host.port : DEFAULT_RELAY_PORT,
      listenAll: host.listenAll === true,
      externalUrl: typeof host.externalUrl === 'string' && host.externalUrl ? host.externalUrl : null,
      relayId: current && isString(host.relayId) && RELAY_ID_PATTERN.test(host.relayId) ? host.relayId : null,
    },
    deployments: current ? parseDeployments(value) : [],
  };
}

export function isCurrentRelayConfigVersion(raw: unknown): boolean {
  return !!raw && typeof raw === 'object' && (raw as Record<string, unknown>).version === RELAY_CONFIG_VERSION;
}

function legacyDeployment(config: RelayConfig): RelayDeployment | null {
  return config.deployments.find((d) => d.relayId === config.active?.relayId) ?? config.deployments[0] ?? null;
}

export function serializeRelayConfig(next: RelayConfig): string {
  return JSON.stringify({ ...next, deployment: legacyDeployment(next) }, null, 2);
}

export function parseRelaySecrets(plaintext: string): RelaySecrets | null {
  const parsed = JSON.parse(plaintext) as Partial<RelaySecrets>;
  const credentialOk = isString(parsed.credential) || (parsed.credential === '' && Boolean(parsed.agentNet));
  return credentialOk && typeof parsed.credential === 'string' && isString(parsed.seed)
    ? { credential: parsed.credential, seed: parsed.seed, ...(parsed.agentNet ? { agentNet: parsed.agentNet } : {}) }
    : null;
}
