import { useTranslation } from 'react-i18next';

export function BotsListView() {
  const { t } = useTranslation();

  return (
    <main className="flex h-full items-center justify-center p-6">
      <p className="text-center text-14 leading-[1.43] text-[var(--text-tertiary)]">
        {t('bots.list.selectChat')}
      </p>
    </main>
  );
}
