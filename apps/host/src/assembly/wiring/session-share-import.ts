import { createSessionShareImportService, type SessionShareImportServices } from '../../agent/wave4/sessionShareImportCore.js';
import { createSessionShareExportService } from '../../agent/wave4/sessionShareExportCore.js';
import { createHostSessionShareImportPlatform } from '../../agent/wave4/sessionShareImportPlatform.js';
import type { SharedWiringServices } from './services.js';

export type SessionShareImportWiringServices = SessionShareImportServices &
  Pick<SharedWiringServices, 'listProviders' | 'currentGateway' | 'runtime' | 'hostLog'> & { readonly layout: { readonly version: string } };

export function wireSessionShareImport(ports: SessionShareImportWiringServices) {
  const platform = createHostSessionShareImportPlatform(async () =>
    (await ports.listProviders({ gateway: ports.currentGateway(), ownerId: ports.runtime.owner })).providers);
  return {
    sessionShareImport: createSessionShareImportService(ports, platform),
    sessionShareExport: createSessionShareExportService(ports, { appVersion: () => ports.layout.version }),
  };
}
