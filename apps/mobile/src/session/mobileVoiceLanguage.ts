import { i18n } from '@/i18n';

function normalizedVoiceLanguage(language: string | null | undefined): string | undefined {
  const value = language?.trim();
  return value || undefined;
}

export function resolveMobileVoiceAsrLanguage(
  language: string | null | undefined,
): string | undefined {
  const value = normalizedVoiceLanguage(language);
  return !value || value.toLowerCase() === 'auto' ? undefined : value;
}

export function currentMobileVoiceUiLanguage(): string {
  return normalizedVoiceLanguage(i18n.resolvedLanguage)
    ?? normalizedVoiceLanguage(i18n.language)
    ?? 'en';
}

export function resolveMobileVoiceRefinementSourceLanguage(
  language: string | null | undefined,
  uiLanguage = currentMobileVoiceUiLanguage(),
): string {
  return resolveMobileVoiceAsrLanguage(language)
    ?? normalizedVoiceLanguage(uiLanguage)
    ?? 'en';
}
