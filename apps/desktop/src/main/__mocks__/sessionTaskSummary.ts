import { vi } from 'vitest';

export const backfillPinnedSessionSummaries = vi.fn();
export const maybeGenerateSessionTaskSummary = vi.fn(async () => undefined);
export const setPinnedSectionCardMode = vi.fn();
