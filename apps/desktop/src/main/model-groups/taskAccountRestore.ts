import { activeOwnerScopeKey } from '../appSessionState.js';
import type { OverrideSettingsFile } from '../maker-host/override-settings-file.js';

export type TaskAccountLookup = 'here' | 'elsewhere' | 'removed';

export type OnTaskAccountReplaced = (restore: () => Promise<void>) => void;

export interface TaskAccountBindingOptions {
  replace?: boolean;
  onReplaced?: OnTaskAccountReplaced;
  assertCurrent?: () => void;
  sdkSessionId?: string | null;
  prepareChange?: () => Promise<boolean>;
}

export function needsAccountRecovery(
  accountId: string, task: string | undefined, native: string | undefined,
): boolean {
  return (native ?? task) !== accountId || (task !== undefined && task !== accountId);
}

export function taskAccountRestore<Binding extends { accountId: string; via?: string }>(
  store: Pick<OverrideSettingsFile<{ bindings: Record<string, Binding> }>, 'updateAtomic'>,
  bindings: Record<string, Binding>,
  key: string,
  accountId: string,
  via: string | undefined,
  assertCurrent?: () => void,
): () => Promise<void> {
  const owner = activeOwnerScopeKey();
  const previous = bindings[key];
  return async () => {
    if (owner !== activeOwnerScopeKey()) return;
    await store.updateAtomic(({ value }) => {
      const current = value.bindings[key];
      if (owner !== activeOwnerScopeKey() || current?.accountId !== accountId || current.via !== via) return null;
      const next = { ...value.bindings };
      if (previous) next[key] = previous;
      else delete next[key];
      return { bindings: next };
    }, { assertWritable: assertCurrent });
  };
}
