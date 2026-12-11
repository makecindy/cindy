export interface MessageSource {
  sharedTaskAuthor?: unknown;
  sourcePlugin?: unknown;
  botTaskCoordination?: unknown;
  appMessageGuard?: unknown;
}

export function isOwnerOwnMessage(source: MessageSource): boolean {
  return !(source.sharedTaskAuthor || source.sourcePlugin || source.botTaskCoordination || source.appMessageGuard);
}
