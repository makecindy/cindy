import { generalSettings } from './GeneralSettings.settings-search';
import { useTranslation } from 'react-i18next';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { setNewBotDefaultPermissionMode, useNewMakerDraft } from '@/state/newMakerDraft';
import { DefaultOverrideControls } from './DefaultOverrideControls';

const DEFAULT_MODES = ['auto', 'bypassPermissions'] as const;

export function NewBotDefaultPermissionSection() {
  const { t } = useTranslation();
  const draft = useNewMakerDraft();
  const override = draft.newBotDefaultPermissionMode;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-14 font-medium text-[var(--settings-section-title)]">
          {t(generalSettings.newBotPermission.titleKey)}
        </h3>
        <DefaultOverrideControls isCustomized={override != null}
          onReset={() => setNewBotDefaultPermissionMode(null)} />
      </div>
      <PermissionSelector permissionMode={override ?? 'auto'}
        vendorKey="cc" triggerVariant="field" allowedModes={DEFAULT_MODES}
        ariaContext={t(generalSettings.newBotPermission.titleKey)}
        onPermissionModeChange={(mode) => setNewBotDefaultPermissionMode(mode === 'bypassPermissions' ? 'bypassPermissions' : 'auto')} />
    </div>
  );
}
