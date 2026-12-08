export const ACCEPTED_ATTACHMENT_REPLAY = Symbol('accepted attachment replay');
export function acceptedAttachmentReplay(options: unknown): typeof ACCEPTED_ATTACHMENT_REPLAY | undefined {
  return typeof options === 'object' && options !== null &&
    Reflect.get(options, ACCEPTED_ATTACHMENT_REPLAY) === true ? ACCEPTED_ATTACHMENT_REPLAY : undefined;
}

export const REPLAYED_COMMAND_NAMES = Symbol('replayed command names');
export function replayedCommandNames(options: unknown): readonly string[] | undefined {
  const value = typeof options === 'object' && options !== null
    ? Reflect.get(options, REPLAYED_COMMAND_NAMES) : undefined;
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}
