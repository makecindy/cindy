import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { Catalog, ProviderPreset } from '@cindy/model-providers';
import type { LocalCliDetection } from '../../../desktop/src/shared/localCliDetect.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

type PresetsResult = { presets: ProviderPreset[]; modelRegistry?: Catalog['modelRegistry'] };
type LocalCliScanResult = { detections: LocalCliDetection[] };

export const PROVIDER_CATALOG_RESULT_FIELDS = {
  'maker:provider:local-cli-scan': {
    result: { detections: 'required' } satisfies ResultFields<LocalCliScanResult>,
    'result.detections[]': {
      cli: 'required', providerId: 'required', installed: 'required', loggedIn: 'required', sharedWithCindy: 'required',
    } satisfies ResultFields<LocalCliDetection>,
  },
  'maker:provider:presets': {
    result: { presets: 'required', modelRegistry: 'optional' } satisfies ResultFields<PresetsResult>,
  },
} satisfies HostIpcResultFields;

export interface ProviderCatalogIpcDeps {
  providerCatalog: {
    listPresets(): ProviderPreset[];
    getModelRegistry(): Catalog['modelRegistry'];
    scanLocalCli(includeLocalPi: boolean): Promise<LocalCliDetection[]>;
    getPendingClaudeStartupProbe(): Promise<void> | undefined;
    isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
    isOwnerBoundaryPending(): boolean;
  };
}

export function providerCatalogIpcBindings(
  { providerCatalog: deps }: ProviderCatalogIpcDeps,
): Record<string, HostIpcBinding> {
  const assertCurrent = (ctx: HostIpcHandlerContext) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };

  return {
    'maker:provider:presets': (_args, ctx): PresetsResult => {
      assertCurrent(ctx);
      return { presets: deps.listPresets(), modelRegistry: deps.getModelRegistry() };
    },
    'maker:provider:local-cli-scan': async (_args, ctx): Promise<LocalCliScanResult> => {
      assertCurrent(ctx);
      const startupProbe = deps.getPendingClaudeStartupProbe();
      if (startupProbe) {
        await startupProbe;
        ctx.signal.throwIfAborted();
        assertCurrent(ctx);
      }
      try {
        return { detections: await deps.scanLocalCli(ctx.caller === 'local' && !isDeviceLinkInvoke()) };
      } catch {
        return { detections: [] };
      }
    },
  };
}
