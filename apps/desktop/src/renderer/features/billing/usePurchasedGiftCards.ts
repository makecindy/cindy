import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useDocumentVisible } from '@/hooks/useWindowVisible';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type {
  BillingPurchasedGiftCard,
  BillingPurchasedGiftCardCode,
  BillingSendGiftCardEmailResult,
} from '../../../shared/billing';
import { giftCardCodeFromInput } from '../../../shared/giftCard';
import { billingApi } from './api';

const PAGE_SIZE = 20;
export const EMAIL_REFRESH_DELAY_MS = 5_000;
export const EMAIL_REFRESH_MAX_ROUNDS = 6;
export const EMAIL_REFRESH_MAX_PAGES = 3;

export function isGiftCardEmailInFlight(card: BillingPurchasedGiftCard): boolean {
  return (
    card.status === 'UNCLAIMED' &&
    (card.email?.status === 'PENDING' || card.email?.status === 'SENDING')
  );
}

export type PurchasedGiftCardsState = {
  cards: BillingPurchasedGiftCard[];
  nextCursor: string | null;
  loading: boolean;
  loaded: boolean;
  error: boolean;
  emailSupported: boolean;
};

const INITIAL: PurchasedGiftCardsState = {
  cards: [],
  nextCursor: null,
  loading: false,
  loaded: false,
  error: false,
  emailSupported: false,
};

const purchasedGiftCardsCache = createOwnerScopedLruCache<
  string,
  Pick<PurchasedGiftCardsState, 'cards' | 'nextCursor' | 'emailSupported'>
>(4);
const GIFT_CARDS_CACHE_KEY = 'first-page';

