export function assertNever(value: never): never {
  throw new Error(`unhandled variant: ${JSON.stringify(value)}`);
}

export function logUnhandledRenderItem(value: never): void {
  console.error('[render] unhandled render item variant:', value);
}
