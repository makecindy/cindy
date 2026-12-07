/**
 * Host IPC bindings for the `maker-auxiliary-models` registry family:
 * - `maker:auxiliary-model-health:dismiss` / `:get`
 * - `maker:auxiliary-model-route-health:get`
 * - `maker:auxiliary-model-settings:get` / `:set` / `:test`
 *
 * Delegates to the Host process's one auxiliary-model instance (agent/auxiliary-models.ts), which
 * holds the settings, the connection test and both health trackers. `test` and `set` are writes:
 * the route refuses them while held, the proxy never replays them, and the instance stops their
 * sends and save at a hold that begins while they run.
 */

import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type {
  AuxiliaryModelHealth,
  AuxiliaryModelHealthCandidate,
  AuxiliaryModelHealthSnapshot,
} from '../../../desktop/src/shared/auxiliaryModelHealth.js';
import type {
  AuxiliaryModelOption,
  AuxiliaryModelSettings,
  AuxiliaryModelSettingsState,
  AuxiliaryModelSettingsTestResult,
} from '../../../desktop/src/shared/auxiliaryModelSettings.js';
import type { HostAuxiliaryModels } from '../agent/auxiliary-models.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerAuxiliaryModelsDeps {
  auxiliaryModels: HostAuxiliaryModels['ipc'];
}

type Option = AuxiliaryModelOption;
type Passed = Extract<AuxiliaryModelSettingsTestResult, { ok: true }>;
type Failed = Extract<AuxiliaryModelSettingsTestResult, { ok: false }>;
type ConfigIssue = Extract<AuxiliaryModelHealth, { kind: 'config' }>;
type RuntimeIssue = Extract<AuxiliaryModelHealth, { kind: 'runtime' }>;

const OPTION_FIELDS = {
  id: 'required', label: 'required', group: 'required', providerId: 'required', agentKind: 'required',
  modelId: 'required', modelName: 'required', defaultEnabled: 'optional', icon: 'optional', budget: 'required',
  subscription: 'required', routing: 'optional', agentSuffix: 'required', available: 'required', route: 'optional',
} as const satisfies ResultFields<Option>;
const ROUTE_FIELDS = { kind: 'required', name: 'required', members: 'required' } as const satisfies ResultFields<NonNullable<Option['route']>>;
const STATE_FIELDS = {
  models: 'required', isCustomized: 'required', customizedKeys: 'required', defaults: 'required', options: 'required',
} as const satisfies ResultFields<AuxiliaryModelSettingsState>;
const DEFAULTS_FIELDS = { models: 'required' } as const satisfies ResultFields<AuxiliaryModelSettings>;
const FAILED_FIELDS = {
  ok: 'required', model: 'required', reason: 'required', httpStatus: 'optional', upstreamMessage: 'optional',
} as const satisfies ResultFields<Failed>;
const PASSED_FIELDS = { ok: 'required', tested: 'required' } as const satisfies ResultFields<Passed>;
const STAMP_FIELDS = { dataOwnerId: 'required', ownerGeneration: 'required' } as const satisfies ResultFields<DataOwnerPushStamp>;
const SNAPSHOT_FIELDS = {
  reason: 'required', httpStatus: 'optional', upstreamMessage: 'optional', ownerStamp: 'required', providerId: 'required',
  auxiliaryRef: 'optional', model: 'required', sessionId: 'optional', operation: 'optional', noticeId: 'optional',
  status: 'required', errorRevision: 'optional', lastErrorAt: 'required', failureCount: 'required',
  attemptCount: 'required', failureRate: 'required', switchedToBackup: 'required',
} as const satisfies ResultFields<AuxiliaryModelHealthSnapshot>;

export const MAKER_AUXILIARY_MODELS_RESULT_FIELDS: HostIpcResultFields = {
  'maker:auxiliary-model-health:get': {
    'result|0': { status: 'required' } satisfies ResultFields<Extract<AuxiliaryModelHealth, { status: 'ok' }>>,
    'result|1': { status: 'required', kind: 'required', candidates: 'required', fallbackModel: 'optional', since: 'required' } satisfies ResultFields<ConfigIssue>,
    'result|1.candidates[]': { ref: 'required', label: 'required', issue: 'required' } satisfies ResultFields<AuxiliaryModelHealthCandidate>,
    'result|2': { status: 'required', kind: 'required', fallbackModel: 'optional', since: 'required' } satisfies ResultFields<RuntimeIssue>,
  },
  'maker:auxiliary-model-route-health:get': {
    'result[]': SNAPSHOT_FIELDS,
    'result[].ownerStamp': STAMP_FIELDS,
  },
  'maker:auxiliary-model-settings:get': {
    result: STATE_FIELDS,
    'result.defaults': DEFAULTS_FIELDS,
    'result.options[]': OPTION_FIELDS,
    'result.options[].route': ROUTE_FIELDS,
  },
  'maker:auxiliary-model-settings:set': {
    'result|0': STATE_FIELDS,
    'result|0.defaults': DEFAULTS_FIELDS,
    'result|0.options[]': OPTION_FIELDS,
    'result|0.options[].route': ROUTE_FIELDS,
    'result|1': FAILED_FIELDS,
  },
  'maker:auxiliary-model-settings:test': {
    'result|0': PASSED_FIELDS,
    'result|1': FAILED_FIELDS,
  },
};

export function makerAuxiliaryModelsIpcBindings(deps: MakerAuxiliaryModelsDeps): Record<string, HostIpcBinding> {
  return {
    'maker:auxiliary-model-health:dismiss': ([sessionId, noticeId]) => {
      deps.auxiliaryModels.dismissNotice(sessionId, noticeId);
    },
    'maker:auxiliary-model-health:get': () => deps.auxiliaryModels.readHealth(),
    'maker:auxiliary-model-route-health:get': ([sessionId]) =>
      deps.auxiliaryModels.readRouteHealth(typeof sessionId === 'string' ? sessionId : undefined),
    'maker:auxiliary-model-settings:get': () => deps.auxiliaryModels.readSettings(),
    'maker:auxiliary-model-settings:set': ([patch]) => deps.auxiliaryModels.saveSettings(patch),
    'maker:auxiliary-model-settings:test': ([patch]) => deps.auxiliaryModels.testSettings(patch),
  };
}
