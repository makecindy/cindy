import { redactDiagnosticText } from '@cindy/maker-shared/diagnostic-events';
import { BUNDLED_CATALOG, LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID } from '@cindy/model-providers';
import { parsePluginEngineProviderId } from '../../shared/pluginEngineProviderId.js';

const plainSelectionIdentifier = /^[a-z0-9][a-z0-9._-]*$/i;
const confirmedSelectionModel = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?::[a-z0-9][a-z0-9._-]*)?$/i;
const xaiAccountSelectionSource = /^xai~[a-z0-9][a-z0-9_-]*$/i;
const credentialBoundary = /[._:/@~-]/g;
const knownSelectionCredential = /(?:^|[^a-z0-9])(?:gh[pousr]_|github_pat_|xox[abposr]-|hf_[a-z0-9]{20,}|npm_[a-z0-9]{36}|glpat-[a-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{16,}|gsk_[a-z0-9]{52}|xai-[a-z0-9]{80})/;

function hasOpaqueSelectionSegment(value: string): boolean {
  for (const segment of value.split(credentialBoundary)) {
    if (segment.length >= 32 || /^[a-f0-9]{24,}$/i.test(segment)) return true;
    if (segment.length >= 24 && (segment.match(/[0-9]/g)?.length ?? 0) >= 4) return true;
    if (segment.length >= 20 && isMixedCaseWithDigits(segment)) return true;
  }
  return value.split(/[.:/@~]/).some(segment =>
    segment.length >= 32 && isMixedCaseWithDigits(segment));
}

function isMixedCaseWithDigits(value: string): boolean {
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
}

function isCompactJwt(value: string): boolean {
  const encrypted = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?=$|[^A-Za-z0-9_-])/.exec(value);
  const signed = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*(?=$|[^A-Za-z0-9_-])/.exec(value);
  const segments = encrypted ?? signed;
  if (!segments) return false;
  try {
    const header: unknown = JSON.parse(Buffer.from(segments[1]!, 'base64url').toString('utf8'));
    return typeof header === 'object' && header !== null && 'alg' in header &&
      typeof header.alg === 'string' && header.alg.length > 0 &&
      (signed !== null || ('enc' in header && typeof header.enc === 'string' && header.enc.length > 0));
  } catch {
    return false;
  }
}

function containsDiagnosticCredential(value: string, normalized: string): boolean {
  return isCompactJwt(value) || redactDiagnosticText(value, 96) !== value ||
    (normalized !== value && redactDiagnosticText(normalized, 96) !== normalized);
}

function safeSelectionIdentifier(value: string, confirmed: boolean): boolean {
  if (value.length > 96 || /abort/i.test(value)) return false;
  const normalized = value.toLowerCase();
  if (knownSelectionCredential.test(normalized) || containsDiagnosticCredential(value, normalized)) return false;
  for (const boundary of value.matchAll(credentialBoundary)) {
    const start = boundary.index + 1;
    if (containsDiagnosticCredential(value.slice(start), normalized.slice(start))) return false;
  }
  return confirmed || !hasOpaqueSelectionSegment(value);
}

export function displayDiagnosticModel(model: string, catalogConfirmed = false): string {
  const confirmed = catalogConfirmed || BUNDLED_CATALOG.modelRegistry?.models.some(entry => entry.id === model) === true;
  if (!safeSelectionIdentifier(model, confirmed)) return '[redacted]';
  if (plainSelectionIdentifier.test(model)) return model;
  return confirmedSelectionModel.test(model) && confirmed ? model : '[redacted]';
}

export function displayScheduledSource(providerId: string | null, runtimeConfirmed: boolean): string {
  if (providerId === null) return 'default';
  if (!safeSelectionIdentifier(providerId, runtimeConfirmed)) return '[redacted]';
  if (plainSelectionIdentifier.test(providerId) || providerId === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID) {
    return providerId;
  }
  const plugin = parsePluginEngineProviderId(providerId);
  if (!plugin) return '[redacted]';
  const host = plugin.hostProviderId;
  return host === undefined || host === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID ||
    plainSelectionIdentifier.test(host) || xaiAccountSelectionSource.test(host) ? providerId : '[redacted]';
}

export function remoteWindowFailureMessage(current: string | null | undefined, target: string, stale: boolean | undefined): string {
  const from = current ? `from ${displayDiagnosticModel(current)} ` : '';
  const blocked = `Cannot switch ${from}to ${displayDiagnosticModel(target)}.`;
  if (stale) return `${blocked} The remote model catalog is stale. Select the previous model or retry after the catalog refreshes.`;
  const reason = stale === false ? 'The target context window could not be verified in the remote catalog.'
    : 'The remote catalog could not be checked.';
  return `${blocked} ${reason} Select the previous model or one with a known context window.`;
}
