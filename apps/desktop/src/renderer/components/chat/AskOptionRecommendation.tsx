import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';

export function AskOptionRecommendationBadge() {
  const { t } = useTranslation();
  return (
    <Badge tone="neutral" size="sm" className="self-start" icon={<Sparkles size={11} aria-hidden="true" />}>
      {t('chat.askUserQuestion.recommended')}
    </Badge>
  );
}
