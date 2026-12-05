/**
 * Host IPC bindings for the `maker-pi-packages` registry family:
 * - `maker:pi-packages:list`
 * - `maker:pi-packages:mutate`
 */

import type { Maker, PiPackageCommandDiagnostic } from '@cindy/maker-core';
import type {
  PiPackageListResult,
  PiPackageMutationRequest,
  PiPackageMutationResult,
  PiPackageResourceView,
  PiPackageRuntimeRequirement,
  PiPackageView,
} from '../../../desktop/src/shared/piPackages.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  piPackageCommandDiagnostic,
  piPackageMutationFailureCategory,
} from '../../../desktop/src/main/maker-host/pi-package-diagnostic.js';
import {
  issuePiPackageMutationGrant,
  piPackageMutationNeedsGrant,
} from '../../../desktop/src/main/maker-host/pi-package-mutation-grant.js';
import { invalidateLocalPiPackageRuntimes } from '../../../desktop/src/main/maker-host/pi-package-runtime-invalidation.js';
import type { PiPackageRuntimeInvalidationPhase } from '../../../desktop/src/main/maker-host/piPackageStoreCore.js';
import {
  runPiPackageListIpcBoundary,
  runPiPackageMutationIpcBoundary,
} from '../../../desktop/src/main/maker-ipc/piPackageMutationIpc.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostPiPackages } from '../agent/pi-packages.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

const log = createLogger('host-ipc-pi-packages');
const MUTATION_TARGET_RE = /^cindy-pi-package:[a-f0-9]{64}$/;

export interface HostPiPackagesIpcPort {
  store: Pick<
    ReturnType<typeof createHostPiPackages>['store'],
    'listPiPackages' | 'mutatePiPackage' | 'piPackageMutationMayHaveChangedState'
  >;
  getMaker(): Maker | null;
}

export interface MakerPiPackagesDeps {
  getPiPackages(): HostPiPackagesIpcPort | null;
  assertWritable(): void;
}

const PI_PACKAGE_RESOURCE_FIELDS = {
  kind: 'required',
  name: 'required',
  compatibility: 'required',
  compatibilityIssues: 'optional',
  detectedApis: 'optional',
} as const satisfies ResultFields<PiPackageResourceView>;

const PI_PACKAGE_RUNTIME_REQUIREMENT_FIELDS = {
  packageName: 'required',
  range: 'required',
  currentVersion: 'optional',
  compatible: 'required',
  reason: 'optional',
} as const satisfies ResultFields<PiPackageRuntimeRequirement>;

const PI_PACKAGE_VIEW_FIELDS = {
  source: 'required',
  mutationTarget: 'optional',
  name: 'required',
  version: 'optional',
  enabled: 'required',
  manageable: 'optional',
  canToggle: 'optional',
  requiresExtensionApproval: 'optional',
  resources: 'required',
  runtimeRequirements: 'optional',
  warning: 'optional',
} as const satisfies ResultFields<PiPackageView>;

const PI_PACKAGE_DIAGNOSTIC_FIELDS = {
  phase: 'required',
  outcome: 'required',
  command: 'optional',
  exitCode: 'optional',
  nativeCode: 'optional',
  signal: 'optional',
  reason: 'required',
  recovery: 'required',
} as const satisfies ResultFields<PiPackageCommandDiagnostic>;

const PI_PACKAGE_LIST_RESULT_FIELDS = {
  available: 'required',
  packages: 'required',
} as const satisfies ResultFields<PiPackageListResult>;

const PI_PACKAGE_MUTATION_RESULT_FIELDS = {
  available: 'required',
  packages: 'required',
  changed: 'required',
  nativeCommandSucceeded: 'optional',
  diagnostics: 'optional',
  affectedPackage: 'optional',
  projectionUnavailable: 'optional',
  runtimeConvergence: 'optional',
} as const satisfies ResultFields<PiPackageMutationResult>;

export const MAKER_PI_PACKAGES_RESULT_FIELDS: HostIpcResultFields = {
  'maker:pi-packages:list': {
    result: PI_PACKAGE_LIST_RESULT_FIELDS,
    'result.packages[]': PI_PACKAGE_VIEW_FIELDS,
    'result.packages[].resources[]': PI_PACKAGE_RESOURCE_FIELDS,
    'result.packages[].runtimeRequirements[]': PI_PACKAGE_RUNTIME_REQUIREMENT_FIELDS,
  },
  'maker:pi-packages:mutate': {
    result: PI_PACKAGE_MUTATION_RESULT_FIELDS,
    'result.packages[]': PI_PACKAGE_VIEW_FIELDS,
    'result.packages[].resources[]': PI_PACKAGE_RESOURCE_FIELDS,
    'result.packages[].runtimeRequirements[]': PI_PACKAGE_RUNTIME_REQUIREMENT_FIELDS,
    'result.diagnostics[]': PI_PACKAGE_DIAGNOSTIC_FIELDS,
    'result.affectedPackage': PI_PACKAGE_VIEW_FIELDS,
    'result.affectedPackage.resources[]': PI_PACKAGE_RESOURCE_FIELDS,
    'result.affectedPackage.runtimeRequirements[]': PI_PACKAGE_RUNTIME_REQUIREMENT_FIELDS,
  },
};

