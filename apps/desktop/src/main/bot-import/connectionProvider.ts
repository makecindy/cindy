import { resolveLiziMcpSessionContext, type LiziMcpSessionContext } from '@cindy/mcps';
import { createCompanionConnectionsProviderCore } from './connectionProviderCore.js';
import { continueCompanionImport, getCompanionImportSetupStatus, useCindyImportSettings } from './host.js';
import {
  companionEnvironmentStore, readCompanionSessionDiscovery, readCompanionSessionEnvironment, readCompanionSessionScope,
} from './runtime.js';

export { COMPANION_CONNECTIONS_MCP_NAME } from './connectionProviderCore.js';

export async function readCompanionConnectionsAvailability(context: LiziMcpSessionContext): Promise<string | null> {
  const session = resolveLiziMcpSessionContext(context);
  const scope = session.sessionId ? await readCompanionSessionDiscovery(session.sessionId) : undefined;
  return scope ? null : 'not-applicable-without-companion-environment';
}

export const createCompanionConnectionsProvider = () => createCompanionConnectionsProviderCore({
  runtime: {
    readCompanionSessionDiscovery: id => readCompanionSessionDiscovery(id),
    readCompanionSessionEnvironment: id => readCompanionSessionEnvironment(id),
    readCompanionSessionScope: id => readCompanionSessionScope(id),
  },
  skills: { readResource: (...args) => companionEnvironmentStore.readResource(...args) },
  setup: { status: getCompanionImportSetupStatus, useCindySettings: useCindyImportSettings, retry: continueCompanionImport },
});
