const PRERELEASE_VERSION_RE = /-(?:beta|alpha|rc|canary|preview|dev)(?![A-Za-z])/i;

export interface AutoDiagnosticsDefaultInput {
  isBeta?: boolean;
  isCanary?: boolean;
  isTestFlight?: boolean;
  appVersion?: string | null;
}

export function isPrereleaseAppVersion(appVersion: string | null | undefined): boolean {
  return typeof appVersion === 'string' && PRERELEASE_VERSION_RE.test(appVersion);
}

export function resolveAutoDiagnosticsDefault(input: AutoDiagnosticsDefaultInput): boolean {
  if (input.isBeta === true || input.isCanary === true || input.isTestFlight === true) return true;
  return isPrereleaseAppVersion(input.appVersion);
}

export function resolveEffectiveAutoDiagnosticsEnabled(input: {
  userOverride: boolean | null;
  defaultEnabled: boolean;
}): boolean {
  return typeof input.userOverride === 'boolean' ? input.userOverride : input.defaultEnabled === true;
}