export function makerPiPackagesIpcBindings(
  deps: MakerPiPackagesDeps,
): Record<string, HostIpcBinding> {
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);

  const requirePiPackages = (): HostPiPackagesIpcPort => {
    const piPackages = deps.getPiPackages();
    if (!piPackages) {
      throwIpcError('PRECONDITION_FAILED', 'Host Pi runtime is not ready');
    }
    return piPackages;
  };

  return {
    'maker:pi-packages:list': async () => {
      const piPackages = requirePiPackages();
      return runPiPackageListIpcBoundary(
        () => piPackages.store.listPiPackages(),
        t('settings.piPackages.loadFailed'),
        (error) => {
          log.warn('Pi extension list failed', {
            message: error instanceof Error ? error.message : String(error),
          });
        },
      );
    },

    'maker:pi-packages:mutate': async ([raw]) => {
      deps.assertWritable();
      const payload = raw as PiPackageMutationRequest;
      if (payload.mutationTarget !== undefined && !MUTATION_TARGET_RE.test(payload.mutationTarget)) {
        throwIpcError('INVALID_PARAMS', 'invalid Pi extension mutation target');
      }
      const piPackages = requirePiPackages();
      const request: PiPackageMutationRequest = {
        action: payload.action,
        source: payload.source,
        ...(typeof payload.mutationTarget === 'string' ? { mutationTarget: payload.mutationTarget } : {}),
        ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
      };
      return runPiPackageMutationIpcBoundary(
        async () => {
          let runtimesInvalidated = false;
          let runtimeConvergencePartial = false;
          const invalidateRuntimes = async (
            phase: PiPackageRuntimeInvalidationPhase = 'commit',
          ): Promise<void> => {
            if (runtimesInvalidated && phase === 'commit') return;
            runtimesInvalidated = true;
            const maker = piPackages.getMaker();
            if (!maker) return;
            try {
              const invalidation = await invalidateLocalPiPackageRuntimes(maker, {
                afterCurrentTurn:
                  request.action !== 'remove'
                  && !(request.action === 'set-enabled' && request.enabled === false),
                failureEvent: () => ({
                  type: 'text',
                  source: 'pi',
                  data: { isFinal: true, text: t('settings.piPackages.failure.runtimeRetirementFailed') },
                }),
              });
              if (invalidation.failedSessionIds.length > 0) {
                runtimeConvergencePartial = true;
                log.warn('Pi package changed but some local runtimes did not close', {
                  failedSessionIds: invalidation.failedSessionIds,
                });
              }
            } catch {
              runtimeConvergencePartial = true;
              log.warn('Pi package changed but local runtime invalidation failed', {
                failureCategory: 'runtime-invalidation-failed',
                recoveryAction: 'restart-cindy',
              });
            }
          };

          try {
            const mutationHooks = { onRuntimeInvalidationPublished: invalidateRuntimes };
            const result = !piPackageMutationNeedsGrant(request)
              ? await piPackages.store.mutatePiPackage(request, undefined, mutationHooks)
              : await piPackages.store.mutatePiPackage(
                  request,
                  issuePiPackageMutationGrant(request),
                  mutationHooks,
                );
            await invalidateRuntimes();
            return runtimeConvergencePartial
              ? { ...result, runtimeConvergence: 'partial' as const }
              : result;
          } catch (error) {
            if (piPackages.store.piPackageMutationMayHaveChangedState(error)) {
              await invalidateRuntimes();
            }
            throw error;
          }
        },
        (error) =>
          piPackageMutationFailureCategory(error) === 'state-unavailable'
            ? t('settings.piPackages.failure.stateUnavailable')
            : t('settings.piPackages.operationFailed'),
        (error) => {
          log.warn('Pi extension mutation failed', {
            action: request.action,
            failureCategory: piPackageMutationFailureCategory(error),
            diagnostic: piPackageCommandDiagnostic(error),
            mayHaveChangedState: piPackages.store.piPackageMutationMayHaveChangedState(error),
          });
        },
      );
    },
  };
}
