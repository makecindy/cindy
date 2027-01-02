import { useTranslation } from 'react-i18next';
import type { ModelGroupRecoveryStop } from '../../../shared/modelGroupRecoveryStop';

export function ModelGroupRecoveryDetails({ detail }: { detail: ModelGroupRecoveryStop }) {
  const { t } = useTranslation();
  return (
    <div className="mt-1 break-words text-12 leading-[1.667] text-[var(--text-secondary)]">
      {detail.stop === 'recovery-budget-exhausted' ? t('modelGroups.recovery.budget') : (
        <>
          <div>{t('modelGroups.recovery.exhausted')}</div>
          <ol className="max-h-32 overflow-y-auto">
            {detail.candidates.map(({ modelName, reason }, index) => (
              <li key={index}>
                {index + 1}. {modelName && <>{modelName} · </>}
                {reason === 'off' || reason === 'unavailable' || reason === 'limited' || reason === 'belowReserve' || reason === 'noVision'
                  ? t(`modelGroups.why.${reason}`) : t(`modelGroups.recovery.${reason}`)}
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
