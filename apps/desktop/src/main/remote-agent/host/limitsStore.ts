import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../appSessionState.js';
import { createLogger } from '../../logger.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { captureProviderManagementScope } from '../../provider-group/managementScope.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import {
  DEFAULT_REMOTE_AGENT_LIMITS,
  effectiveGuestHomeRetentionDays,
  isRemoteAgentLimits,
  isRemoteAgentLimitsPatch,
  type RemoteAgentLimits,
} from '../../../shared/remoteAgentLimits.js';

const listeners = new Set<() => void>();

export function onRemoteAgentLimitsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyRemoteAgentLimitsChanged(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { }
  }
}

const store = createOverrideSettingsFile<RemoteAgentLimits>({
  filePath: () => ownerScopedUserDataPath('remote-agent-limits.json'),
  scopeKey: () => { captureProviderManagementScope(); return activeOwnerScopeKey(); },
  defaults: DEFAULT_REMOTE_AGENT_LIMITS,
  normalize: raw => {
    if (!isRemoteAgentLimits(raw)) return { ...DEFAULT_REMOTE_AGENT_LIMITS };
    const effectiveDays = effectiveGuestHomeRetentionDays(raw);
    const guestHomeRetentionEnabled = effectiveDays !== null;
    return {
      perDevice: raw.perDevice,
      total: raw.total,
      ...(raw.ownerPerDevice !== undefined ? { ownerPerDevice: raw.ownerPerDevice } : {}),
      ...(raw.ownerTotal !== undefined ? { ownerTotal: raw.ownerTotal } : {}),
      idleMinutes: raw.idleMinutes ?? DEFAULT_REMOTE_AGENT_LIMITS.idleMinutes,
      guestHomeRetentionEnabled,
      guestHomeRetentionDays: effectiveDays ?? (raw.guestHomeRetentionDays ?? DEFAULT_REMOTE_AGENT_LIMITS.guestHomeRetentionDays),
    };
  },
  log: createLogger('remote-agent:limits'),
  label: 'remote-agent-limits',
  preserveUnreadableFile: true,
});

export function readRemoteAgentLimitsState() {
  store.invalidateIfChanged();
  return store.readState();
}

export async function saveRemoteAgentLimits(
  value: Partial<RemoteAgentLimits> | null,
  assertWritable?: () => void,
): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  if (value === null) await store.resetAtomic({ assertWritable });
  else {
    if (!isRemoteAgentLimitsPatch(value)) throwIpcError('INVALID_PARAMS', 'Invalid remote task limits');
    await store.updateAtomic(current => {
      if (!isRemoteAgentLimits({ ...current.value, ...value })) throwIpcError('INVALID_PARAMS', 'Invalid remote task limits');
      return value;
    }, { preserveDefaults: true, assertWritable });
  }
  assertCurrent();
  notifyRemoteAgentLimitsChanged();
}
