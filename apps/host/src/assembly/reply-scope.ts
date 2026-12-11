export function captureReplyIdentity(...sources: readonly (() => unknown)[]): () => boolean {
  const captured = sources.map(read => read());
  return () => sources.every((read, index) => read() === captured[index]);
}
