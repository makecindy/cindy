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
  children,
}: {
  title: string;
  width?: number;
  onBack(): void;
  disabled?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <aside
      className="flex h-full min-h-0 shrink-0 flex-col gap-2 pl-6 pr-4 pt-7"
      style={{ width }}
      aria-label={title}
    >
      {/* 返回键和标题固定在顶部,只有下面的菜单滚动。原先它们和菜单同在一个
          overflow-y-auto 容器里:菜单项比可用高度多时(例如滚到「关于」),
          返回键会跟着滚出视野,用户只能重启客户端才回得去(#14830)。 */}
      <div className="flex shrink-0 items-center gap-2.5 px-3 pb-[18px]">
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
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </aside>
  );
}
