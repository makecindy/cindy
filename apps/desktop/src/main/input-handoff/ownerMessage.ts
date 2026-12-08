export interface MessageSource {
  sharedTaskAuthor?: unknown;
  sourcePlugin?: unknown;
  botTaskCoordination?: unknown;
  appMessageGuard?: unknown;
}

export function isOwnerOwnMessage(source: MessageSource): boolean {
  return !(source.sharedTaskAuthor || source.sourcePlugin || source.botTaskCoordination || source.appMessageGuard);
}

export function isOwnerManualInput(source: MessageSource & { origin?: unknown }): boolean {
  const origin = source.origin;
  const kind = origin && typeof origin === 'object' ? (origin as { kind?: unknown }).kind : undefined;
  return (kind === undefined || kind === 'desktop') && isOwnerOwnMessage(source);
}
