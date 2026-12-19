import { useCallback, useState } from 'react';
import type { ProviderView } from '@cindy/model-providers';
import type { Effort } from '@/lib/userPreferences.types';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resolveSshSessionModelSelection } from './sshSessionModelSelection';

export type SshDraftChoice = {
  model: string;
  effort?: Effort;
  fastMode: boolean | 'ultrafast';
};

export function useSshCodexDraftSelection(
  hostId: string | null,
  providers: ProviderView[],
  options?: {
    projectKey?: string | null;
    preferred?: SshDraftChoice | null;
  },
) {
  const owner = getDataOwnerGeneration();
  const projectKey = options?.projectKey ?? '';
  const preferred = options?.preferred ?? null;
  const key = JSON.stringify([hostId, projectKey, owner.dataOwnerId, owner.generation]);
  const [state, setState] = useState<{ key: string; choice: SshDraftChoice } | null>(null);
  const choice = state?.key === key ? state.choice : preferred ?? undefined;
  const resolved = resolveSshSessionModelSelection({
    agentKind: 'codex', providers, loading: false, loadFailed: false,
    preferred: choice ? { ...choice, providerId: 'openai' } : undefined,
  });
  const selection = hostId && resolved.ok ? resolved : null;
  const patch = useCallback((update: Partial<SshDraftChoice>) => {
    if (!hostId) return;
    setState((previous) => ({
      key,
      choice: {
        model: selection?.model ?? '',
        ...(selection?.effort ? { effort: selection.effort } : {}),
        fastMode: selection?.fastMode ?? false,
        ...(previous?.key === key ? previous.choice : preferred ?? {}),
        ...update,
      },
    }));
  }, [hostId, key, selection?.model, selection?.effort, selection?.fastMode, preferred]);
  return { selection, patch };
}
