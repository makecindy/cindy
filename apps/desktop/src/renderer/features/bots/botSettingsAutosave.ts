import type { BotCapabilities, BotProfileUpdatePatch } from './botStore';
import { modelSelectionPatch } from './botModelChainPatch';
import { reconcileBotCapabilityList } from '../../../shared/botCapabilitySelection';
import { extractIpcError } from '../../../shared/ipcError';
import { readBotProfileSource, BotProfileSourceTooLong } from '../../../shared/botProfileSources';

export const BOT_SETTINGS_SAVE_WAIT_MS = 30_000;
export class BotSettingsSaveUnconfirmed extends Error {}

export function botSettingsSaveErrorKey(error: unknown): string | null {
  if (error instanceof BotSettingsSaveUnconfirmed) return 'bots.autosave.unconfirmed';
  if (error instanceof BotProfileSourceTooLong) return 'bots.profile.sourceTooLong';
  const failure = extractIpcError(error);
  if (!failure) return null;
  switch (failure.code) {
    case 'INVALID_PARAMS':
      if (/(identitySource|userContextSource) 超过长度上限/.test(failure.message)) return 'bots.profile.sourceTooLong';
      return /Model route unavailable|任务模型不可用/.test(failure.message)
        ? 'ipcError.MODEL_SELECTION_UNAVAILABLE' : 'ipcError.INVALID_PARAMS';
    case 'MODEL_SELECTION_UNAVAILABLE':
      return 'ipcError.MODEL_SELECTION_UNAVAILABLE';
    case 'DEVICE_LINK_DEVICE_OFFLINE':
    case 'DEVICE_LINK_NOT_CONNECTED':
      return 'bots.profileSaveOffline';
    case 'DEVICE_LINK_TIMEOUT':
    case 'DEVICE_LINK_DEVICE_UNRESPONSIVE':
      return 'bots.remoteSettings.saveFailed';
    case 'UNSUPPORTED_CAPABILITY':
      return 'bots.remoteSettings.unsupported';
    case 'PRECONDITION_FAILED':
      return /伙伴配置已更新/.test(failure.message) ? 'bots.remoteSettings.conflict' : 'ipcError.PRECONDITION_FAILED';
    default:
      return null;
  }
}

export interface BotSettingsPayload {
  name: string;
  description: string;
  identitySource: string;
  userContextSource: string;
  avatar: string;
  avatarColor: string;
  capabilities: BotCapabilities;
  skills: string[];
}

export interface BotSettingsDraft {
  name: string;
  description: string;
  identitySource: string;
  userContextSource: string;
  avatar: string;
  avatarColor: string;
  capabilities: BotCapabilities;
  skills: string[];
}

export function normalizeBotSettingsPayload(
  draft: BotSettingsDraft,
  fallbackName: string,
): BotSettingsPayload {
  return {
    name: draft.name.trim() || fallbackName,
    description: draft.description.trim(),
    identitySource: draft.identitySource.trim(),
    userContextSource: draft.userContextSource.trim(),
    avatar: draft.avatar,
    avatarColor: draft.avatarColor,
    capabilities: draft.capabilities,
    skills: draft.skills,
  };
}

function stringListEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!capabilityValueEqual(a[index], b[index])) return false;
  }
  return true;
}

function capabilityValueEqual(a: unknown, b: unknown): boolean {
  if ((a ?? null) === (b ?? null)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && stringListEqual(a, b);
  }
  if (
    typeof a === 'object'
    && a !== null
    && typeof b === 'object'
    && b !== null
  ) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      if (!capabilityValueEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

export function botCapabilitiesEqual(a: BotCapabilities, b: BotCapabilities): boolean {
  const keys = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const left = (a as unknown as Record<string, unknown>)[key];
    const right = (b as unknown as Record<string, unknown>)[key];
    if (!capabilityValueEqual(left, right)) return false;
  }
  return true;
}

export function botSettingsPayloadEqual(a: BotSettingsPayload, b: BotSettingsPayload): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.identitySource === b.identitySource &&
    a.userContextSource === b.userContextSource &&
    a.avatar === b.avatar &&
    a.avatarColor === b.avatarColor &&
    stringListEqual(a.skills, b.skills) &&
    botCapabilitiesEqual(a.capabilities, b.capabilities)
  );
}

