import { createProviderDiagnostics, type ProviderDiagnosticPorts } from './providerDiagnosticsCore.js';
import { outboundFetch } from './outbound-fetch.desktop.js';

export { buildProbeRequest } from './providerDiagnosticsCore.js';
export type { ProviderProbeSpec, ProviderTestInput, ProviderTestResult } from './providerDiagnosticsCore.js';

let readKey: ProviderDiagnosticPorts['keyReader'] = () => null;
let readToken: ProviderDiagnosticPorts['oauthProbeTokenReader'] = () => null;

export function setDiagnosticsKeyReader(reader: typeof readKey): void { readKey = reader; }
export function setDiagnosticsOAuthTokenReader(reader: typeof readToken): void { readToken = reader; }

export const { resolveSavedProbeSpec, runProviderProbe, testProviderConnection } = createProviderDiagnostics({
  outboundFetch, keyReader: (id, agent) => readKey(id, agent), oauthProbeTokenReader: id => readToken(id),
});
