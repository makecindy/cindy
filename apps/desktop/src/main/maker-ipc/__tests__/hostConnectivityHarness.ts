import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { vi } from 'vitest';
import { createHardOfflineMemory } from '../hardOfflineMemoryCore.js';
import { classifyNetworkRecoveryReason } from '../networkRecoveryAutoResume.js';

export function loadHostConnectivity(overrides: Record<string, unknown> = {}) {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const segment = (startMarker: string, endMarker: string) => {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    if (start < 0 || end < 0) throw new Error('Missing connectivity wiring: ' + startMarker);
    return source.slice(start, end).replace(/^export /gm, '');
  };
  const body = transpileModule([
    segment('let activeConnectivityProbe:', 'const networkRecoveryStore ='),
    segment('export function notifyNetworkRecoveryConnectivityChange(', 'export function notifyNetworkRecoveryRemoteDeviceOnline('),
    segment('export function notifyNetworkRecoveryConnectivityConfirmed(', 'export function probeWaitingHostConnectivity('),
    'return { check: checkHostOutboundConnectivity, noteFailure: noteHostHardOfflineFailure,',
    'networkChanged: notifyNetworkRecoveryConnectivityChange,',
    'isOffline: isHostLocallyOffline, confirm: notifyNetworkRecoveryConnectivityConfirmed };',
  ].join('\n'), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const ports = {
    net: { isOnline: () => true },
    getClientEndpoint: () => 'https://sensitive-endpoint.invalid/private',
    outboundFetch: vi.fn(async () => ({ status: 200 })),
    OUTBOUND_CONNECTIVITY_PROBE_TIMEOUT_MS: 4_000,
    log: { info: vi.fn() },
    classifyNetworkRecoveryReason,
    hostHardOfflineMemory: createHardOfflineMemory({ now: () => Date.now() }),
    activeStartupAutoResumeRunner: null,
    retryUnreachableSubscriptionAccounts: vi.fn(),
    networkRecoveryAutoResume: {
      notifyConnectivityConfirmed: vi.fn(), notifyOutboundOffline: vi.fn(), notifyOutboundProbeSucceeded: vi.fn(),
      notifyNetworkChanged: vi.fn(),
    },
    ...overrides,
  };
  const host = new Function(...Object.keys(ports), body)(...Object.values(ports)) as {
    check(): Promise<boolean>;
    networkChanged(source?: 'network-change' | 'system-resume' | 'device-link-connected'): void;
    noteFailure(signals?: { message?: string; code?: string }): void;
    isOffline(): boolean;
    confirm(): void;
  };
  return { ...host, ports };
}

export function createHeldRequests() {
  const requests: Array<PromiseWithResolvers<{ status: number }>> = [];
  const outboundFetch = vi.fn(() => {
    const request = Promise.withResolvers<{ status: number }>();
    requests.push(request);
    return request.promise;
  });
  return { requests, outboundFetch };
}
