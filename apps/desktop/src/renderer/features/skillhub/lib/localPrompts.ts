import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { USER_PROMPT_MAX_LENGTH } from '@/lib/userPrompt.constants';

export interface LocalPrompt {
  id: string;
  name: string;
  content: string;
}

export function readLocalPrompts(owner = getDataOwnerGeneration()): LocalPrompt[] {
  const raw = localStorage.getItem(promptStorageKey(owner));
  const value: unknown = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(value) || !value.every(isLocalPrompt) || new Set(value.map(p => p.id)).size !== value.length) {
    throw new Error('Invalid local prompt catalog');
  }
  return value;
}

export function promptStorageKey(owner: DataOwnerGeneration): string {
  return `skillhub.prompts.${JSON.stringify(owner.dataOwnerId)}`;
}

function isLocalPrompt(value: unknown): value is LocalPrompt {
  const p = value as LocalPrompt | null;
  return !!p && typeof p.id === 'string' && !!p.id && typeof p.name === 'string' && !!p.name.trim()
    && typeof p.content === 'string' && !!p.content.trim() && p.content.length <= USER_PROMPT_MAX_LENGTH;
}

export async function saveLocalPrompts(owner: DataOwnerGeneration, previous: LocalPrompt[], next: LocalPrompt[], signal?: AbortSignal): Promise<void> {
  const key = promptStorageKey(owner);
  // The comparison and write must share the same lock in every renderer window.
  await navigator.locks.request(key, { signal }, () => {
    if (signal?.aborted || !isDataOwnerGenerationCurrent(owner) || JSON.stringify(readLocalPrompts(owner)) !== JSON.stringify(previous)) {
      throw new Error('Prompt catalog changed');
    }
    if (!next.every(isLocalPrompt) || new Set(next.map(p => p.id)).size !== next.length) throw new Error('Invalid local prompt');
    localStorage.setItem(key, JSON.stringify(next));
  });
}
