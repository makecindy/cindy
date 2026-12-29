import { useEffect } from 'react';
import { ChevronRight, Laptop, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';
import {
  clearSetupMigrationOfferBanner,
  getSetupMigrationOfferBanner,
  openSetupMigration,
  showSetupMigrationOfferBanner,
  useSetupMigrationDialog,
  useSetupMigrationOfferBanner,
  useSetupMigrationWalkthrough,
} from './setupMigrationStore';

export function HomeMigrationHint({ ownerId, suspended }: { ownerId: string; suspended?: boolean }) {
  const { t } = useTranslation();
  const offer = useSetupMigrationOfferBanner();
  const guide = useFirstRunGuide();
  const migration = useSetupMigrationDialog();
  const walkthrough = useSetupMigrationWalkthrough();
  const visible = !suspended && offer?.kind === 'home-migration' && offer.ownerId === ownerId
    && !guide.open && !migration.open && !walkthrough;
  useEffect(() => {
    if (!visible || !offer.pending || getSetupMigrationOfferBanner() !== offer) return;
    showSetupMigrationOfferBanner({ ...offer, pending: false });
    void window.electronAPI?.setupMigration?.dismiss({ kind: 'pending-offer' }).catch(() => {});
  }, [visible, offer]);
  if (!visible) return null;

  return (
    <div className="mt-3 flex max-w-full items-center justify-center gap-1 self-center text-[var(--text-secondary)]">
      <button
        type="button"
        className="flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-13 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        title={t('setupMigration.settings.start')}
        onClick={() => openSetupMigration()}
      >
        <Laptop size={15} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        <span className="text-left">{t('firstRunGuide.steps.migration')}</span>
        <ChevronRight size={14} aria-hidden="true" className="shrink-0" />
      </button>
      <button
        type="button"
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        aria-label={t('firstRunGuide.close')}
        title={t('firstRunGuide.close')}
        onClick={clearSetupMigrationOfferBanner}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
