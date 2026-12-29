import { CheckCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { toast } from '@/lib/toast';
import { clearLocalUnread } from './localUnread';

export function ClearLocalUnread() {
  const { t } = useTranslation();
  const label = t('localUnread.clear');
  return (
    <ChromeIconButton
      aria-label={label}
      tooltip={label}
      tooltipSide="bottom"
      onClick={() => {
        const { cleared, skipped, undo } = clearLocalUnread();
        const result = t('localUnread.result', { cleared });
        toast.info(skipped ? [result, t('localUnread.kept', { skipped })].join(' · ') : result, {
          duration: 8000,
          pauseOnHover: true,
          action: cleared ? { label: t('shortcuts.toast.undo'), onClick: undo } : undefined,
        });
      }}
    >
      <CheckCheck size={15} aria-hidden="true" />
    </ChromeIconButton>
  );
}
