/**
 * Whether a message in the task is the owner writing, the only thing that closes
 * their waiting 代输入 card. A shared-task guest, a plugin, a teammate bot or an
 * App card is not the owner. The queue (at enqueue) and the same-turn steer (at
 * delivery) both ask this, so the two entrances cannot disagree.
 */
export interface MessageSource {
  sharedTaskAuthor?: unknown;
  sourcePlugin?: unknown;
  botTaskCoordination?: unknown;
  /** The guard an App card message carries. */
  appMessageGuard?: unknown;
}

export function isOwnerOwnMessage(source: MessageSource): boolean {
  return !(source.sharedTaskAuthor || source.sourcePlugin || source.botTaskCoordination || source.appMessageGuard);
}

/**
 * The owner typing here: their own words, not relayed by another task, a schedule, a group, a
 * plugin or an App card. A `/name` may only open a native command round for this input — one a
 * model, a schedule or a plugin wrote would fire a Skill the user never asked for
 * (`explicit-only` / `disable-model-invocation`; see maker-ipc/mobileClientPromptNote).
 *
 * An unknown origin keeps the old behaviour: notes are prepended, so the `/name` stays literal.
 */
export function isOwnerManualInput(source: MessageSource & { origin?: unknown }): boolean {
  const origin = source.origin;
  const kind = origin && typeof origin === 'object' ? (origin as { kind?: unknown }).kind : undefined;
  return (kind === undefined || kind === 'desktop') && isOwnerOwnMessage(source);
}
