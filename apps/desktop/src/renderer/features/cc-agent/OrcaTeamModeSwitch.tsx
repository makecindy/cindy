import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { SegmentedControl } from '@/components/ui/segmented-control';

const seenKey = 'featureIntro.orcaTeam.seen';
const listeners = new Set<() => void>();
let seenInWindow = false;

function getSeen() {
  if (seenInWindow) return true;
  try {
    return localStorage.getItem(seenKey) === '1';
  } catch {
    return false;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === seenKey) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function OrcaTeamModeSwitch({ team, disabled, disabledReason, onChange }: {
  team: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (team: boolean) => void;
}) {
  const { t } = useTranslation();
  const seen = useSyncExternalStore(subscribe, getSeen);
  return (
    <span title={disabledReason} className="inline-flex">
      <SegmentedControl<'single' | 'team'>
        aria-label={t('orca.teamMode.label')}
        density="sm"
        className="worker-team-mode-switch"
        value={team ? 'team' : 'single'}
        disabled={disabled}
        options={[
          { value: 'single', label: t('orca.teamMode.single') },
          {
            value: 'team',
            title: seen || disabledReason ? undefined : t('orca.teamMode.newHint'),
            label: <span className="relative">
              {t('orca.teamMode.team')}
              {!seen && !disabled && <span data-testid="orca-team-new-dot" aria-hidden className="absolute -right-1.5 -top-0.5 size-1.5 rounded-full bg-[var(--error-fg)]" />}
            </span>,
          },
        ]}
        onValueChange={(value) => {
          if (value === 'team' && !seen) {
            try {
              localStorage.setItem(seenKey, '1');
            } catch {
              seenInWindow = true;
            }
            for (const listener of listeners) listener();
          }
          onChange(value === 'team');
        }}
      />
    </span>
  );
}
