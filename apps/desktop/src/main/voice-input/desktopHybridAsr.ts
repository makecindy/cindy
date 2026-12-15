import type { AsrProvider } from '@cindy/voice-input-core';

import {
  createMacOnDeviceAsrProvider,
  getCachedMacOnDeviceSpeechAvailability,
  warmMacOnDeviceSpeechAssets,
  type MacOnDeviceSpeechAvailability,
} from './MacOnDeviceAsrProvider.js';
import { resolveDesktopOnDeviceSpeechLocale } from './desktopSpokenLocaleStore.js';

export type DesktopHybridLocalAsrSelection = {
  kind: 'macos-speech' | 'local-sherpa-onnx';
  provider: AsrProvider;
  locale?: string;
};

export type CreateDesktopHybridLocalAsrOptions = {
  platform?: NodeJS.Platform;
  offlineMode: 'off' | 'fallback' | 'always';
  sourceLanguage?: string;
  appLanguage: string;
  deviceLanguageTag?: string | null;
  recentTexts?: readonly string[];
  authRegion?: string | null;
  createMacProvider?: (locale: string) => AsrProvider | null;
  getMacAvailability?: (locale: string) => MacOnDeviceSpeechAvailability | null;
  warmMacAssets?: (locale: string) => void;
  createSherpaProvider?: (language: string | undefined) => AsrProvider | null;
};

export function createDesktopHybridLocalAsrProvider(
  options: CreateDesktopHybridLocalAsrOptions,
): DesktopHybridLocalAsrSelection | null {
  if (options.offlineMode === 'always') return null;

  const platform = options.platform ?? process.platform;
  const sherpaFallback = (): DesktopHybridLocalAsrSelection | null => {
    if (options.offlineMode !== 'fallback') return null;
    const provider = options.createSherpaProvider?.(options.sourceLanguage) ?? null;
    if (!provider) return null;
    return {
      kind: 'local-sherpa-onnx',
      provider,
    };
  };

  if (platform === 'darwin') {
    const locale = resolveDesktopOnDeviceSpeechLocale({
      explicitLocale: options.sourceLanguage,
      appLanguage: options.appLanguage,
      deviceLanguageTag: options.deviceLanguageTag,
      recentTexts: options.recentTexts,
      authRegion: options.authRegion,
    });
    const getAvailability = options.getMacAvailability ?? getCachedMacOnDeviceSpeechAvailability;
    const warmAssets = options.warmMacAssets ?? warmMacOnDeviceSpeechAssets;
    const cachedAvailability = getAvailability(locale);
    if (cachedAvailability === 'needsDownload') {
      warmAssets(locale);
      return sherpaFallback();
    }
    if (cachedAvailability === 'unsupported') {
      return sherpaFallback();
    }
    const createMac = options.createMacProvider
      ?? ((targetLocale: string) => createMacOnDeviceAsrProvider({ locale: targetLocale }));
    const macProvider = createMac(locale);
    if (macProvider) {
      return {
        kind: 'macos-speech',
        provider: macProvider,
        locale,
      };
    }
    return sherpaFallback();
  }

  return sherpaFallback();
}
