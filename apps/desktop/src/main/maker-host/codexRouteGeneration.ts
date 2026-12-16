let reader: ((sessionId: string) => string | undefined) | undefined;

export function setCodexRouteGenerationReader(read: NonNullable<typeof reader>) {
  reader = read;
}

export function readCodexRouteGeneration(sessionId: string) {
  return reader?.(sessionId);
}
