import { useSyncExternalStore } from 'react';
import { Alert } from 'react-native';
import type { DeviceLinkConnectionIssue } from '@cindy/device-link';
import { ApiError } from '@/api/client';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';
import { getActiveSelfHostedRelay } from './selfHostedRelayRouting';

export type MobileDeviceRejoinErrorCode =
  | 'DEVICE_REJOIN_UNSUPPORTED'
  | 'AGENT_NET_REJOIN_UNSUPPORTED'
  | 'AGENT_NET_REJOIN_UNAVAILABLE'
  | 'AGENT_NET_REJOIN_REQUIRES_REMOVAL';
export class MobileDeviceRejoinError extends Error {
  constructor(readonly code: MobileDeviceRejoinErrorCode) {
    super(code);
    this.name = 'MobileDeviceRejoinError';
  }
}

export interface MobileDeviceRejoinResult {
  agentNet: 'rejoined' | 'not-used' | 'requires-approval' | 'unavailable';
}

export interface MobileDeviceRejoinPorts {
  rejoinDeviceLink(): Promise<void>;
  agentNetInvolved(): Promise<boolean>;
  agentNetRequired(): boolean;
  rejoinAgentNet(): Promise<void>;
  clearAgentNetRefusal(): void;
  restartConnection(agentNetRejoined: boolean): void;
}

const requiresApproval = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL';

export async function rejoinRemovedMobileDevice(ports: MobileDeviceRejoinPorts): Promise<MobileDeviceRejoinResult> {
  try {
    await ports.rejoinDeviceLink();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new MobileDeviceRejoinError('DEVICE_REJOIN_UNSUPPORTED');
    throw error;
  }
  let agentNetRejoined = false;
  try {
    if (!(await ports.agentNetInvolved())) return { agentNet: 'not-used' };
    try {
      await ports.rejoinAgentNet();
    } catch (error) {
      if (!requiresApproval(error)) throw error;
      if (ports.agentNetRequired()) throw new MobileDeviceRejoinError('AGENT_NET_REJOIN_REQUIRES_REMOVAL');
      return { agentNet: 'requires-approval' };
    }
    ports.clearAgentNetRefusal();
    agentNetRejoined = true;
    return { agentNet: 'rejoined' };
  } finally {
    ports.restartConnection(agentNetRejoined);
  }
}

export interface MobileRejoinConnection {
  getStatus(): string;
  start(): void;
  restartConnection(reason?: string): void;
}

export function restartMobileConnectionAfterRejoin(connection: MobileRejoinConnection, reconnect: boolean): void {
  if (connection.getStatus() === 'stopped') connection.start();
  else if (reconnect) connection.restartConnection('agent-net-rejoin');
}

