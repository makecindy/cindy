import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { createElement } from 'react';

import {
  i18n,
  type LocalePreference,
  type SupportedLocale,
} from '@/i18n';
import {
  classicalReplyStyleContextOf,
  defaultClassicalReplyStyleFor,
  type ClassicalReplyStyleContext,
  type ClassicalReplyStyleId,
} from '@cindy/maker-shared/classical-reply';
import {
  readStoredClassicalStyle,
  readStoredLocale,
  writeStoredClassicalStyle,
  writeStoredLocale,
  effectiveOf,
  getEffectiveLocale,
} from '@/lib/localePreference';

interface LocaleContextValue {
  locale: LocalePreference;
  effectiveLocale: SupportedLocale;
  setLocale: (next: LocalePreference) => boolean | Promise<boolean>;
  setDisplayLocale: (next: SupportedLocale) => void;
  classicalStyle: ClassicalReplyStyleId;
  setClassicalStyle: (next: ClassicalReplyStyleId) => void;
}

const LocaleContext = createContext<LocaleContextValue | undefined>(undefined);

function syncApplicationMenuLocale(loc: SupportedLocale): void {
  if (typeof window === 'undefined') return;
  void window.electronAPI?.setApplicationMenuLocale?.(loc).catch(() => {
  });
}

function syncClassicalStyle(style: ClassicalReplyStyleId): void {
  if (typeof window === 'undefined') return;
  void window.electronAPI?.setClassicalReplyStyle?.(style).catch(() => {
  });
}

function applyLocale(loc: SupportedLocale): void {
  void i18n.changeLanguage(loc);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = loc;
  }
}

export function bootstrapInitialLocale(): SupportedLocale {
  const effectiveLocale = getEffectiveLocale();
  applyLocale(effectiveLocale);
  return effectiveLocale;
}

const classicalStyleListeners = new Set<(context: ClassicalReplyStyleContext, next: ClassicalReplyStyleId) => void>();

export function readClassicalReplyStyle(): ClassicalReplyStyleId {
  const locale = getEffectiveLocale();
  return readStoredClassicalStyle(classicalReplyStyleContextOf(locale)) ?? defaultClassicalReplyStyleFor(locale);
}

export function saveClassicalReplyStyle(
  next: ClassicalReplyStyleId,
  context: ClassicalReplyStyleContext = classicalReplyStyleContextOf(getEffectiveLocale()),
): void {
  writeStoredClassicalStyle(context, next);
  classicalStyleListeners.forEach((listener) => listener(context, next));
}

export function LocaleProvider({ children, syncHostOnMount = false }: { children: ReactNode; syncHostOnMount?: boolean }) {
  const [locale, setLocaleState] = useState<LocalePreference>(readStoredLocale);
  const [effectiveLocale, setEffectiveLocale] = useState<SupportedLocale>(getEffectiveLocale);
  const [storedStyles, setStoredStyles] = useState<Record<ClassicalReplyStyleContext, ClassicalReplyStyleId | null>>(() => ({
    classical: readStoredClassicalStyle('classical'),
    modern: readStoredClassicalStyle('modern'),
  }));
  const styleContext = classicalReplyStyleContextOf(effectiveLocale);
  const classicalStyle = storedStyles[styleContext] ?? defaultClassicalReplyStyleFor(effectiveLocale);

  const setClassicalStyle = useCallback(
    (next: ClassicalReplyStyleId) => {
      saveClassicalReplyStyle(next, styleContext);
    },
    [styleContext],
  );

  useEffect(() => {
    const listener = (context: ClassicalReplyStyleContext, next: ClassicalReplyStyleId) =>
      setStoredStyles((prev) => ({ ...prev, [context]: next }));
    classicalStyleListeners.add(listener);
    return () => { classicalStyleListeners.delete(listener); };
  }, []);

  useEffect(() => {
    syncClassicalStyle(classicalStyle);
  }, [classicalStyle]);

  const setLocale = useCallback((next: LocalePreference) => {
    const apply = (saved: boolean) => {
      if (saved || !window.electronAPI?.saveDisplayLanguage) {
        setLocaleState(next);
        const effective = effectiveOf(next);
        setEffectiveLocale(effective);
        syncApplicationMenuLocale(effective);
      }
      return saved;
    };
    const saved = writeStoredLocale(next);
    return typeof saved === 'boolean' ? apply(saved) : saved.then(apply);
  }, []);

  useEffect(() => {
    applyLocale(effectiveLocale);
  }, [effectiveLocale]);

  useEffect(() => {
    if (syncHostOnMount) syncApplicationMenuLocale(getEffectiveLocale());
  }, [syncHostOnMount]);

  const value = useMemo<LocaleContextValue>(
    () => ({ locale, effectiveLocale, setLocale, setDisplayLocale: setEffectiveLocale, classicalStyle, setClassicalStyle }),
    [locale, effectiveLocale, setLocale, classicalStyle, setClassicalStyle],
  );

  return createElement(LocaleContext.Provider, { value }, children);
}

export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext);
  if (ctx === undefined) {
    throw new Error('useLocale must be used within a LocaleProvider');
  }
  return ctx;
}
