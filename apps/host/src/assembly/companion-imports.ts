import { readRemoteCompanionImport, submitRemoteCompanionImport } from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { createCompanionImportProvider } from '../../../desktop/src/main/bot-import/importProvider.js';
import { createCompanionImportRemoteProvider } from '../../../desktop/src/main/bot-import/remoteResourceCore.js';
import { companionConnectionsProvider } from '../agent/companion-connections.js';
import { resumeHostCompanions } from '../ipc-bindings/companion-packages.js';
import type { CompanionProfileIpcPorts } from '../ipc-bindings/companion-profile.js';
import type { HostImRegionalProductionLifecycle } from './im-regional-production.js';

export const companionMcpProviders = [companionConnectionsProvider, createCompanionImportProvider()];
export const companionImportResource = createCompanionImportRemoteProvider({
  read: readRemoteCompanionImport, submit: submitRemoteCompanionImport,
});

export function createHostCompanionRecovery(ports: {
  profileDir: string;
  profile(): CompanionProfileIpcPorts;
  servicePath: Promise<void>;
  im: Pick<HostImRegionalProductionLifecycle, 'onTeammatesReady'>;
  isReady(): boolean;
}): () => void {
  const resume = () => {
    void ports.servicePath.then(() => ports.isReady() ? resumeHostCompanions(ports.profileDir, ports.profile()) : undefined)
      .catch(error => ports.profile().log.warn('companion invitation recovery postponed',
        { error: error instanceof Error ? error.name : typeof error }));
  };
  ports.im.onTeammatesReady(resume);
  return resume;
}
