import type { Readiness } from '@/hooks/useVendorReadiness';
import { useTranslation } from 'react-i18next';

const BADGE_MAP: Record<Exclude<Readiness, 'loading'>, string> = {
  ready: '🟢',
  unauthenticated: '🟡',
  'binary-missing': '🔴',
  'engine-directory-unavailable': '🔴',
};

interface VendorReadinessBadgeProps {
  readiness: Readiness;
}

export function VendorReadinessBadge({ readiness }: VendorReadinessBadgeProps) {
  const { t } = useTranslation();
  if (readiness === 'loading') {
    return (
      <span className="text-10 text-muted-foreground" aria-label={t('sidebar.vendorReadiness.loading')}>
        ●
      </span>
    );
  }
  return (
    <span aria-label={t(`sidebar.vendorReadiness.${readiness === 'engine-directory-unavailable' ? 'binary-missing' : readiness}`)}>{BADGE_MAP[readiness]}</span>
  );
}
