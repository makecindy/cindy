import { useTranslation } from 'react-i18next';

const DEFAULT_OPTIONS = {};

export function useStableTranslation() {
  return useTranslation(undefined, DEFAULT_OPTIONS);
}
