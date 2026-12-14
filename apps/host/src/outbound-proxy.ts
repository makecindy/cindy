import { hasProxyEnvConfig } from '@cindy/anthropic-compat-proxy';

import { invalidateCliProxyBridgeCache } from '../../desktop/src/main/maker-host/cli-proxy-bridge.ts';
import {
  createOutboundProxyResolver,
  type OutboundProxyResolverPorts,
} from '../../desktop/src/main/maker-host/outboundProxyResolverCore.ts';
import { createOutboundProxyBypassSettingsFile } from '../../desktop/src/main/maker-host/outboundProxyBypassSettingsCore.ts';
import { explicitPorts } from './agent/explicit-ports.ts';
import { createChromiumProxyHelper, type ChromiumProxyHelper, type ChromiumProxyHelperState } from './chromium-proxy.ts';
import {
  createMacSystemProxySession,
  readScutilProxyOutput,
  type ReadSystemProxySettings,
  type SystemProxySession,
} from './macos-system-proxy.ts';
import { resolveHostDataDir } from './profile-path.mjs';

let systemProxySession: SystemProxySession | null = null;
let chromiumHelper: ChromiumProxyHelper | null = null;

const hostOutboundProxyBypass = createOutboundProxyBypassSettingsFile(() => resolveHostDataDir());

const hostOutboundProxyResolver = createOutboundProxyResolver(explicitPorts<OutboundProxyResolverPorts>({
  isAppReady: () => true,
  getProxySession: () => systemProxySession,
  readBypassDomains: () => hostOutboundProxyBypass.read().domains,
}));

export const resolveHostOutboundProxy = hostOutboundProxyResolver.resolveDesktopOutboundProxy;
export const getHostOutboundPathSnapshotFor = hostOutboundProxyResolver.getOutboundPathSnapshotFor;
export function invalidateHostOutboundProxyCache(): void {
  hostOutboundProxyResolver.invalidateOutboundProxyCache();
  invalidateCliProxyBridgeCache();
}

export function useHostSystemProxySettings(readSettings: ReadSystemProxySettings | null, chromium: SystemProxySession | null = null): void {
  systemProxySession = readSettings ? createMacSystemProxySession(readSettings, chromium) : null;
}

export function useHostChromiumProxySession(chromium: SystemProxySession | null): void {
  systemProxySession = chromium;
}

export async function startHostSystemProxySettings({
  platform = process.platform,
  readSettings = readScutilProxyOutput,
  makeHelper = () => createChromiumProxyHelper({ profileDir: resolveHostDataDir() }),
}: {
  platform?: NodeJS.Platform;
  readSettings?: ReadSystemProxySettings;
  makeHelper?: () => ChromiumProxyHelper;
} = {}): Promise<void> {
  if (platform !== 'darwin' && platform !== 'win32') return;
  let helper: ChromiumProxyHelper;
  try {
    helper = chromiumHelper = makeHelper();
  } catch (error) {
    if (platform === 'darwin') useHostSystemProxySettings(readSettings);
    throw error;
  }
  if (platform === 'darwin') {
    const session = createMacSystemProxySession(readSettings, helper);
    systemProxySession = session;
    if (hasProxyEnvConfig() || !await session.needsChromium().catch(() => false)) return;
  } else {
    systemProxySession = helper;
    if (hasProxyEnvConfig()) return;
  }
  await helper.warmUp();
}

export async function stopHostSystemProxySettings(): Promise<void> {
  await chromiumHelper?.close();
}

export function describeHostOutboundProxy(): {
  environmentVariables: boolean;
  systemSettings: 'static-and-chromium-helper' | 'chromium-helper' | 'not-read';
  helper: ChromiumProxyHelperState | 'none';
} {
  return {
    environmentVariables: hasProxyEnvConfig(),
    systemSettings: process.platform === 'darwin' ? 'static-and-chromium-helper'
      : process.platform === 'win32' ? 'chromium-helper' : 'not-read',
    helper: chromiumHelper?.state() ?? 'none',
  };
}

export function describeOutboundProxyLine(value: unknown): string {
  const state = value as Partial<ReturnType<typeof describeHostOutboundProxy>> | null;
  const environment = state?.environmentVariables ? 'proxy environment variables (used first)' : 'no proxy environment variables';
  const system = state?.systemSettings === 'static-and-chromium-helper'
    ? `system settings (static; PAC and auto-discovery through the Chromium helper, ${state.helper ?? 'none'})`
    : state?.systemSettings === 'chromium-helper'
      ? `system settings through the Chromium helper (${state.helper ?? 'none'})`
      : 'system proxy settings and PAC are not read on this platform';
  return `${environment}; ${system}`;
}
