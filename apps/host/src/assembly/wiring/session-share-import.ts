import { createSessionShareImportService, type SessionShareImportServices } from '../../agent/wave4/sessionShareImportCore.js';
import { createHostSessionShareImportPlatform } from '../../agent/wave4/sessionShareImportPlatform.js';
import type { SharedWiringServices } from './services.js';

export type SessionShareImportWiringServices = SessionShareImportServices &
  Pick<SharedWiringServices, 'listProviders' | 'currentGateway' | 'runtime'>;

export function wireSessionShareImport(ports: SessionShareImportWiringServices) {
  const platform = createHostSessionShareImportPlatform(async () =>
    (await ports.listProviders({ gateway: ports.currentGateway(), ownerId: ports.runtime.owner })).providers);
  return { sessionShareImport: createSessionShareImportService(ports, platform) };
}
