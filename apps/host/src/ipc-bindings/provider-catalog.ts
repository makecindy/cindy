/**
 * Host IPC bindings for the `provider-catalog` family:
 * - `maker:provider:local-cli-scan`
 * - `maker:provider:presets`
 *
 * Both are reads of state the Host already owns: its active catalog (presets, model registry) and
 * the machine's agent CLI logins. The scan is advisory, so a probe failure degrades to an empty
 * list exactly as on the Desktop. Neither channel writes, and reads stay available during a
 * desktop handover.
 */

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { Catalog, ProviderPreset } from '@cindy/model-providers';
import type { LocalCliDetection } from '../../../desktop/src/shared/localCliDetect.js';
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
    scanLocalCli(): Promise<LocalCliDetection[]>;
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
        return { detections: await deps.scanLocalCli() };
      } catch {
        return { detections: [] };
      }
    },
  };
}
