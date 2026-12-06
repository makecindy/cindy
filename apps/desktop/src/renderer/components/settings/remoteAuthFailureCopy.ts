/**
 * Localized copy for SSH auth failures (#4201).
 *
 * Main keeps the canonical English hint in `lastError` (logs, failure
 * classification, cindy_ssh MCP hint) and also projects the structured
 * `authFailure`; the host row subtitle and the connect-failure toast render
 * this localized form instead. Shell commands and identity labels are
 * interpolated verbatim — commands stay English by design. The raw ssh2 cause
 * is technical detail (DESIGN.md §4: folded by default), so it stays out of
 * the primary copy and is only offered through `formatRemoteAuthFailureCause`.
 */
type AuthFailureDetail = NonNullable<RemoteHostSnapshot['authFailure']>;
type Translate = (key: string, options?: Record<string, unknown>) => string;

const MESSAGE_KEYS: Record<AuthFailureDetail['kind'], string> = {
  'agent-not-loaded': 'settings.remote.authFailure.agentNotLoaded',
  'agent-sign-failed': 'settings.remote.authFailure.agentSignFailed',
  'agent-signed-not-accepted': 'settings.remote.authFailure.agentSignedNotAccepted',
  'agent-pinned': 'settings.remote.authFailure.agentPinned',
  'agent-unpinned': 'settings.remote.authFailure.agentUnpinned',
  'key-rejected': 'settings.remote.authFailure.keyRejected',
  generic: 'settings.remote.authFailure.generic',
};

export function formatRemoteAuthFailure(t: Translate, detail: AuthFailureDetail): string {
  // The list separator is locale copy too (zh / ja use 「、」), so it comes
  // from the catalog instead of a pre-joined English string.
  const identities = detail.identities.join(t('settings.remote.authFailure.identitySeparator'));
  const identitySet = identities
    ? t('settings.remote.authFailure.identitySet', { identities })
    : '';
  return t(MESSAGE_KEYS[detail.kind] ?? MESSAGE_KEYS.generic, {
    target: `${detail.user}@${detail.hostname}`,
    identitySet,
    command: detail.command ?? '',
  });
}

/** The underlying ssh2 text as a labelled detail line, or undefined when absent. */
export function formatRemoteAuthFailureCause(t: Translate, detail: AuthFailureDetail): string | undefined {
  const cause = detail.cause?.trim();
  return cause ? t('settings.remote.authFailure.cause', { cause }) : undefined;
}
