import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useLocation, useNavigate, type Location, type NavigateFunction } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { usePluginReviewUpdates } from '@/contexts/PluginReviewUpdatesContext';
import type { PluginMarketItem } from '../../../shared/pluginMarket';
import { usePluginRatingStatistics } from './lib/usePluginReviews';
import { PluginReviewsSection } from './PluginReviewsSection';
import type { PluginQuestionDetails } from './PluginAskCindy';

type ReviewNavigationProps = {
  identity: string;
  marketItem?: PluginMarketItem | null;
  pluginId?: string;
  name: string;
  installedVersion?: string;
  pluginFallback?: Partial<PluginQuestionDetails>;
  onChanged?: () => void;
  children: (navigation: {
    openReviews?: MouseEventHandler<HTMLButtonElement>;
    showShortcut?: boolean;
    leaveDetail?: (onBack: () => void) => void;
    renderDetails?: (details: ReactNode) => ReactNode;
  }) => ReactNode;
};

export function clearPluginReviewLocation(location: Location, navigate: NavigateFunction): void {
  if (!location.state?.pluginReview) return;
  const state = { ...location.state };
  delete state.pluginReview;
  const { pathname, search, hash } = location;
  void navigate({ pathname, search, hash }, { replace: true, state, preventScrollReset: true });
}

export function PluginDetailReviewNavigation(props: ReviewNavigationProps) {
  const routed = useInRouterContext();
  return routed && props.pluginId
    ? <RoutedReviewNavigation key={JSON.stringify([props.identity, props.pluginId])} {...props} pluginId={props.pluginId} />
    : props.children({});
}

function RoutedReviewNavigation({ pluginId, marketItem, name, installedVersion, pluginFallback, onChanged, children }: ReviewNavigationProps & { pluginId: string }) {
  const { t } = useTranslation();
  const ratingCount = usePluginRatingStatistics(marketItem)?.count;
  const hasFeedback = usePluginReviewUpdates().feedback?.some(item => item.kind !== 'public' && item.pluginId === pluginId);
  const reviewLabel = ratingCount
    ? t('settings.ghosts.reviews.tabWithCount', { count: ratingCount })
    : t('settings.ghosts.reviews.tab');
  const location = useLocation();
  const navigate = useNavigate();
  const id = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const detailTab = useRef<HTMLButtonElement>(null);
  const reviewTab = useRef<HTMLButtonElement>(null);
  const source = useRef<{ node: HTMLButtonElement; top: number } | null>(null);
  const focusDetailTab = useRef(false);
  const [pastTabs, setPastTabs] = useState(false);
  const route = location.state?.pluginReview;
  const currentUrl = { pathname: location.pathname, search: location.search, hash: location.hash };
  const showingReviews = route?.pluginId === pluginId;

  useEffect(() => {
    const node = tabs.current;
    const scroller = node?.closest('main');
    if (!node || !scroller || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      setPastTabs(entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0));
    }, { root: scroller, rootMargin: '-64px 0px 0px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const scroller = tabs.current?.closest('main');
    if (!scroller) return;
    if (showingReviews) {
      scroller.scrollTop = 0;
      reviewTab.current?.focus({ preventScroll: true });
    } else if (source.current) {
      const direct = focusDetailTab.current;
      const top = direct
        ? Math.min(source.current.top, Math.max(0, (tabs.current?.getBoundingClientRect().top ?? 0) -
          scroller.getBoundingClientRect().top + scroller.scrollTop - 65))
        : source.current.top;
      scroller.scrollTop = top;
      const bounds = tabs.current?.getBoundingClientRect();
      if (bounds) setPastTabs(bounds.bottom <= scroller.getBoundingClientRect().top + 64);
      const opener = source.current.node;
      const focus = () => {
        (direct || !opener.isConnected || opener.closest('[hidden]') !== null ? detailTab.current : opener)?.focus({ preventScroll: true });
      };
      if (!direct && opener.isConnected && opener.closest('[hidden]')) {
        const frame = requestAnimationFrame(focus);
        focusDetailTab.current = false;
        return () => cancelAnimationFrame(frame);
      }
      focus();
      focusDetailTab.current = false;
    }
  }, [showingReviews, location.key]);

  function open(node: HTMLButtonElement) {
    if (showingReviews) return;
    source.current = { node: node === reviewTab.current ? detailTab.current ?? node : node, top: tabs.current?.closest('main')?.scrollTop ?? 0 };
    void navigate(currentUrl, {
      state: { ...location.state, pluginReview: { pluginId } },
      preventScrollReset: true,
    });
  }
  function showDetails() {
    if (!showingReviews) return;
    if (route?.direct) {
      clearPluginReviewLocation(location, navigate);
      detailTab.current?.focus({ preventScroll: true });
      return;
    }
    focusDetailTab.current = true;
    void navigate(-1);
  }
  function leaveDetail(onBack: () => void) {
    if (showingReviews) clearPluginReviewLocation(location, navigate);
    onBack();
  }
  const openReviews: MouseEventHandler<HTMLButtonElement> = event => open(event.currentTarget);
  const renderDetails = (details: ReactNode) => <>
    <div ref={tabs} role="tablist" aria-label={t('settings.ghosts.market.details')}
      className="mt-3 flex gap-5 border-b border-[var(--border-default)]"
      onKeyDown={event => {
        const key = event.key;
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
        event.preventDefault();
        const reviews = key === 'End' || (key !== 'Home' && !showingReviews);
        if (reviews && reviewTab.current) open(detailTab.current ?? reviewTab.current);
        else if (!reviews) showDetails();
      }}>
      {(['detail', 'reviews'] as const).map(tab => {
        const reviews = tab === 'reviews';
        const selected = reviews === showingReviews;
        return <button key={tab} type="button" role="tab" ref={reviews ? reviewTab : detailTab}
          id={`${id}-${tab}-tab`} aria-controls={`${id}-${tab}-panel`}
          aria-selected={selected} tabIndex={selected ? 0 : -1}
          className={cn('min-h-10 border-b-2 px-1 text-14 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            selected ? 'border-[var(--text-primary)] font-medium text-[var(--text-primary)]'
              : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]')}
          onClick={reviews ? openReviews : showDetails}>
          {reviews ? reviewLabel : t('settings.ghosts.market.details')}
          {reviews && !showingReviews && hasFeedback ? <AttentionDot tone="done" className="ms-1 inline-block align-middle" /> : null}
        </button>;
      })}
    </div>
    <div role="tabpanel" id={`${id}-detail-panel`} aria-labelledby={`${id}-detail-tab`} tabIndex={0} hidden={showingReviews}
      className="plugin-detail-tab-panel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]">
      {details}
    </div>
    <div role="tabpanel" id={`${id}-reviews-panel`} aria-labelledby={`${id}-reviews-tab`} tabIndex={0} hidden={!showingReviews}
      className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]">
      {showingReviews ? <PluginReviewsSection request={{ pluginId }} name={name} marketItem={marketItem}
        installedVersion={installedVersion} pluginFallback={pluginFallback} onChanged={onChanged} /> : null}
    </div>
  </>;
  return children({ openReviews, showShortcut: pastTabs && !showingReviews, leaveDetail, renderDetails });
}
