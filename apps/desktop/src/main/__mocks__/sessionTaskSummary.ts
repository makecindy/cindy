import { vi } from 'vitest';

export const backfillPinnedSessionSummaries = vi.fn();
export const maybeGenerateSessionTaskSummary = vi.fn(async () => undefined);
export const requestSessionRecap = vi.fn(async () => ({ recap: null }));
export const setPinnedSectionCardMode = vi.fn();
