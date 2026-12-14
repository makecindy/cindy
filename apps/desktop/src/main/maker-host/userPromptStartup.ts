import type { CreateSessionOptions, Maker } from '@cindy/maker-core';

export type StartupUserPromptSnapshot = Awaited<ReturnType<Maker['readLatestStartupUserPrompt']>>;

export function applyStartupUserPrompt(
  opts: Pick<CreateSessionOptions, 'userPrompt' | 'hostStartupPreferences' | 'startupUserPromptRevision'>,
  snapshot: Extract<StartupUserPromptSnapshot, { status: 'ok' }>,
): void {
  opts.userPrompt = snapshot.userPrompt;
  opts.hostStartupPreferences = { ...opts.hostStartupPreferences, userPrompt: snapshot.userPrompt };
  opts.startupUserPromptRevision = snapshot.revision;
}

export type StartupUserPromptReader = () => Promise<{ userPrompt: string; revision: string }>;

let reader: StartupUserPromptReader | null = null;

export function setStartupUserPromptReader(impl: StartupUserPromptReader | null): void {
  reader = impl;
}

export function readStartupUserPrompt(): Promise<{ userPrompt: string; revision: string }> {
  if (!reader) return Promise.reject(new Error('STARTUP_USER_PROMPT_READER_UNAVAILABLE'));
  return reader();
}
