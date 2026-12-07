export type WindowUserPromptReader = () => Promise<string | undefined>;

let reader: WindowUserPromptReader | null = null;

export function setWindowUserPromptReader(impl: WindowUserPromptReader | null): void {
  reader = impl;
}

export function readWindowUserPrompt(): Promise<string | undefined> {
  return reader ? reader() : Promise.resolve(undefined);
}