export function botSettingsChanges(previous: BotSettingsPayload, next: BotSettingsPayload, includeCapabilityBaseline = false, modelSelection = false): BotProfileUpdatePatch {
  const { capabilities, ...values } = next;
  const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) =>
    !capabilityValueEqual(value, previous[key as keyof typeof values])));
  const capabilityChanges = Object.fromEntries(Object.entries(capabilities).filter(([key, value]) =>
    !capabilityValueEqual(value, previous.capabilities[key as keyof BotCapabilities])));
  if (modelSelection) {
    Object.assign(capabilityChanges, modelSelectionPatch(previous.capabilities, capabilities));
  }
  const capabilityBaseline = {
    ...('skills' in changed ? { skills: previous.skills } : {}),
    ...('mcpServers' in capabilityChanges ? { mcpServers: previous.capabilities.mcpServers } : {}),
    ...('toolsets' in capabilityChanges ? { toolsets: previous.capabilities.toolsets } : {}),
  };
  return {
    ...changed,
    ...(Object.keys(capabilityChanges).length ? { capabilities: capabilityChanges } : {}),
    ...(includeCapabilityBaseline && Object.keys(capabilityBaseline).length ? { capabilityBaseline } : {}),
  };
}

const BOT_SETTINGS_TEXT_FIELDS = ['name', 'description', 'identitySource', 'userContextSource'] as const;

export function reconcileBotSettingsDraft(
  baseline: BotSettingsPayload,
  draft: BotSettingsDraft,
  incoming: BotSettingsPayload,
  modelSelection = false,
): BotSettingsDraft {
  const normalized = normalizeBotSettingsPayload(draft, baseline.name);
  const changes = botSettingsChanges(baseline, normalized, false, modelSelection);
  const typedWhitespace = Object.fromEntries(BOT_SETTINGS_TEXT_FIELDS
    .filter((key) => draft[key] !== incoming[key] && draft[key].trim() === incoming[key])
    .map((key) => [key, draft[key]]));
  return {
    ...incoming,
    ...typedWhitespace,
    ...Object.fromEntries(Object.keys(changes)
      .filter((key) => key !== 'capabilities')
      .map((key) => [key, draft[key as keyof BotSettingsDraft]])),
    skills: reconcileBotCapabilityList(baseline.skills, draft.skills, incoming.skills),
    capabilities: {
      ...incoming.capabilities,
      ...changes.capabilities,
      mcpServers: reconcileBotCapabilityList(baseline.capabilities.mcpServers, draft.capabilities.mcpServers, incoming.capabilities.mcpServers),
      toolsets: reconcileBotCapabilityList(baseline.capabilities.toolsets, draft.capabilities.toolsets, incoming.capabilities.toolsets),
    },
  };
}

export type BotAutosaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export type BotAutosaveTrigger = 'text' | 'instant' | 'model';

export interface BotSettingsAutosaveOptions {
  textDelayMs?: number;
  instantDelayMs?: number;
  readPayload: () => BotSettingsPayload;
  readBaseline: () => BotSettingsPayload;
  commit: (payload: BotSettingsPayload, modelSelection?: boolean) => Promise<void>;
  onStatusChange?: (status: BotAutosaveStatus, error?: unknown) => void;
}

export interface BotSettingsAutosaveHandle {
  schedule(trigger: BotAutosaveTrigger): void;
  flush(): Promise<void>;
  retry(): Promise<void>;
  flushDetached(): void;
  cancel(): void;
  discard(): void;
  isDirty(): boolean;
  hasPendingModelSelection(): boolean;
}

