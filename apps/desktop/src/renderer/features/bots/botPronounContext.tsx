import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { botPronoun, normalizeBotGender } from '../../../shared/botGender';

const BotPronounContext = createContext<string | null>(null);

export function BotPronounProvider({
  bot,
  children,
}: {
  bot: { gender?: unknown; name?: string | null } | null | undefined;
  children: ReactNode;
}) {
  const value = useMemo(
    () => botPronoun(normalizeBotGender(bot?.gender), bot?.name ?? ''),
    [bot?.gender, bot?.name],
  );
  return <BotPronounContext.Provider value={value}>{children}</BotPronounContext.Provider>;
}

export function useBotPronoun(): string | null {
  return useContext(BotPronounContext);
}

export function useBotTranslation(): { t: TFunction; i18n: ReturnType<typeof useTranslation>['i18n'] } {
  const { t, i18n } = useTranslation();
  const pronoun = useBotPronoun();
  const bound = useMemo<TFunction>(() => {
    if (!pronoun) return t;
    const wrapped = ((key: unknown, options?: unknown) => {
      if (options && typeof options === 'object') {
        return t(key as never, { pronoun, ...(options as object) } as never);
      }
      return t(key as never, { pronoun } as never);
    }) as unknown as TFunction;
    return wrapped;
  }, [t, pronoun]);
  return { t: bound, i18n };
}
