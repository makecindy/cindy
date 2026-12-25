/** The gateway passes this upstream wording through unchanged, without a dedicated error code. */
const UPSTREAM_ACCOUNT_MODEL_DENIAL_RE =
  /\bAccess to Anthropic models is not allowed for this account\b/i;

export function isUpstreamAccountModelDenial(message: string): boolean {
  return UPSTREAM_ACCOUNT_MODEL_DENIAL_RE.test(message);
}
