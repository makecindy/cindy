import type { SetupSnapshot } from '@cindy/device-link';
import { SETUP_HOST_EXECUTION_CHANNEL } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';
import { SETUP_MIGRATION_SECRETS_KEY, type SetupMigrationProgress, type SetupMigrationResult } from '../../shared/setupMigration.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { createSetupApplyFence, SetupWriterBinding } from './setupApplyWriterCore.js';

export const SETUP_HOST_EXECUTION_VERSION = 8;
export const SETUP_HOST_EXECUTION_SELECTION = 'local-skills';
export { SETUP_HOST_EXECUTION_CHANNEL };

export const SETUP_PROFILE_WRITERS = ['appearance', 'lspMode', 'browserBackend'] as const;
const PROFILE_WRITER_KEYS: ReadonlySet<string> = new Set(SETUP_PROFILE_WRITERS.map(id => `settings:${id}`));

export const SETUP_HOST_SETTINGS_GROUPS = [
  ...SETUP_PROFILE_WRITERS,
  'agentResource', 'compaction', 'gitSafety', 'modelCatalogOverrides', 'modelPriceOverrides',
  'modelVisibility', 'pluginEnginePrefs', 'providerOrder', 'sessionRuntimeFallback', 'silentEncryptedRetry',
  'subagentModels',
] as const;

export const SETUP_HOST_V5_SETTINGS_GROUPS = ['auxiliaryModels', 'collaboration', 'memory', 'silentStopAutoResume'] as const;

export const SETUP_HOST_V8_SETTINGS_GROUPS = ['goal', 'pluginConcurrency', 'providerFastPolicy', 'sharedGlobalSkills'] as const;

const HOST_SETTINGS_KEYS: ReadonlySet<string> = new Set(SETUP_HOST_SETTINGS_GROUPS.map(id => `settings:${id}`));
const HOST_V5_SETTINGS_KEYS: ReadonlySet<string> = new Set(SETUP_HOST_V5_SETTINGS_GROUPS.map(id => `settings:${id}`));
const HOST_V8_SETTINGS_KEYS: ReadonlySet<string> = new Set(SETUP_HOST_V8_SETTINGS_GROUPS.map(id => `settings:${id}`));

export function isSetupHostV8SettingsKey(key: unknown): key is string {
  return typeof key === 'string' && HOST_V8_SETTINGS_KEYS.has(key);
}

export function isSetupHostSkill(item: { state: string; localTransfer?: true },
  version: number = SETUP_HOST_EXECUTION_VERSION): boolean {
  return item.state === 'ready' && (item.localTransfer === true || version >= 3);
}

export function isSetupHostSettingsKey(key: string, version: number = SETUP_HOST_EXECUTION_VERSION): boolean {
  if (PROFILE_WRITER_KEYS.has(key)) return version >= 6;
  return (version >= 4 && HOST_SETTINGS_KEYS.has(key)) || (version >= 5 && HOST_V5_SETTINGS_KEYS.has(key)) ||
    (version >= 8 && HOST_V8_SETTINGS_KEYS.has(key));
}

export function isSetupHostSettings(item: { key: string; state: string },
  version: number = SETUP_HOST_EXECUTION_VERSION): boolean {
  return item.state === 'ready' && isSetupHostSettingsKey(item.key, version);
}

export function isSetupHostTransferItemKey(key: unknown): key is string {
  return typeof key === 'string' && (key === SETUP_MIGRATION_SECRETS_KEY || key.startsWith('plugin:') ||
    key.startsWith('ssh:') || key.startsWith('provider:') || key.startsWith('mcp:'));
}

export function isSetupHostExecutionKey(key: unknown): key is string {
  return typeof key === 'string' && (key.startsWith('skill:') || HOST_SETTINGS_KEYS.has(key) ||
    HOST_V5_SETTINGS_KEYS.has(key) || HOST_V8_SETTINGS_KEYS.has(key) || isSetupHostTransferItemKey(key));
}

function supportedAt(key: string, version: number) {
  return key.startsWith('skill:') || isSetupHostSettingsKey(key, version) || (version >= 7 && isSetupHostTransferItemKey(key));
}

export type SetupHostExecutionRequest = {
  planId: string;
  deviceId: string;
  name: string;
  snapshot: SetupSnapshot;
  keys: readonly string[];
  approvedPlugins: readonly { key: string; consent: string }[];
  transferKeys: readonly string[];
  continues: boolean;
};

type Op = Record<string, unknown>;

function expired(): never {
  throw createIpcError('SETUP_PLAN_EXPIRED', 'Original migration window required');
}

const PHASES = new Set(['running', 'done', 'skipped', 'failed']);

