import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { ownerScopedPath } from '../ownerContext.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

const log = desktopMakerLogger.child('buddy-context-window-default');

export interface BuddyContextWindowDefaults {
  contextWindowBudget: number | null;
}

const DEFAULTS: BuddyContextWindowDefaults = { contextWindowBudget: null };

function normalize(raw: unknown): BuddyContextWindowDefaults {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  return { contextWindowBudget: normalizeContextWindowBudget(record.contextWindowBudget) };
}

const store = createOverrideSettingsFile<BuddyContextWindowDefaults>({
  filePath: () => ownerScopedPath('buddy-context-window-default.json'),
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'buddy-context-window-default',
  maxBytes: 64 * 1024,
  preserveUnreadableFile: true,
});

export function readBuddyContextWindowDefault(): number | null {
  try {
    store.invalidateIfChanged();
    return store.read().contextWindowBudget;
  } catch (error) {
    log.warn('buddy context window default read failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function writeBuddyContextWindowDefault(value: unknown): Promise<number | null> {
  const next = normalizeContextWindowBudget(value);
  if (next === null) await store.commitAtomic({ clear: ['contextWindowBudget'] });
  else await store.writePatchAtomic({ contextWindowBudget: next }, { preserveDefaults: true });
  const state = store.readState();
  log.info('buddy context window default written', { customized: state.isCustomized });
  return state.value.contextWindowBudget;
}
