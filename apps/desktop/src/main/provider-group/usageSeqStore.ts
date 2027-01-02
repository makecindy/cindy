import { runDesktopProviderWork } from './writeBarrierCore.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

interface SeqFile {
  seq: number;
}

function normalize(raw: unknown): SeqFile {
  const value = (raw as Partial<SeqFile> | null)?.seq;
  return { seq: typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0 };
}

const log = desktopMakerLogger.child('provider-group');
const store = createOverrideSettingsFile<SeqFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-usage-seq.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { seq: 0 },
  normalize,
  log,
  label: 'provider-group-usage-seq',
  maxBytes: 4 * 1024,
});

export function readProviderGroupUsageSeq(): number {
  store.invalidateIfChanged();
  return store.read().seq;
}

export function writeProviderGroupUsageSeq(seq: number): void {
  void runDesktopProviderWork(() => store.updateAtomic((current) => ({ seq: Math.max(current.value.seq, seq) }))).catch((error: unknown) => {
    log.warn('provider group: saving usage report sequence failed', { error: error instanceof Error ? error.message : String(error) });
  });
}

export const __testing = { normalize };
