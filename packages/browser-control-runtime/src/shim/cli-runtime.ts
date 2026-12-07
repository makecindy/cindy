export function formatCliCommand(command: string): string {
  return command;
}

export function formatHelpExamples(examples: unknown): unknown {
  return examples;
}

export function inheritOptionFromParent(): void {
}

export function note(text: string): string {
  return text;
}

export const theme = {
  bold: (s: string) => s,
  dim: (s: string) => s,
  cyan: (s: string) => s,
  green: (s: string) => s,
  red: (s: string) => s,
  yellow: (s: string) => s,
};

export function runCommandWithRuntime(): never {
  throw new Error('cli-runtime.runCommandWithRuntime is not available in the in-process runtime');
}