type RejoinHandler = (options?: { agentNet?: boolean; reconnect?: boolean }) => Promise<MobileDeviceRejoinResult>;
let handler: RejoinHandler | null = null;
let busy = false;
let snapshot = { registered: false, busy: false };
const listeners = new Set<() => void>();
function publish(): void {
  snapshot = { registered: handler !== null, busy };
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const getSnapshot = () => snapshot;

export function registerMobileDeviceRejoin(next: RejoinHandler): () => void {
  handler = next;
  publish();
  return () => {
    if (handler !== next) return;
    handler = null;
    publish();
  };
}

export function canRejoinRemovedMobileDevice(issue: DeviceLinkConnectionIssue | null | undefined): boolean {
  return issue?.kind === 'device-removed' && getActiveSelfHostedRelay() === null;
}

const REJOIN_MESSAGES: Record<MobileDeviceRejoinErrorCode, string> = {
  DEVICE_REJOIN_UNSUPPORTED: 'deviceLink.rejoin.unsupported',
  AGENT_NET_REJOIN_UNSUPPORTED: 'deviceLink.rejoin.agentNetUnsupported',
  AGENT_NET_REJOIN_UNAVAILABLE: 'deviceLink.rejoin.agentNetUnavailable',
  AGENT_NET_REJOIN_REQUIRES_REMOVAL: 'relay.agentNet.refusedRejoinRequiresRemoval',
};

function failureMessage(error: unknown): string {
  if (error instanceof MobileDeviceRejoinError) return i18n.t(REJOIN_MESSAGES[error.code]);
  if (requiresApproval(error)) return i18n.t('relay.agentNet.refusedRejoinRequiresRemoval');
  return i18n.t('deviceLink.rejoin.failed');
}

export async function runMobileDeviceRejoin(): Promise<void> {
  const run = handler;
  if (!run || busy) return;
  busy = true;
  publish();
  try {
    const result = await run();
    if (result.agentNet === 'requires-approval') {
      Alert.alert(i18n.t('deviceLink.rejoin.doneTitle'), i18n.t('relay.agentNet.refusedRejoinRequiresRemoval'));
    } else if (result.agentNet === 'unavailable') {
      Alert.alert(i18n.t('deviceLink.rejoin.doneTitle'), i18n.t('deviceLink.rejoin.agentNetUnavailable'));
    }
  } catch (error) {
    Alert.alert(i18n.t('deviceLink.rejoin.failedTitle'), failureMessage(error));
  } finally {
    busy = false;
    publish();
  }
}

export function isMobileAgentNetRevocation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'DEVICE_REVOKED';
}

async function runForAgentNet(reconnect: boolean): Promise<MobileDeviceRejoinResult> {
  const run = handler;
  if (!run) throw new Error('DEVICE_REJOIN_UNAVAILABLE');
  if (busy) throw new Error('DEVICE_REJOIN_BUSY');
  busy = true;
  publish();
  try {
    return await run({ agentNet: true, reconnect });
  } finally {
    busy = false;
    publish();
  }
}

export function rejoinMobileDeviceForAgentNet(): Promise<MobileDeviceRejoinResult> {
  return runForAgentNet(false);
}

export async function retryMobileAgentNetAfterRefusal(): Promise<MobileDeviceRejoinResult> {
  try {
    const result = await runForAgentNet(true);
    mobileDebugLog('info', 'device-link', 'agent-net rejoin after refusal', { agentNet: result.agentNet });
    return result;
  } catch (error) {
    const code = error instanceof MobileDeviceRejoinError ? error.code
      : error instanceof ApiError ? 'HTTP_' + error.status : error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'FAILED';
    mobileDebugLog('warn', 'device-link', 'agent-net rejoin after refusal failed', { code });
    throw error;
  }
}

export function mobileAgentNetRejoinFailureKey(error: unknown): string {
  if (error instanceof MobileDeviceRejoinError) return REJOIN_MESSAGES[error.code];
  if (requiresApproval(error)) return 'relay.agentNet.refusedRejoinRequiresRemoval';
  return 'relay.agentNet.rejoinFailed';
}

export interface MobileAgentNetEnablePorts<Identity> {
  identity(): Promise<Identity>;
  refreshDirectory(identity: Identity): Promise<void>;
  hasLocalDirectory(identity: Identity): Promise<boolean>;
  official(): boolean;
  listed(): Promise<boolean | null>;
  rejoin(): Promise<MobileDeviceRejoinResult>;
}

export async function prepareMobileAgentNetEnable<Identity>(ports: MobileAgentNetEnablePorts<Identity>): Promise<void> {
  const prepare = async () => {
    const identity = await ports.identity();
    try { await ports.refreshDirectory(identity); }
    catch (error) { if (isMobileAgentNetRevocation(error) || !(await ports.hasLocalDirectory(identity))) throw error; }
  };
  const rejoin = async () => {
    const { agentNet } = await ports.rejoin();
    if (agentNet === 'requires-approval') throw new MobileDeviceRejoinError('AGENT_NET_REJOIN_REQUIRES_REMOVAL');
    if (agentNet !== 'rejoined') throw new MobileDeviceRejoinError('AGENT_NET_REJOIN_UNAVAILABLE');
    await prepare();
  };
  if (ports.official() && (await ports.listed()) === false) return rejoin();
  try {
    await prepare();
  } catch (error) {
    if (!ports.official() || !isMobileAgentNetRevocation(error)) throw error;
    await rejoin();
  }
}