export function createSetupWindowHandoff(input: {
  fence: Pick<ReturnType<typeof createSetupApplyFence>, 'seal'>;
  binding: SetupWriterBinding;
  request: SetupHostExecutionRequest;
  deferToDesktop(keys: readonly string[]): void;
  current(): void;
  sameRoot(root: unknown, profile: unknown): void;
  progress(progress: SetupMigrationProgress): void;
  consent?: GhostInstallConsentPrompt;
  cancelSignal?: AbortSignal;
}) {
  const { request } = input;
  if (!request.keys.length || new Set(request.keys).size !== request.keys.length ||
      request.keys.some(key => !isSetupHostExecutionKey(key))) expired();
  const profileKeys = request.keys.filter(key => PROFILE_WRITER_KEYS.has(key));
  let version: number | undefined;
  let keys = request.keys;
  let offer: string | undefined;
  let finished: SetupMigrationResult[] | undefined;
  const offered = (op: Op) => {
    if (!offer || op.offer !== offer || op.planId !== request.planId || finished) expired();
  };
  return {
    get results() { return finished; },
    get skipped() { return version !== undefined && version < 6 ? profileKeys : []; },
    get offer() { return offer; },
    async answer(op: Op, signal?: AbortSignal): Promise<unknown> {
      input.current();
      switch (op.action) {
        case 'capabilities': {
          if (version !== undefined) expired();
          const maximum = typeof op.maxVersion === 'number' ? op.maxVersion : 4;
          const items = request.keys.filter(isSetupHostTransferItemKey);
          if (maximum < 7 && items.length) {
            const moving = new Set(items);
            if (items.some(key => request.transferKeys.includes(key))) {
              for (const key of request.transferKeys) moving.add(key);
            }
            if (!request.keys.some(key => !moving.has(key) && supportedAt(key, maximum))) {
              version = SETUP_HOST_EXECUTION_VERSION;
              return { setupHostExecution: version, ...(input.cancelSignal ? { cancelApproval: true } : {}) };
            }
            input.deferToDesktop(request.keys.filter(key => moving.has(key)));
          }
          const supported = request.keys.some(key => supportedAt(key, maximum));
          if (supported && maximum < 8) {
            const deferred = request.keys.filter(key => HOST_V8_SETTINGS_KEYS.has(key));
            if (deferred.length) input.deferToDesktop(deferred);
          }
          if (supported && maximum < 5) {
            const deferred = request.keys.filter(key => HOST_V5_SETTINGS_KEYS.has(key));
            if (deferred.length) input.deferToDesktop(deferred);
          }
          keys = supported && maximum < 6 ? request.keys.filter(key => !PROFILE_WRITER_KEYS.has(key)) : request.keys;
          version = keys.some(key => HOST_V8_SETTINGS_KEYS.has(key)) ? SETUP_HOST_EXECUTION_VERSION
            : keys.some(isSetupHostTransferItemKey) ? 7
            : keys.some(key => PROFILE_WRITER_KEYS.has(key)) ? 6
            : keys.some(key => HOST_V5_SETTINGS_KEYS.has(key)) ? 5 : 4;
          return { setupHostExecution: version, ...(input.cancelSignal ? { cancelApproval: true } : {}) };
        }
        case 'handoff': {
          if (!version || offer || op.planId !== request.planId || op.version !== version ||
              (keys.length > 1 && op.selection !== SETUP_HOST_EXECUTION_SELECTION)) expired();
          input.sameRoot(op.root, op.profile);
          input.current();
          const sealed = await input.fence.seal(input.binding, input.current);
          offer = sealed.offer;
          input.current();
          return { offer, token: sealed.token, deviceId: request.deviceId, name: request.name,
            snapshot: request.snapshot, keys: [...keys], continues: request.continues,
            ...(version >= 7 ? { approvedPlugins: request.approvedPlugins.filter(entry => keys.includes(entry.key)) } : {}) };
        }
        case 'consent': {
          offered(op);
          const consent = op.request;
          if (version! < 7 || !keys.some(key => key.startsWith('plugin:')) || !consent || typeof consent !== 'object') expired();
          if (!input.consent) return { planId: request.planId, allowed: false };
          const allowed = await input.consent(structuredClone(consent) as Parameters<GhostInstallConsentPrompt>[0]);
          input.current();
          offered(op);
          return { planId: request.planId, allowed: allowed === true };
        }
        case 'check':
          offered(op);
          return { planId: request.planId };
        case 'wait-cancel': {
          offered(op);
          const cancelSignal = input.cancelSignal;
          if (!cancelSignal) return { planId: request.planId, cancelled: false };
          if (cancelSignal.aborted) return { planId: request.planId, cancelled: true };
          if (signal?.aborted) return { planId: request.planId, cancelled: false };
          return new Promise((resolve) => {
            let done = false;
            const settle = (cancelled: boolean) => {
              if (done) return;
              done = true;
              cancelSignal.removeEventListener('abort', onCancel);
              signal?.removeEventListener('abort', onDone);
              resolve({ planId: request.planId, cancelled });
            };
            const onCancel = () => settle(true);
            const onDone = () => settle(false);
            cancelSignal.addEventListener('abort', onCancel, { once: true });
            signal?.addEventListener('abort', onDone, { once: true });
          });
        }
        case 'progress': {
          offered(op);
          const progress = op.progress as SetupMigrationProgress;
          if (!progress || typeof progress !== 'object' || !PHASES.has(progress.phase)) expired();
          input.progress(structuredClone(progress));
          return { planId: request.planId };
        }
        case 'finished': {
          offered(op);
          const results = op.results as SetupMigrationResult[];
          if (!Array.isArray(results) || results.some(item => !keys.includes(item?.key))) expired();
          finished = structuredClone(results);
          return { planId: request.planId };
        }
        default:
          return expired();
      }
    },
  };
}
