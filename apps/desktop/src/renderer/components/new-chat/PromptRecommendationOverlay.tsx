import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import { cn } from '@/lib/utils';

export function PromptRecommendationOverlay({ recommendedPrompt, onClick, belowMention = false }: {
  recommendedPrompt: string | null;
  onClick: () => void;
  belowMention?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        !belowMention && 'absolute left-0 top-0',
        'pointer-events-none inline-flex max-w-full min-w-0 items-center py-[3px]',
        'text-15 leading-[1.467] font-normal',
        'text-[var(--chat-input-placeholder-subtle)]',
      )}
    >
      <span className="min-w-0 truncate" aria-hidden="true">
        {recommendedPrompt}
      </span>
      <button
        type="button"
        aria-label={`${t('newChat.chatInput.recommendationShortcut')}: ${recommendedPrompt ?? ''}`}
        className={cn(
          'pointer-events-auto ml-1 inline-flex h-4 min-w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-current',
          'bg-transparent px-0.5 text-11 font-normal leading-none text-inherit',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        )}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
      >
        {t('newChat.chatInput.recommendationShortcut')}
      </button>
    </div>
  );
}
