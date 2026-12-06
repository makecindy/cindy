// Only internal replays of accepted history can stamp a send. IPC and JSON
// cannot supply a symbol key, including on persisted user-controlled objects.
export const ACCEPTED_ATTACHMENT_REPLAY = Symbol('accepted attachment replay');
export function acceptedAttachmentReplay(options: unknown): typeof ACCEPTED_ATTACHMENT_REPLAY | undefined {
  return typeof options === 'object' && options !== null &&
    Reflect.get(options, ACCEPTED_ATTACHMENT_REPLAY) === true ? ACCEPTED_ATTACHMENT_REPLAY : undefined;
}

/** 溢出重建重放时沿用旧会话已有的命令清单：新运行时可能还没初始化完，读出来是「不知道」。 */
export const REPLAYED_COMMAND_NAMES = Symbol('replayed command names');
export function replayedCommandNames(options: unknown): readonly string[] | undefined {
  const value = typeof options === 'object' && options !== null
    ? Reflect.get(options, REPLAYED_COMMAND_NAMES) : undefined;
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}
