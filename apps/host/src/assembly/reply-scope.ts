/**
 * The reply rule every scoped Host IPC channel shares. The route already refuses a reply
 * (409 owner_scope_changed) whose owner or owner generation changed since the call was admitted.
 * A family adds only its own identities, such as its database instance or an authorization
 * generation. They are captured when the call is admitted and compared again right before the
 * reply bytes are written; if any one changed, the reply is refused too.
 *
 * The profile hold is not an identity. It blocks new writes at admission and before each commit
 * (assertWritable, captureHostTaskWriteAdmission). A receipt committed, or a read finished, before
 * the hold began is still delivered.
 */
export function captureReplyIdentity(...sources: readonly (() => unknown)[]): () => boolean {
  const captured = sources.map(read => read());
  return () => sources.every((read, index) => read() === captured[index]);
}
