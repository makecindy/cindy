import { requireOptionalNativeModule } from 'expo-modules-core';

export type IosAppStoreEnvironment = 'production' | 'sandbox' | 'xcode' | 'unknown';
export type IosAppDistributionSource = 'storekit2' | 'receipt' | 'unavailable';
export type IosAppTransactionVerification = 'verified' | 'unverified' | 'unavailable';

export interface IosAppDistributionInfo {
  environment: IosAppStoreEnvironment;
  isTestFlight: boolean;
  source: IosAppDistributionSource;
  verification: IosAppTransactionVerification;
}

interface XdtIosAppDistributionNativeModule {
  getDistributionInfo(): Promise<IosAppDistributionInfo>;
}

const nativeModule = requireOptionalNativeModule<XdtIosAppDistributionNativeModule>(
  'XdtIosAppDistribution',
);

const UNKNOWN_INFO: IosAppDistributionInfo = {
  environment: 'unknown',
  isTestFlight: false,
  source: 'unavailable',
  verification: 'unavailable',
};

function isEnvironment(value: unknown): value is IosAppStoreEnvironment {
  return value === 'production' || value === 'sandbox' || value === 'xcode' || value === 'unknown';
}

function isSource(value: unknown): value is IosAppDistributionSource {
  return value === 'storekit2' || value === 'receipt' || value === 'unavailable';
}

function isVerification(value: unknown): value is IosAppTransactionVerification {
  return value === 'verified' || value === 'unverified' || value === 'unavailable';
}

export async function getIosAppDistributionInfo(): Promise<IosAppDistributionInfo> {
  if (!nativeModule) return { ...UNKNOWN_INFO };
  try {
    const info = await nativeModule.getDistributionInfo();
    if (!isEnvironment(info?.environment) || !isSource(info?.source) || !isVerification(info?.verification)) {
      return { ...UNKNOWN_INFO };
    }
    return {
      environment: info.environment,
      isTestFlight: info.environment === 'sandbox' && info.isTestFlight === true,
      source: info.source,
      verification: info.verification,
    };
  } catch {
    return { ...UNKNOWN_INFO };
  }
}

export async function isIosTestFlightBuild(): Promise<boolean> {
  return (await getIosAppDistributionInfo()).isTestFlight;
}