export function usePurchasedGiftCards() {
  const { t } = useTranslation();
  const [state, setState] = useState<PurchasedGiftCardsState>(() => {
    const cached = purchasedGiftCardsCache.get(GIFT_CARDS_CACHE_KEY);
    return cached
      ? { ...INITIAL, ...cached, loaded: true }
      : INITIAL;
  });
  const generationRef = useRef(0);
  const codesRef = useRef(new Map<string, BillingPurchasedGiftCardCode>());
  const mountedRef = useRef(true);
  const pageOfCardRef = useRef(new Map<string, string | null>());
  const freshnessRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      codesRef.current.clear();
    };
  }, []);

  const reload = useCallback(async (): Promise<BillingPurchasedGiftCard[] | null> => {
    if (!mountedRef.current) return null;
    const owner = getDataOwnerGeneration();
    const generation = ++generationRef.current;
    freshnessRef.current += 1;
    setState((current) => ({ ...current, loading: !current.loaded, error: false }));
    try {
      const page = await billingApi.listPurchasedGiftCards(PAGE_SIZE);
      if (!mountedRef.current || generation !== generationRef.current || !isDataOwnerGenerationCurrent(owner)) return null;
      pageOfCardRef.current = new Map(page.cards.map((card) => [card.cardId, null]));
      purchasedGiftCardsCache.set(
        GIFT_CARDS_CACHE_KEY,
        { cards: page.cards, nextCursor: page.nextCursor, emailSupported: page.emailSupported },
        owner,
      );
      setState({
        cards: page.cards,
        nextCursor: page.nextCursor,
        loading: false,
        loaded: true,
        error: false,
        emailSupported: page.emailSupported,
      });
      return page.cards;
    } catch (error) {
      if (!mountedRef.current || generation !== generationRef.current || !isDataOwnerGenerationCurrent(owner)) return null;
      const missing = extractIpcError(error)?.code === 'NOT_FOUND';
      setState((current) => ({ ...current, loading: false, loaded: true, error: !missing }));
      return null;
    }
  }, []);

  const loadMore = useCallback(async () => {
    const cursor = state.nextCursor;
    if (!cursor || state.loading) return;
    const generation = ++generationRef.current;
    freshnessRef.current += 1;
    setState((current) => ({ ...current, loading: true, error: false }));
    try {
      const page = await billingApi.listPurchasedGiftCards(PAGE_SIZE, cursor);
      if (!mountedRef.current || generation !== generationRef.current) return;
      for (const card of page.cards) {
        if (!pageOfCardRef.current.has(card.cardId)) pageOfCardRef.current.set(card.cardId, cursor);
      }
      setState((current) => {
        const seen = new Set(current.cards.map((card) => card.cardId));
        return {
          cards: [...current.cards, ...page.cards.filter((card) => !seen.has(card.cardId))],
          nextCursor: page.nextCursor,
          loading: false,
          loaded: true,
          error: false,
          emailSupported: current.emailSupported || page.emailSupported,
        };
      });
    } catch {
      if (mountedRef.current && generation === generationRef.current) {
        setState((current) => ({ ...current, loading: false, error: true }));
      }
    }
  }, [state.loading, state.nextCursor]);

  const reveal = useCallback(
    async (card: BillingPurchasedGiftCard): Promise<BillingPurchasedGiftCardCode | null> => {
      const cached = codesRef.current.get(card.cardId);
      if (cached) return cached;
      try {
        const result = await billingApi.revealPurchasedGiftCard(card.cardId, card.faceCode);
        if (!mountedRef.current) return null;
        codesRef.current.set(card.cardId, result);
        return result;
      } catch (error) {
        if (!mountedRef.current) return null;
        const code = extractIpcError(error)?.code;
        if (code === 'PRECONDITION_FAILED' || code === 'NOT_FOUND') {
          toast.error(t('billing.giftCardPurchase.toasts.unavailable'));
          void reload();
        } else {
          toast.error(t('billing.giftCardPurchase.toasts.revealFailed'));
        }
        return null;
      }
    },
    [reload, t],
  );

  const copy = useCallback(
    async (card: BillingPurchasedGiftCard, kind: 'link' | 'code'): Promise<boolean> => {
      const result = await reveal(card);
      if (!result) return false;
      const value = kind === 'link' && result.claimUrl ? result.claimUrl : result.code;
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        if (mountedRef.current) toast.error(t('billing.giftCardPurchase.toasts.copyFailed'));
        return false;
      }
      if (!mountedRef.current) return false;
      toast.success(
        t(
          kind === 'link' && result.claimUrl
            ? 'billing.giftCardPurchase.toasts.linkCopied'
            : 'billing.giftCardPurchase.toasts.codeCopied',
        ),
      );
      return true;
    },
    [reveal, t],
  );

  const forget = useCallback((cardId: string) => {
    codesRef.current.delete(cardId);
  }, []);

  const forgetCode = useCallback((code: string) => {
    const redeemed = giftCardCodeFromInput(code);
    if (!redeemed) return;
    for (const [cardId, cached] of codesRef.current) {
      if (giftCardCodeFromInput(cached.code) === redeemed) codesRef.current.delete(cardId);
    }
  }, []);

  const mergeCards = useCallback((updated: BillingPurchasedGiftCard[]) => {
    const byId = new Map(updated.map((card) => [card.cardId, card]));
    setState((current) => ({
      ...current,
      cards: current.cards.map((card) => byId.get(card.cardId) ?? card),
    }));
  }, []);

  const emailRoundsRef = useRef(0);

  const sendEmail = useCallback(
    async (card: BillingPurchasedGiftCard, email: string): Promise<BillingSendGiftCardEmailResult> => {
      const freshness = freshnessRef.current;
      const result = await billingApi.sendPurchasedGiftCardEmail(card.cardId, email);
      if (!mountedRef.current) return result;
      if (result.ok && freshness !== freshnessRef.current) {
        emailRoundsRef.current = 0;
        void reload();
      } else if (result.ok) {
        emailRoundsRef.current = 0;
        freshnessRef.current += 1;
        mergeCards([result.card]);
      } else if (result.reason === 'NOT_AVAILABLE') {
        void reload();
      }
      return result;
    },
    [mergeCards, reload],
  );

  const inFlight = state.cards.some(isGiftCardEmailInFlight);
  const visible = useDocumentVisible(inFlight);
  const refreshingRef = useRef(false);
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    if (!inFlight || !visible || state.loading) return undefined;
    if (emailRoundsRef.current >= EMAIL_REFRESH_MAX_ROUNDS) return undefined;
    const timer = window.setTimeout(() => {
      if (refreshingRef.current || !mountedRef.current) return;
      refreshingRef.current = true;
      emailRoundsRef.current += 1;
      const freshness = freshnessRef.current;
      const cursors = [...new Set(
        state.cards
          .filter(isGiftCardEmailInFlight)
          .map((card) => pageOfCardRef.current.get(card.cardId) ?? null),
      )].slice(0, EMAIL_REFRESH_MAX_PAGES);
      void (async () => {
        const pages = [];
        for (const cursor of cursors) pages.push(await billingApi.listPurchasedGiftCards(PAGE_SIZE, cursor ?? undefined));
        return pages;
      })()
        .then((pages) => {
          if (mountedRef.current && freshness === freshnessRef.current) mergeCards(pages.flatMap((page) => page.cards));
        })
        .catch(() => {
        })
        .finally(() => {
          refreshingRef.current = false;
          if (mountedRef.current) setRefreshTick((tick) => tick + 1);
        });
    }, EMAIL_REFRESH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [inFlight, mergeCards, refreshTick, state.cards, state.loading, visible]);

  return { state, reload, loadMore, reveal, copy, forget, forgetCode, sendEmail };
}

export type PurchasedGiftCards = ReturnType<typeof usePurchasedGiftCards>;
