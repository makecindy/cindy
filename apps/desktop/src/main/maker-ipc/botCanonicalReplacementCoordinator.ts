type BotCanonicalReplacementOperation<T> = () => Promise<T>;
type BotCanonicalReplacementCoordinator = <T>(
  sessionId: string,
  operation: BotCanonicalReplacementOperation<T>,
) => Promise<T>;

let coordinator: BotCanonicalReplacementCoordinator = async (_sessionId, operation) =>
  operation();

export function configureBotCanonicalReplacementCoordinator(
  next: BotCanonicalReplacementCoordinator,
): void {
  coordinator = next;
}

export function coordinateBotCanonicalReplacement<T>(
  sessionId: string,
  operation: BotCanonicalReplacementOperation<T>,
): Promise<T> {
  return coordinator(sessionId, operation);
}
