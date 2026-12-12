import type { CreateSessionOptions, Maker } from '@cindy/maker-core';

export type StartupUserPromptSnapshot = Awaited<ReturnType<Maker['readLatestStartupUserPrompt']>>;

export function applyStartupUserPrompt(
  opts: Pick<CreateSessionOptions, 'userPrompt' | 'hostStartupPreferences' | 'startupUserPromptGeneration'>,
  snapshot: Extract<StartupUserPromptSnapshot, { status: 'ok' }>,
): void {
  if (snapshot.userPrompt === undefined) {
    opts.startupUserPromptGeneration ??= snapshot.generation;
    return;
  }
  opts.userPrompt = snapshot.userPrompt;
  opts.hostStartupPreferences = { ...opts.hostStartupPreferences, userPrompt: snapshot.userPrompt };
  opts.startupUserPromptGeneration = snapshot.generation;
}

export type WindowUserPromptReader = () => Promise<string | undefined>;

let reader: WindowUserPromptReader | null = null;

export function setWindowUserPromptReader(impl: WindowUserPromptReader | null): void {
  reader = impl;
}

export function readWindowUserPrompt(): Promise<string | undefined> {
  return reader ? reader() : Promise.resolve(undefined);
}
