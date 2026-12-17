import {
  getIosAppDistributionInfo,
  type IosAppDistributionInfo,
} from 'xdt-ios-app-distribution';

let distributionPromise: Promise<IosAppDistributionInfo> | null = null;

export function getAppDistributionInfo(): Promise<IosAppDistributionInfo> {
  distributionPromise ??= getIosAppDistributionInfo();
  return distributionPromise;
}

export async function isTestFlightBuild(): Promise<boolean> {
  if (distributionPromise) return (await distributionPromise).isTestFlight;
  distributionPromise = getIosAppDistributionInfo();
  return (await distributionPromise).isTestFlight;
}
