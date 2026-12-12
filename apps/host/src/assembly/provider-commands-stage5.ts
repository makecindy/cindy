import { receivedProviderCatalogs } from '../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import { applyProviderMemoryCommand } from '../../../desktop/src/main/maker-ipc/providerCredentialCommandsCore.js';
import { probeProviderDeployment } from '../../../desktop/src/main/maker-host/providerProbeCommandsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Memory = Parameters<typeof applyProviderMemoryCommand>[0];
type CatalogPorts = Parameters<typeof receivedProviderCatalogs>[1];
type Detection = Parameters<typeof probeProviderDeployment>;

export interface ProviderDocumentScope {
  owner: string;
  generation: number;
  realm: string;
  document: string;
}

export function attachProviderCommandDocument(
  readScope: () => ProviderDocumentScope | null,
  assertAdmission: () => void,
  ports: {
    publishMemory: (snapshot: Memory) => void;
    catalogs?: () => Omit<CatalogPorts, 'assertOwner'>;
    probe?: { outbound: Detection[2]; catalog: Detection[3] };
  },
) {
  assertAdmission();
  const current = readScope();
  if (!current?.owner || !current.document || !current.realm)
    throwIpcError('PRECONDITION_FAILED', 'Provider document unavailable');
  const original = { ...current };
  const assertCurrent = () => {
    assertAdmission();
    const scope = readScope();
    if (scope?.owner !== original.owner || scope.generation !== original.generation
      || scope.realm !== original.realm || scope.document !== original.document)
      throwIpcError('PRECONDITION_FAILED', 'Provider document changed');
  };
  return {
    syncMemory(snapshot: Memory) {
      applyProviderMemoryCommand(snapshot, assertCurrent, ports.publishMemory);
    },
    async receivedCatalogs(includeCatalog: boolean) {
      assertCurrent();
      if (!ports.catalogs) throwIpcError('PRECONDITION_FAILED', 'Provider sharing executor required');
      const result = await receivedProviderCatalogs([{ includeCatalog }], { ...ports.catalogs(), assertOwner: assertCurrent });
      assertCurrent();
      return result;
    },
    async detect(baseUrl: string, signal: AbortSignal) {
      assertCurrent();
      const probe = ports.probe;
      if (!probe) throwIpcError('PRECONDITION_FAILED', 'Provider outbound executor required');
      const guarded: typeof fetch = (url, init) => {
        assertCurrent();
        signal.throwIfAborted();
        return probe.outbound(url, init);
      };
      const result = await probeProviderDeployment({ agent: 'pi', baseUrl, authMethod: 'none' }, signal, guarded, probe.catalog);
      assertCurrent();
      signal.throwIfAborted();
      return result;
    },
  };
}
