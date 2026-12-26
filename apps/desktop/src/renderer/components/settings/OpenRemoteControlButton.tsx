import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { remoteControlSettings } from './RemoteControlSection.settings-search';
import { settingPath } from './settingsSearchTypes';

export function OpenRemoteControlButton() {
  const { mode } = useAuth();
  const { t } = useTranslation();
  const navigate = useNavigate();
  if (mode !== 'cloud') return null;
  return (
    <button
      type="button"
      data-settings-search-action="Open the remote control settings"
      onClick={() => navigate(settingPath(remoteControlSettings.allowControl))}
      className="rounded-sm text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      {t('providerShare.entry.openRemoteControl')}
    </button>
  );
}
