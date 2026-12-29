import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import { clearSessionListCollator } from '@cindy/maker-shared/session-list';

import { setManualLocaleOverride } from './appLanguage';
import { clearPresentationDateFormatters } from './dateFormatters';
import {
  i18n,
  detectSystemLocale,
  ensureLocaleResources,
  type LocalePreference,
  type SupportedLocale,
} from './index';
import {
  classicalReplyStyleContextOf,
  defaultClassicalReplyStyleFor,
  type ClassicalReplyStyleContext,
  type ClassicalReplyStyleId,
} from '@cindy/maker-shared/classical-reply';
import {
  readLanguagePreference,
  saveLanguagePreference,
} from './languagePreferenceStore';
import { currentClassicalStyle, readClassicalStyle, saveClassicalStyle } from './classicalStyleStore';

interface LocaleContextValue {
  locale: LocalePreference;
  effectiveLocale: SupportedLocale;
  setLocale: (next: LocalePreference) => void;
  classicalStyle: ClassicalReplyStyleId;
  setClassicalStyle: (next: ClassicalReplyStyleId) => void;
}

const LocaleContext = createContext<LocaleContextValue | undefined>(undefined);

function effectiveOf(pref: LocalePreference): SupportedLocale {
  return pref === 'system' ? detectSystemLocale() : pref;
}

function applyLocale(pref: LocalePreference): SupportedLocale {
  const effective = effectiveOf(pref);
  ensureLocaleResources?.(effective);
  void i18n.changeLanguage(effective);
  setManualLocaleOverride(pref === 'system' ? null : pref);
  return effective;
}

export function LocaleProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        clearPresentationDateFormatters();
        clearSessionListCollator();
      }
    });
    return () => subscription.remove();
  }, []);
  const [locale, setLocaleState] = useState<LocalePreference>('system');
  const [effectiveLocale, setEffectiveLocale] = useState<SupportedLocale>(detectSystemLocale);
  const userChoseRef = useRef(false);
  const [storedStyles, setStoredStyles] = useState<Record<ClassicalReplyStyleContext, ClassicalReplyStyleId | null>>(
    () => ({ classical: currentClassicalStyle('classical'), modern: currentClassicalStyle('modern') }),
  );
  const chosenStyleContextRef = useRef<ClassicalReplyStyleContext | null>(null);

  useEffect(() => {
    let cancelled = false;
    void readClassicalStyle().then((styles) => {
      if (cancelled) return;
      setStoredStyles((prev) => ({
        classical: chosenStyleContextRef.current === 'classical' ? prev.classical : styles.classical,
        modern: chosenStyleContextRef.current === 'modern' ? prev.modern : styles.modern,
      }));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const styleContext = classicalReplyStyleContextOf(effectiveLocale);
  const classicalStyle = storedStyles[styleContext] ?? defaultClassicalReplyStyleFor(effectiveLocale);

  const setClassicalStyle = useCallback(
    (next: ClassicalReplyStyleId) => {
      chosenStyleContextRef.current = styleContext;
      setStoredStyles((prev) => ({ ...prev, [styleContext]: next }));
      void saveClassicalStyle(styleContext, next);
    },
    [styleContext],
  );

  useEffect(() => {
    let cancelled = false;
    void readLanguagePreference().then((pref) => {
      if (cancelled || userChoseRef.current || pref === 'system') return;
      setLocaleState(pref);
      setEffectiveLocale(applyLocale(pref));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setLocale = useCallback((next: LocalePreference) => {
    userChoseRef.current = true;
    setLocaleState(next);
    void saveLanguagePreference(next);
    setEffectiveLocale(applyLocale(next));
  }, []);

  const value = useMemo<LocaleContextValue>(
    () => ({ locale, effectiveLocale, setLocale, classicalStyle, setClassicalStyle }),
    [locale, effectiveLocale, setLocale, classicalStyle, setClassicalStyle],
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext);
  if (ctx === undefined) {
    throw new Error('useLocale must be used within a LocaleProvider');
  }
  return ctx;
}
