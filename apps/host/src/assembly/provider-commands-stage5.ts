import { receivedProviderCatalogs } from '../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import { applyProviderMemoryCommand } from '../../../desktop/src/main/maker-ipc/providerCredentialCommandsCore.js';
import { probeProviderDeployment } from '../../../desktop/src/main/maker-host/providerProbeCommandsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Memory = Parameters<typeof applyProviderMemoryCommand>[0];
type CatalogPorts = Parameters<typeof receivedProviderCatalogs>[1];
type Detection = Parameters<typeof probeProviderDeployment>;

export async function detectProviderForDocument(spec: Detection[0], signal: AbortSignal,
  probe: { outbound: Detection[2]; catalog: Detection[3] }, admit: () => void, reply: () => void) {
  admit();
  signal.throwIfAborted();
  const guarded: typeof fetch = (url, init) => {
    admit();
    signal.throwIfAborted();
    return probe.outbound(url, init);
  };
  const result = await probeProviderDeployment(spec, signal, guarded, probe.catalog);
  reply();
  signal.throwIfAborted();
  return result;
}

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
  assertDelivery = assertAdmission,
) {
  assertAdmission();
  const current = readScope();
  if (!current?.owner || !current.document || !current.realm)
    throwIpcError('PRECONDITION_FAILED', 'Provider document unavailable');
  const original = { ...current };
  const assertCurrent = (check = assertAdmission) => {
    check();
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
    async detect(input: string | Detection[0], signal: AbortSignal) {
      assertCurrent();
      const probe = ports.probe;
      if (!probe) throwIpcError('PRECONDITION_FAILED', 'Provider outbound executor required');
      const spec = typeof input === 'string' ? { agent: 'pi' as const, baseUrl: input, authMethod: 'none' as const } : input;
      return detectProviderForDocument(spec, signal, probe, assertCurrent, () => assertCurrent(assertDelivery));
    },
  };
}
