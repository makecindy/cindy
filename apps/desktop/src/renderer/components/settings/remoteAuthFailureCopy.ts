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

export function formatRemoteAuthFailureCause(t: Translate, detail: AuthFailureDetail): string | undefined {
  const cause = detail.cause?.trim();
  return cause ? t('settings.remote.authFailure.cause', { cause }) : undefined;
}
