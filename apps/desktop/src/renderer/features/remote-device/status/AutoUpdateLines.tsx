import type { AutoUpdateWindow } from '@cindy/device-link';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import {
  buildAutoUpdateWindowOptions,
  deserializeAutoUpdateWindow,
  serializeAutoUpdateWindow,
} from '@/features/device-link/autoUpdateWindowOptions';
import type { AutoUpdatePatch } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import { toast } from '@/lib/toast';
import { Line } from './parts';
import { useStatus } from './statusContext';

const MIXED = 'mixed';

export function useSaveAutoUpdate(ids: readonly string[]): (patch: AutoUpdatePatch) => Promise<void> {
  const { t } = useTranslation();
  const { update } = useStatus();
  return async (patch) => {
    if (!(await update.setAutoUpdate(ids, patch))) {
      toast.error(t('settings.devices.updateDialog.policySaveFailed'));
    }
  };
}

export function AutoUpdateLines({
  label,
  hint,
  note,
  value,
  windowHint,
  save,
}: {
  label: string;
  hint?: string;
  note?: string | null;
  value: { on: boolean; window: AutoUpdateWindow | null | undefined } | null;
  windowHint?: string;
  save: (patch: AutoUpdatePatch) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const run = async (patch: AutoUpdatePatch) => {
    setSaving(true);
    try {
      await save(patch);
    } finally {
      setSaving(false);
    }
  };
  const windowLabel = t('settings.about.autoUpdateWindowLabel');
  return (
    <>
      <Line
        label={label}
        hint={hint}
        end={
          value ? (
            <>
              {note}
              <Switch
                aria-label={label}
                checked={value.on}
                disabled={saving}
                onCheckedChange={(on) => void run({ autoRelaunchOnIdle: on })}
              />
            </>
          ) : (
            <Spinner size={12} />
          )
        }
      />
      {value?.on ? (
        <Line
          label={windowLabel}
          hint={windowHint}
          end={
            <Select
              label={windowLabel}
              size="compact"
              width="sm"
              value={value.window === undefined ? MIXED : serializeAutoUpdateWindow(value.window)}
              options={[
                ...(value.window === undefined
                  ? [{ value: MIXED, label: t('statusDevices.update.auto.mixedWindow'), disabled: true }]
                  : []),
                ...buildAutoUpdateWindowOptions(t, value.window),
              ]}
              onValueChange={(next) => void run({ autoUpdateWindow: deserializeAutoUpdateWindow(next) })}
              disabled={saving}
            />
          }
        />
      ) : null}
    </>
  );
}
