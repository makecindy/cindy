import { useSyncExternalStore } from 'react';
import { Alert } from 'react-native';
import type { DeviceLinkConnectionIssue } from '@cindy/device-link';
import { ApiError } from '@/api/client';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';
import { getActiveSelfHostedRelay } from './selfHostedRelayRouting';

export type MobileDeviceRejoinErrorCode = 'DEVICE_REJOIN_UNSUPPORTED' | 'AGENT_NET_REJOIN_UNSUPPORTED' | 'AGENT_NET_REJOIN_UNAVAILABLE';
export class MobileDeviceRejoinError extends Error {
  constructor(readonly code: MobileDeviceRejoinErrorCode) {
    super(code);
    this.name = 'MobileDeviceRejoinError';
  }
}

export interface MobileDeviceRejoinResult {
  agentNet: 'rejoined' | 'not-used' | 'unavailable';
}

export interface MobileDeviceRejoinPorts {
  rejoinDeviceLink(): Promise<void>;
  agentNetInvolved(): Promise<boolean>;
  agentNetRequired(): boolean;
  rejoinAgentNet(): Promise<void>;
  clearAgentNetRefusal(): void;
  restartConnection(agentNetRejoined: boolean): void;
}

const keepsRevocation = (error: unknown): boolean =>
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
      if (!keepsRevocation(error)) throw error;
      if (ports.agentNetRequired()) throw new MobileDeviceRejoinError('AGENT_NET_REJOIN_UNSUPPORTED');
      return { agentNet: 'unavailable' };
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
};

function failureMessage(error: unknown): string {
  if (error instanceof MobileDeviceRejoinError) return i18n.t(REJOIN_MESSAGES[error.code]);
  return i18n.t('deviceLink.rejoin.failed');
}

export async function runMobileDeviceRejoin(): Promise<void> {
  const run = handler;
  if (!run || busy) return;
  busy = true;
  publish();
  try {
    const result = await run();
    if (result.agentNet === 'unavailable') {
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
    mobileDebugLog('warn', 'device-link', 'agent-net rejoin after refusal failed', mobileAgentNetFailureDiagnostic(error));
    throw error;
  }
}

export function mobileAgentNetRejoinFailureKey(error: unknown): string {
  if (keepsRevocation(error)) return 'relay.agentNet.approvalRequired';
  if (isMobileAgentNetRevocation(error)) return 'relay.agentNet.identityRevoked';
  return error instanceof MobileDeviceRejoinError ? REJOIN_MESSAGES[error.code] : 'relay.agentNet.rejoinFailed';
}

/** Fixed codes only: even an uppercase exception message/code can contain a credential or device ID. */
export function mobileAgentNetFailureDiagnostic(error: unknown): { code: string; status?: number } {
  const value = error as { code?: unknown; status?: unknown } | null;
  const code = keepsRevocation(error) ? 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'
    : isMobileAgentNetRevocation(error) ? 'DEVICE_REVOKED'
    : error instanceof MobileDeviceRejoinError ? error.code : 'FAILED';
  const status = value?.status;
  return { code, ...(typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 599 ? { status } : {}) };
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
  if (keepsRevocation(error)) return 'relay.agentNet.approvalRequired';
  if (isMobileAgentNetRevocation(error)) return 'relay.agentNet.identityRevoked';
  return error instanceof MobileDeviceRejoinError ? REJOIN_MESSAGES[error.code] : 'relay.agentNet.failed';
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
