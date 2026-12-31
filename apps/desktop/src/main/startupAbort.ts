export class StartupAborted extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`startup aborted (${code})`);
    this.name = 'StartupAborted';
    this.code = code;
  }
}

export function abortStartup(exit: (code: number) => void, code: number): never {
  exit(code);
  throw new StartupAborted(code);
}

export function isStartupAborted(value: unknown): value is StartupAborted {
  return value instanceof StartupAborted;
}