export function mobileAgentNetEnableFailureKey(error: unknown): string {
  if (error instanceof MobileDeviceRejoinError) return REJOIN_MESSAGES[error.code];
  if (requiresApproval(error)) return 'relay.agentNet.refusedRejoinRequiresRemoval';
  return 'relay.agentNet.failed';
}

const MOBILE_AGENT_NET_ENABLE_FAILURE_CODES = new Set([
  'AGENT_NET_UNAVAILABLE', 'AGENT_NET_OWNER_CHANGED',
  'AGENT_NET_NOT_CONFIGURED', 'AGENT_NET_IDENTITY_UNREADABLE', 'AGENT_NET_IDENTITY_MISMATCH',
  'AGENT_NET_ACCOUNT_AUTH_REQUIRED', 'AGENT_NET_PAIRING_REQUIRED', 'AGENT_NET_PAIRING_NOT_APPROVED',
  'AGENT_NET_REQUEST_TIMEOUT', 'AGENT_NET_NETWORK_ERROR', 'AGENT_NET_REQUEST_FAILED',
  'AGENT_NET_NATIVE_BINARY_REQUIRED', 'AGENT_NET_NATIVE_IDENTITY_MISMATCH',
  'AGENT_NET_NATIVE_COMMAND_FAILED', 'AGENT_NET_ENGINE_CLOSED', 'AGENT_NET_CREATE_FAILED',
  'AGENT_NET_ENGINE_LIMIT', 'AGENT_NET_COMMAND_FAILED', 'AGENT_NET_COMMAND_TOO_LARGE',
  'AGENT_NET_IDENTITY_CHANGED', 'UNTRUSTED_DIRECTORY', 'DIRECTORY_CACHE_TOO_LARGE',
  'AGENT_NET_PREFERENCES_UNREADABLE',
  'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 'DEVICE_REVOKED', 'PROOF_INVALID', 'CERTIFICATE_INVALID',
  'DEVICE_UNKNOWN', 'ACCOUNT_AUTH_INVALID', 'ENROLLMENT_PROOF_INVALID',
  'DEVICE_REJOIN_UNSUPPORTED', 'DEVICE_REJOIN_UNAVAILABLE', 'DEVICE_REJOIN_BUSY', 'DEVICE_REJOIN_SCOPE_CHANGED',
  'AGENT_NET_REJOIN_UNSUPPORTED', 'AGENT_NET_REJOIN_UNAVAILABLE', 'AGENT_NET_REJOIN_REQUIRES_REMOVAL',
  'NETWORK_UNAVAILABLE', 'REQUEST_TIMEOUT',
]);

export function mobileAgentNetEnableFailureCode(error: unknown): string {
  const value = error as { code?: unknown; message?: unknown } | null;
  const code = typeof value?.code === 'string' ? value.code
    : error instanceof Error ? error.message : typeof value?.message === 'string' ? value.message : '';
  return MOBILE_AGENT_NET_ENABLE_FAILURE_CODES.has(code) ? code : 'FAILED';
}

export function useMobileDeviceRejoin(issue: DeviceLinkConnectionIssue | null | undefined): {
  visible: boolean;
  busy: boolean;
  run(): void;
} {
  const state = useSyncExternalStore(subscribe, getSnapshot);
  return {
    visible: state.registered && canRejoinRemovedMobileDevice(issue),
    busy: state.busy,
    run: () => { void runMobileDeviceRejoin(); },
  };
}
