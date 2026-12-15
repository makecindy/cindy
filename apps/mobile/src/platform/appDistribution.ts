import type { IosAppDistributionInfo } from 'xdt-ios-app-distribution';

const UNKNOWN_INFO: IosAppDistributionInfo = {
  environment: 'unknown',
  isTestFlight: false,
  source: 'unavailable',
  verification: 'unavailable',
};

export async function getAppDistributionInfo(): Promise<IosAppDistributionInfo> {
  return { ...UNKNOWN_INFO };
}

export async function isTestFlightBuild(): Promise<boolean> {
  return false;
}