export function createBotSettingsAutosave(
  options: BotSettingsAutosaveOptions,
): BotSettingsAutosaveHandle {
  const textDelayMs = options.textDelayMs ?? 1200;
  const instantDelayMs = options.instantDelayMs ?? 0;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let instantPending = false;
  let inFlight: Promise<void> | null = null;
  let inFlightPayload: BotSettingsPayload | null = null;
  let waitForInFlight: Promise<boolean> | null = null;
  let limitWaitUntil: ((deadline: number) => void) | null = null;
  let trailingAfterTimeout = false;
  let stopWaiting: (() => void) | null = null;
  let detached = false;
  let lastStatus: BotAutosaveStatus = 'idle';
  let modelSelectionRevision = 0;
  let savedModelSelectionRevision = 0;

  const emit = (status: BotAutosaveStatus, error?: unknown): void => {
    if (detached) return;
    lastStatus = status;
    options.onStatusChange?.(status, error);
  };

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    instantPending = false;
  };

  const isDirty = (): boolean => {
    const current = options.readPayload();
    return modelSelectionRevision !== savedModelSelectionRevision ||
      !botSettingsPayloadEqual(current, options.readBaseline()) ||
      (inFlightPayload !== null && !botSettingsPayloadEqual(current, inFlightPayload));
  };

  const commit = async (payload: BotSettingsPayload): Promise<void> => {
    const baseline = options.readBaseline();
    for (const field of ['identitySource', 'userContextSource'] as const) {
      if (payload[field] !== baseline[field]) readBotProfileSource(payload[field], field);
    }
    const revision = modelSelectionRevision;
    await options.commit(payload, revision !== savedModelSelectionRevision);
    savedModelSelectionRevision = revision;
  };

  const runNow = async (): Promise<void> => {
    const deadline = Date.now() + BOT_SETTINGS_SAVE_WAIT_MS;
    clearTimer();
    while (inFlight) {
      const pending = inFlight;
      limitWaitUntil?.(deadline);
      if (!await waitForInFlight && inFlight === pending) {
        trailingAfterTimeout = true;
        return;
      }
    }
    if (detached) return;
    let payload: BotSettingsPayload;
    try {
      payload = options.readPayload();
      if (!isDirty()) {
        if (lastStatus === 'error') emit('idle');
        return;
      }
    } catch (error) {
      emit('error', error);
      return;
    }
    emit('saving');
    let resolveWait!: (settled: boolean) => void;
    const wait = new Promise<boolean>((resolve) => { resolveWait = resolve; });
    let waiting = true;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let waitDeadline = Infinity;
    const finishWait = (settled: boolean): void => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(waitTimer);
      resolveWait(settled);
    };
    limitWaitUntil = (nextDeadline) => {
      if (!waiting || nextDeadline >= waitDeadline) return;
      waitDeadline = nextDeadline;
      clearTimeout(waitTimer);
      waitTimer = setTimeout(() => {
        emit('error', new BotSettingsSaveUnconfirmed());
        finishWait(false);
      }, Math.max(0, waitDeadline - Date.now()));
    };
    limitWaitUntil(deadline);
    stopWaiting = () => finishWait(false);
    inFlightPayload = payload;
    const attempt = (async () => {
      try {
        await commit(payload);
        emit(isDirty() ? 'idle' : 'saved');
      } catch (error) {
        emit('error', error);
      }
    })();
    inFlight = attempt;
    waitForInFlight = wait;
    void attempt.then(() => {
      clearTimeout(waitTimer);
      if (inFlight === attempt) {
        inFlight = null;
        inFlightPayload = null;
        waitForInFlight = null;
        limitWaitUntil = null;
        stopWaiting = null;
      }
      finishWait(true);
      if (trailingAfterTimeout) {
        trailingAfterTimeout = false;
        if (!detached) void runNow();
      }
    });
    await wait;
  };

  const fire = (): void => {
    timer = null;
    instantPending = false;
    void runNow();
  };

  return {
    schedule(trigger) {
      if (detached) return;
      if (trigger === 'model') modelSelectionRevision += 1;
      if (trigger !== 'text') {
        if (timer !== null) clearTimeout(timer);
        instantPending = true;
        timer = setTimeout(fire, instantDelayMs);
        return;
      }
      if (instantPending) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(fire, textDelayMs);
    },
    flush() {
      if (detached) return Promise.resolve();
      return runNow();
    },
    retry() {
      if (detached) return Promise.resolve();
      return runNow();
    },
    flushDetached() {
      if (detached) return;
      clearTimer();
      const payload = options.readPayload();
      const dirty = isDirty();
      detached = true;
      stopWaiting?.();
      if (!dirty) return;
      if (inFlight) {
        void inFlight
          .catch(() => undefined)
          .then(() => {
            const trailing = options.readPayload();
            if (!isDirty()) return;
            return commit(trailing).catch(() => undefined);
          });
        return;
      }
      void commit(payload).catch(() => undefined);
    },
    cancel() {
      clearTimer();
    },
    discard() {
      clearTimer();
      savedModelSelectionRevision = modelSelectionRevision;
    },
    isDirty,
    hasPendingModelSelection: () => modelSelectionRevision !== savedModelSelectionRevision,
  };
}
