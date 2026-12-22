import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';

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
  context?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const navigationId = useId();
  return (
    <aside
      className={`flex h-full min-h-0 w-[var(--settings-menu-width)] max-w-[max(40%,calc(100%-320px))] shrink-0 flex-col gap-2 pl-6 pr-4 pt-7 max-sm:h-auto max-sm:max-h-[55%] max-sm:w-full max-sm:max-w-full max-sm:px-4 max-sm:pt-2${context ? '' : ' max-sm:overflow-y-auto'}`}
      style={{ '--settings-menu-width': `${width}px` } as CSSProperties}
      aria-label={title}
    >
      <div className="flex shrink-0 items-center gap-2.5 px-3 pb-[18px] max-sm:px-0 max-sm:pb-1">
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
        <h1 className="max-sm:hidden text-24 font-medium leading-[1.1] text-[var(--settings-back-text)]">
          {title}
        </h1>
        <button
          type="button"
          data-settings-search-action="Toggle narrow-window settings navigation"
          aria-controls={navigationId}
          aria-expanded={expanded}
          className="hidden min-h-8 items-center gap-2 rounded-full px-2 text-sm font-medium hover:bg-titlebar-button-hover max-sm:inline-flex"
          onClick={() => setExpanded(!expanded)}
        >
          {title}
          <ChevronDown size={16} aria-hidden className={expanded ? 'rotate-180' : undefined} />
        </button>
      </div>
      <div
        id={navigationId}
        className={expanded ? 'contents max-sm:block max-sm:overflow-y-auto' : 'contents max-sm:hidden'}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest('[role="tab"], [role="option"]')) {
            setExpanded(false);
          }
        }}
      >
        {context}
        {context ? (
          <div className="-mx-2 -mt-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pt-1">
            {children}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
            {children}
          </div>
        )}
      </div>
    </aside>
  );
}
