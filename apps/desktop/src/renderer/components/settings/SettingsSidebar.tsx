import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';

/** The same settings frame for local and cloud controllers; the caller names the page. */
export function SettingsSidebar({
  title,
  width = 260,
  onBack,
  disabled = false,
  context,
  children,
}: {
  title: string;
  width?: number;
  onBack(): void;
  disabled?: boolean;
  /** Under the title, above search: what the page is set for (e.g. the remote computer being managed). */
  context?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <aside
      // With a context, the title and context stay put in a short window and only the list below scrolls.
      className={`flex h-full min-h-0 shrink-0 flex-col gap-2 pl-6 pr-4 pt-7${context ? '' : ' overflow-y-auto'}`}
      style={{ width }}
      aria-label={title}
    >
      <div className="flex items-center gap-2.5 px-3 pb-[18px]">
        <Tip text={t('settings.back')} side="bottom">
          <button data-settings-search-action="Return from settings or close the extensions subpage"
            type="button"
            onClick={onBack}
            disabled={disabled}
            aria-label={t('settings.back')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--settings-back-icon)] transition-[color,background-color,transform] duration-150 hover:bg-titlebar-button-hover hover:text-[var(--settings-back-text)] active:scale-[0.98]"
          >
            <ArrowLeft size={20} />
          </button>
        </Tip>
        <h1 className="text-24 font-medium leading-[1.1] text-[var(--settings-back-text)]">
          {title}
        </h1>
      </div>
      {context}
      {context ? (
        // The inset padding keeps focus rings inside the scroll box.
        <div className="-mx-2 -mt-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pt-1">
          {children}
        </div>
      ) : (
        children
      )}
    </aside>
  );
}
