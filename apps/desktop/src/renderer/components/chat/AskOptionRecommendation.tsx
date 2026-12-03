import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';

// The same inset edge and tint identify the suggestion in a prompt and its transcript.
export const recommendedOptionSurface = 'relative bg-[color-mix(in_srgb,var(--card-status-awaiting)_8%,transparent)] before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0 before:border-l-2 before:border-[var(--card-status-awaiting)] forced-colors:before:border-[Highlight]';
export const recommendedOptionHover = 'hover:bg-[color-mix(in_srgb,var(--card-status-awaiting)_14%,transparent)]';
export const recommendedOptionSelected = 'bg-[color-mix(in_srgb,var(--card-status-awaiting)_18%,transparent)] hover:bg-[color-mix(in_srgb,var(--card-status-awaiting)_18%,transparent)]';

export function AskOptionRecommendationBadge() {
  const { t } = useTranslation();
  const label = t('chat.askUserQuestion.recommended');
  return (
    <Tip text={label}>
      <span role="img" aria-label={label} className="inline-flex shrink-0 items-center justify-center self-start rounded-full bg-[color-mix(in_srgb,var(--card-status-awaiting)_15%,transparent)] p-1 text-[var(--text-primary)]">
        <Sparkles size={13} aria-hidden="true" />
      </span>
    </Tip>
  );
}
