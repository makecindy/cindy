import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import type { PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';

const maxBytes = 2 * 1024 * 1024;
const log = createLogger('pending-remote-model-choice');
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;

type Choices = { choices: Record<string, PendingAgentSwitchIntent> };

// Persist the picker inputs only. Internal recovery, authorization and execution state
// must go through the same live checks after restart as an ordinary pending switch.
function choice(raw: unknown): PendingAgentSwitchIntent | undefined {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, unknown>;
  const { targetAgentKind, targetAgentDeviceId, model, providerId, effort, fastMode, thinking, confirmedContextWindow } = value;
  if (targetAgentKind !== 'claude-code' && targetAgentKind !== 'codex' &&
      targetAgentKind !== 'pi' && targetAgentKind !== 'acp') return;
  if (typeof targetAgentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(targetAgentDeviceId) ||
      !id(model) || (providerId !== null && providerId !== undefined && !id(providerId))) return;
  return {
    targetAgentKind, targetAgentDeviceId, model,
    providerId,
    ...(value.sameAgentSelection === true ? { sameAgentSelection: true } : {}),
    ...(id(effort) ? { effort } : {}),
    ...(typeof fastMode === 'boolean' || fastMode === 'ultrafast' ? { fastMode } : {}),
    ...(typeof thinking === 'boolean' ? { thinking } : {}),
    ...(typeof confirmedContextWindow === 'number' && Number.isSafeInteger(confirmedContextWindow) &&
      confirmedContextWindow > 0 ? { confirmedContextWindow } : {}),
  };
}

function normalize(raw: unknown): Choices {
  const input = (raw as Partial<Choices> | null)?.choices;
  const choices: Choices['choices'] = Object.create(null);
  for (const [sessionId, value] of Object.entries(input ?? {})) {
    const parsed = choice(value);
    if (id(sessionId) && parsed) choices[sessionId] = parsed;
  }
  return { choices };
}

export function createPendingRemoteModelChoiceStore(options: {
  scopeKey(): string | null;
  filePath(): string;
}) {
  const file = createOverrideSettingsFile<Choices>({
    filePath: options.filePath, scopeKey: () => options.scopeKey() ?? '',
    defaults: { choices: {} }, normalize, log, label: 'pending remote model choice',
    maxBytes, preserveUnreadableFile: true, logLoadedValue: false, logReadErrorDetails: false,
  });
  const readIfPresent = async (path: string): Promise<Buffer | null> => {
    try {
      const bytes = await readBoundedFileNoFollow(path, maxBytes);
      if (!bytes) throw new Error('Pending model choices are unreadable');
      return bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  return {
    scopeKey: options.scopeKey,
    async read(): Promise<Choices['choices']> {
      const path = options.filePath();
      try {
        const bytes = await readIfPresent(path) ?? await readIfPresent(path + '.bak');
        return normalize(bytes ? JSON.parse(bytes.toString('utf8')) : null).choices;
      } catch (error) {
        log.warn('pending remote model choices could not be read', { error: error instanceof Error ? error.name : 'unknown' });
        return {};
      }
    },
    async write(sessionId: string, intent: PendingAgentSwitchIntent | undefined, assertCurrent: () => void): Promise<void> {
      const saved = choice(intent);
      if (!id(sessionId) || (intent && !saved)) throw new Error('Invalid pending remote model choice');
      await file.commitAtomic(({ value }) => {
        const choices: Choices['choices'] = Object.assign(Object.create(null), value.choices);
        if (saved) choices[sessionId] = saved;
        else delete choices[sessionId];
        return { set: { choices } };
      }, { assertCurrent });
    },
  };
}
