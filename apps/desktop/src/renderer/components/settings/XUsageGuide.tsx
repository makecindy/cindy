import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

function GuideGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-12 font-medium text-[var(--text-secondary)]">{label}</span>
      {children}
    </div>
  );
}

function GuideBody({ children }: { children: React.ReactNode }) {
  return <span className="text-12 leading-[1.45] text-[var(--text-tertiary)]">{children}</span>;
}

export function XUsageGuide({ companion = false, deviceName }: { companion?: boolean; deviceName?: string } = {}) {
  const { t } = useTranslation();
  const k = (name: string) => `settings.remoteControl.hook.x.guide.${name}`;

  return (
    <div className="flex select-text flex-col gap-3">
      <GuideGroup label={t(k('usageLabel'))}>
        <GuideBody>{deviceName ? t(k('usageBodyOnDevice'), { device: deviceName }) : t(k('usageBody'))}</GuideBody>
      </GuideGroup>

      <GuideGroup label={t(k('riskLabel'))}>
        <div className="flex gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2.5">
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
          <div className="flex flex-col gap-1.5">
            <span className="text-12 leading-[1.45] text-[var(--text-primary)]">
              {t(k('riskPublicBody'))}
            </span>
            <span className="text-12 leading-[1.45] text-[var(--text-primary)]">
              {t(companion ? 'bots.channels.officialX.riskBody' : k('riskWorkdirBody'))}
            </span>
          </div>
        </div>
      </GuideGroup>

      <GuideGroup label={t(k('withdrawLabel'))}>
        <GuideBody>{t(k('withdrawBody'))}</GuideBody>
      </GuideGroup>
    </div>
  );
}
