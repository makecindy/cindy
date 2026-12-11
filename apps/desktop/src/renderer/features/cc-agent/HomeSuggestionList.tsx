import { Button } from '@/components/ui/button';
import { Fragment, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AppWindow,
  BookOpen,
  CalendarCheck,
  Code2,
  Eye,
  FileText,
  FolderDown,
  FolderGit2,
  Folders,
  Gamepad2,
  Gauge,
  Hammer,
  HardDrive,
  Images,
  MessageSquarePlus,
  Newspaper,
  Puzzle,
  Receipt,
  Shuffle,
  Sparkles,
  TrendingUp,
  Wallet,
  Wifi,
  X,
  type LucideIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';

import {
  type HomeSuggestionId,
  isHomeSuggestionsHidden,
  setHomeSuggestionsHidden,
} from './homeSuggestions';
import {
  buildHomeTaskCatalog,
  nextHomeTaskBatch,
  readPluginRecommendationSnapshot,
  type HomeTaskBatch,
  type HomeTaskSuggestion,
} from './pluginHomeSuggestions';

const ICONS: Record<HomeSuggestionId, LucideIcon> = {
  downloadsDesktop: FolderDown,
  whatCindyCanDo: Sparkles,
  recentDocs: FileText,
  listCodeProjects: Code2,
  storageUsage: HardDrive,
  unusedApps: AppWindow,
  uncommittedChanges: FolderGit2,
  devEnvironment: Hammer,
  whySlow: Gauge,
  diagnoseNetwork: Wifi,
  subscriptionSpend: Receipt,
  expenseTracker: Wallet,
  stockDigest: TrendingUp,
  morningBrief: Newspaper,
  watchWebpage: Eye,
  kidsGame: Gamepad2,
  habitTracker: CalendarCheck,
  organizeFolder: Folders,
  photoTimeline: Images,
  photoAlbumPage: Images,
  exploreRepo: BookOpen,
  initAgentDoc: FileText,
  makePlugin: Puzzle,
  sendFeedback: MessageSquarePlus,
  readOwnSource: Code2,
};

export function HomeSuggestionList({
  narrow,
  onSelect,
  onPluginSelect,
  onPreviewChange,
  composerTextFor,
  includePlugins = true,
}: {
  narrow: boolean;
  onSelect: (id: HomeSuggestionId) => void;
  onPluginSelect?: (suggestion: HomeTaskSuggestion) => void;
  onPreviewChange?: (suggestion: HomeTaskSuggestion | null) => void;
  composerTextFor?: (suggestion: HomeTaskSuggestion) => string;
  includePlugins?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const batchSize = narrow ? 2 : 4;
  const draw = (previous: HomeTaskBatch | null, snapshot = readPluginRecommendationSnapshot()) => {
    const batch = nextHomeTaskBatch(
      buildHomeTaskCatalog(
        snapshot,
        i18n?.resolvedLanguage ?? i18n?.language ?? 'en',
        t,
        includePlugins && !!onPluginSelect,
      ),
      snapshot,
      previous,
      batchSize,
    );
    return { ...batch, ownerId: snapshot.ownerId };
  };
  const [batch, setBatch] = useState(() => draw(null));
  const refreshHydratedRecommendations = useEffectEvent(() => {
    const snapshot = readPluginRecommendationSnapshot();
    setBatch((previous) => previous.ownerId === snapshot.ownerId ? previous : draw(null, snapshot));
  });
  const pluginsEnabled = includePlugins && !!onPluginSelect;
  useEffect(() => {
    if (!pluginsEnabled) return;
    const unsubscribe = window.electronAPI?.ghosts?.onRecentUsageChanged?.(() => refreshHydratedRecommendations());
    refreshHydratedRecommendations();
    return unsubscribe;
  }, [pluginsEnabled]);
  const [hidden, setHidden] = useState(isHomeSuggestionsHidden);
  const onPreviewChangeRef = useRef(onPreviewChange);
  onPreviewChangeRef.current = onPreviewChange;
  useEffect(() => () => onPreviewChangeRef.current?.(null), []);
  const hoveredRef = useRef<HomeTaskSuggestion | null>(null);
  const setHovered = (item: HomeTaskSuggestion | null) => {
    hoveredRef.current = item;
    onPreviewChange?.(item);
  };
  const descriptionIdPrefix = useId();

  if (batchSize > batch.displayedCount) {
    setBatch({ ...batch, displayedCount: batchSize });
  }
  const visible = batch.items.slice(0, batchSize);
  const visibleKey = visible.map((item) => item.id).join('\n');
  useEffect(() => {
    const hovered = hoveredRef.current;
    if (hovered && !visibleKey.split('\n').includes(hovered.id)) setHovered(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setHovered 每次渲染重建,只在可见集合变化时核对
  }, [visibleKey]);

  if (hidden) return null;

  return (
    <div data-testid="home-suggestions" className="group/sug mt-4 w-full">
      <div className="flex flex-col items-start gap-px">
        {visible.map((item) => {
          const { id } = item;
          const Icon = item.builtinId ? ICONS[item.builtinId] : Puzzle;
          return (
            <Fragment key={id}>
              <button
                type="button"
                data-testid={`home-suggestion-${id}`}
                aria-describedby={`${descriptionIdPrefix}-${id}`}
                onClick={() => {
                  setHovered(null);
                  if (item.builtinId) onSelect(item.builtinId);
                  else onPluginSelect?.(item);
                }}
                onMouseEnter={() => setHovered(item)}
                onMouseLeave={() => setHovered(null)}
                className={cn(
                  'inline-flex h-[38px] max-w-full items-center gap-2.5 rounded-full px-3',
                  'text-14 text-[var(--text-secondary)] transition-colors',
                  'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <Icon size={16} strokeWidth={2} className="shrink-0 text-current" />
                <span className="min-w-0 truncate">{item.label}</span>
              </button>
              <span id={`${descriptionIdPrefix}-${id}`} className="sr-only">
                {composerTextFor ? composerTextFor(item) : item.prompt}
              </span>
            </Fragment>
          );
        })}
      </div>
      <div className="mt-0.5 flex items-center gap-1.5 pl-1.5">
        <Button
          variant="secondary"
          size="xs"
          compact
          tone="quiet"
          type="button"
          data-testid="home-suggestions-shuffle"
          onClick={() => {
            setHovered(null);
            setBatch((previous) => draw(previous));
          }}
          className="opacity-0 group-hover/sug:opacity-100 focus-visible:opacity-100"
        >
          <Shuffle size={11} strokeWidth={2} />
          {t('newChat.homeSuggestions.shuffle')}
        </Button>
        <Button
          variant="secondary"
          size="xs"
          compact
          tone="quiet"
          type="button"
          data-testid="home-suggestions-dismiss"
          onClick={() => {
            setHovered(null);
            setHomeSuggestionsHidden(true);
            setHidden(true);
          }}
          className="opacity-0 group-hover/sug:opacity-100 focus-visible:opacity-100"
        >
          <X size={11} strokeWidth={2} />
          {t('newChat.homeSuggestions.dismiss')}
        </Button>
      </div>
    </div>
  );
}
