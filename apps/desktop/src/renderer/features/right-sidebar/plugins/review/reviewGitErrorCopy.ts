const SSH_REVIEW_ERROR_KEYS: Readonly<Record<string, string>> = {
  SSH_HOST_UNVERIFIED: 'rightSidebar.review.sshError.SSH_HOST_UNVERIFIED',
  SSH_PASSPHRASE_REQUIRED: 'rightSidebar.review.sshError.SSH_PASSPHRASE_REQUIRED',
  SSH_AGENT_UNAVAILABLE: 'ipcError.SSH_AGENT_UNAVAILABLE',
  SSH_HOST_KEY_MISMATCH: 'ipcError.SSH_HOST_KEY_MISMATCH',
};

export function reviewGitErrorText(
  t: (key: string) => string,
  code: string | null,
  message: string,
): string {
  const key = code && Object.hasOwn(SSH_REVIEW_ERROR_KEYS, code) ? SSH_REVIEW_ERROR_KEYS[code] : null;
  return key ? t(key) : message;
}
