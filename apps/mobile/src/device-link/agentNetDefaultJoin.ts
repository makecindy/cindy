import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getOfficialAgentNetApiBaseUrl } from '@/config/env';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { writeMobileAgentNetDirectory } from './agentNetDirectoryCache';
import { ensureMobileAgentNetIdentity, mobileAgentNetIdentityScope, type MobileAgentNetEnrollmentOptions } from './agentNetIdentity';
import { MobileAgentNetEngine } from './agentNetNative';
import { getMobileAgentNetPreferences, setMobileAgentNetPreferences } from './agentNetPreferences';
import { readOfficialDeviceIds } from './officialDeviceList';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';

export const DEFAULT_JOIN_RETRY_MIN_MS = 60_000;
export const DEFAULT_JOIN_IDLE_POLL_MS = 500;
export const DEFAULT_JOIN_IDLE_WAIT_MS = 15_000;

export interface MobileAgentNetDefaultJoinOptions {
  enrollment: MobileAgentNetEnrollmentOptions;
  isCurrent(): boolean;
  isIdle(): boolean;
}

let lastAttempt: { scope: string; at: number; refused: boolean } | null = null;

export function resetMobileAgentNetDefaultJoin(): void { lastAttempt = null; }

function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : null);
  return typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'FAILED';
}

async function waitUntilIdle({ isIdle }: MobileAgentNetDefaultJoinOptions, wanted: () => boolean): Promise<boolean> {
  const deadline = Date.now() + DEFAULT_JOIN_IDLE_WAIT_MS;
  while (wanted()) {
    if (isIdle()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise<void>(resolve => { setTimeout(resolve, DEFAULT_JOIN_IDLE_POLL_MS); });
  }
  return false;
}

export async function joinMobileAgentNetByDefault(options: MobileAgentNetDefaultJoinOptions): Promise<void> {
  const owner = getMobileAuthOwner(), route = getActiveSelfHostedRelay(), routeGeneration = getSelfHostedRelayRouteGeneration();
  const wanted = () => options.isCurrent() && isMobileAuthOwnerCurrent(owner)
    && routeGeneration === getSelfHostedRelayRouteGeneration() && getMobileAgentNetPreferences().undecided;
  const configured = route ? !!route.signing?.agentNet?.certificate : !!getOfficialAgentNetApiBaseUrl();
  if (!wanted() || !configured || !MobileAgentNetEngine.available()) return;
  const scope = mobileAgentNetIdentityScope(options.enrollment.deviceId);
  if (lastAttempt?.scope === scope && (lastAttempt.refused || Date.now() - lastAttempt.at < DEFAULT_JOIN_RETRY_MIN_MS)) return;
  const attempt = { scope, at: Date.now(), refused: false };
  lastAttempt = attempt;
  const assertWanted = () => { if (!wanted()) throw new Error('AGENT_NET_OWNER_CHANGED'); };
  try {
    if (!route) {
      const listed = await readOfficialDeviceIds(options.enrollment.getAccessToken, assertWanted);
      if (!listed?.includes(options.enrollment.deviceId)) throw new Error('AGENT_NET_DEVICE_REGISTRATION_PENDING');
    }
    const identity = await ensureMobileAgentNetIdentity(options.enrollment); assertWanted();
    const directory = await identity.api.directory(); assertWanted();
    await writeMobileAgentNetDirectory(identity, directory); assertWanted();
    if (!await waitUntilIdle(options, wanted)) { mobileDebugLog('info', 'device-link', 'agent-net default join postponed'); return; }
    await setMobileAgentNetPreferences({ enabled: true });
    mobileDebugLog('info', 'device-link', 'agent-net default join complete');
  } catch (error) {
    const code = failureCode(error);
    attempt.refused = code === 'DEVICE_REVOKED' || code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL';
    mobileDebugLog('info', 'device-link', 'agent-net default join did not finish; staying on Device Link', { code });
  }
}
