import { Info, Link2, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function ProtocolInfoButton() {
  const { t } = useTranslation();
  const title = t('settings.remoteControl.v2.protocolInfo.title');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] data-[state=open]:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          aria-label={title}
          title={title}
          onClick={(e) => e.stopPropagation()}
        >
          <Info size={13} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-3.5 text-12 leading-[1.5]">
        <div className="mb-2.5 font-medium text-[var(--text-primary)]">{title}</div>
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <ShieldCheck size={13} className="shrink-0 text-[var(--status-success)]" aria-hidden />
              <span>{t('settings.remoteControl.v2.protocol.agentNet')}</span>
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-normal text-[var(--text-secondary)]">
                {t('settings.remoteControl.v2.protocolInfo.defaultTag')}
              </span>
            </div>
            <p className="text-[var(--text-secondary)]">
              {t('settings.remoteControl.v2.protocolInfo.agentNet')}
            </p>
          </div>
          <div className="h-px bg-[var(--border-default)]" />
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Link2 size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span>{t('settings.remoteControl.v2.protocol.deviceLink')}</span>
            </div>
            <p className="text-[var(--text-secondary)]">
              {t('settings.remoteControl.v2.protocolInfo.deviceLink')}
            </p>
          </div>
          <p className="border-t border-[var(--border-default)] pt-2 text-11 text-[var(--text-tertiary)]">
            {t('settings.remoteControl.v2.protocolInfo.interopNote')}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
