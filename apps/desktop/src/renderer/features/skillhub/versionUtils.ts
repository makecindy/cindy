const PLAIN_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const DOTTED_SEMVER_RE = /^\d+\.\d+\.\d+$/;

export function readFrontmatterString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function normalizeMajorMinorText(text: string): string | undefined {
  if (!PLAIN_DECIMAL_RE.test(text)) return undefined;
  const [majorStr, minorStr] = text.split('.');
  if (majorStr.length > 1 && majorStr.startsWith('0')) return undefined;
  const major = Number(majorStr);
  if (!Number.isSafeInteger(major)) return undefined;
  if (minorStr === undefined) return `${major}.0.0`;
  if (minorStr.length > 1 && minorStr.startsWith('0')) return undefined;
  const minor = Number(minorStr);
  if (!Number.isSafeInteger(minor)) return undefined;
  return `${major}.${minor}.0`;
}

export function normalizeFrontmatterVersion(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return PLAIN_DECIMAL_RE.test(trimmed) ? normalizeMajorMinorText(trimmed) : trimmed;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || Object.is(value, -0)) {
    return undefined;
  }
  return normalizeMajorMinorText(String(value));
}

function coerceComparableVersion(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return normalizeFrontmatterVersion(value) ?? '';
  return '';
}

export function bumpPatch(version: string | null | undefined): string {
  const normalized = coerceComparableVersion(version).trim();
  if (!isDottedVersion(normalized)) return '1.0.0';
  const parts = normalized.split('.').map(Number);
  if (!Number.isSafeInteger(parts[2] + 1)) return '1.0.0';
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function plainSemverCompare(a: unknown, b: unknown): number {
  const pa = coerceComparableVersion(a).split('.').map((part) => Number(part));
  const pb = coerceComparableVersion(b).split('.').map((part) => Number(part));
  for (let i = 0; i < 3; i++) {
    const av = Number.isFinite(pa[i]) ? pa[i] : 0;
    const bv = Number.isFinite(pb[i]) ? pb[i] : 0;
    const diff = av - bv;
    if (diff !== 0) return diff;
  }
  return 0;
}

function stripVersionPrefix(version: unknown): string {
  return coerceComparableVersion(version).trim().replace(/^v(?=\d)/i, '');
}

function migratedLegacyVersion(version: string): string | null {
  const normalized = stripVersionPrefix(version);
  if (!/^\d+$/.test(normalized)) return null;
  return `1.0.${Number(normalized)}`;
}

export function semverCompare(a: string, b: string): number {
  const normalizedA = stripVersionPrefix(a);
  const normalizedB = stripVersionPrefix(b);
  const migratedA = migratedLegacyVersion(normalizedA);
  const migratedB = migratedLegacyVersion(normalizedB);
  if (migratedA && migratedA === normalizedB) return 0;
  if (migratedB && migratedB === normalizedA) return 0;
  return plainSemverCompare(normalizedA, normalizedB);
}

export function latestKnownVersion(
  latestVersion: string | null | undefined,
  pendingVersion?: { version?: string | null; status?: string | null } | null,
  latestVersionStatus?: string | null,
): string | null {
  const occupiedLatestVersion = isOccupiedPendingVersion(latestVersionStatus)
    ? latestVersion
    : null;
  const occupiedPendingVersion = isOccupiedPendingVersion(pendingVersion?.status)
    ? pendingVersion?.version
    : null;
  const candidates = [occupiedLatestVersion, occupiedPendingVersion]
    .map((version) => coerceComparableVersion(version).trim())
    .filter((version): version is string => Boolean(version));
  if (candidates.length === 0) return null;
  return candidates.reduce((best, version) =>
    plainSemverCompare(version, best) > 0 ? version : best);
}

function isOccupiedPendingVersion(status: string | null | undefined): boolean {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (!normalized) return true;
  if (normalized === 'rejected' || normalized === 'failed' || normalized === 'fail' || normalized === 'blocked') {
    return false;
  }
  return true;
}

function reusableLatestVersion(
  latestVersion: string | null | undefined,
  latestVersionStatus: string | null | undefined,
): string | null {
  const normalized = coerceComparableVersion(latestVersion).trim();
  if (!isDottedVersion(normalized)) return null;
  return isOccupiedPendingVersion(latestVersionStatus) ? null : normalized;
}

function isDottedVersion(version: string): boolean {
  if (!DOTTED_SEMVER_RE.test(version)) return false;
  return version.split('.').every((part) => Number.isSafeInteger(Number(part)));
}

export function pickDefaultVersion(
  frontmatterVersion: unknown,
  latestVersion: string | null | undefined,
  pendingVersion?: { version?: string | null; status?: string | null } | null,
  latestVersionStatus?: string | null,
): string {
  const bumped = bumpPatch(latestKnownVersion(latestVersion, pendingVersion, latestVersionStatus));
  const reusableLatest = reusableLatestVersion(latestVersion, latestVersionStatus);
  const defaultVersion =
    reusableLatest && plainSemverCompare(reusableLatest, bumped) > 0 ? reusableLatest : bumped;
  const normalized = normalizeFrontmatterVersion(frontmatterVersion);
  if (!normalized || !isDottedVersion(normalized)) return defaultVersion;
  return plainSemverCompare(normalized, defaultVersion) >= 0 ? normalized : defaultVersion;
}
