export {
  pathScope,
  findExistingAncestor,
  sanitizeUntrustedFileName,
  writeViaSiblingTempPath,
  resolveExistingPathsWithinRoot,
  resolvePathWithinRoot,
  resolvePathsWithinRoot,
  resolveStrictExistingPathsWithinRoot,
  resolveWritablePathWithinRoot,
} from '../_generated/vendor/fs-safe/dist/advanced.js';
export { isPathInside, isNotFoundPathError } from '../_generated/vendor/fs-safe/dist/path.js';
export { root } from '../_generated/vendor/fs-safe/dist/root.js';
export { writeExternalFileWithinRoot } from '../_generated/vendor/fs-safe/dist/output.js';
export { FsSafeError } from '../_generated/vendor/fs-safe/dist/errors.js';

export {
  SsrFBlockedError,
  isBlockedHostnameOrIp,
  isPrivateNetworkAllowedByPolicy,
  matchesHostnameAllowlist,
  resolvePinnedHostnameWithPolicy,
  type LookupFn,
  type SsrFPolicy,
} from '../_generated/leaf/src/infra/net/ssrf.js';
export { normalizeHostname } from '../_generated/leaf/src/infra/net/hostname.js';
export { hasProxyEnvConfigured } from '../_generated/leaf/src/infra/net/proxy-env.js';

export { wrapExternalContent } from '../_generated/leaf/src/security/external-content.js';
export { safeEqualSecret } from '../_generated/leaf/src/security/secret-equal.js';

export { extractErrorCode, formatErrorMessage } from './_local/errors.js';
export { redactSensitiveText } from './_local/redact.js';
export { ensurePortAvailable } from './_local/ports.js';
