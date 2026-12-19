import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { ComposerPetSlot } from '@/cindy-brain/ComposerPetSlot';
import { setTararaEnabled, useTararaEnabled } from '@/hooks/useTararaEnabled';
import { Switch } from '@/components/ui/switch';
import { useTranslation } from 'react-i18next';

function Fixture() {
  const { t } = useTranslation();
  const enabled = useTararaEnabled();
  const [field, setField] = useState<HTMLTextAreaElement | null>(null);
  return <section data-pet-bounds="" className="p-8">
    <label className="flex items-center justify-between text-14">
      {t('settings.appearance.tarara.title')}
      <Switch checked={enabled} onCheckedChange={setTararaEnabled} />
    </label>
    <div className="relative mt-40">
      <ComposerPetSlot scope="fixture" field={field} activity="idle">
        {() => <textarea ref={setField} aria-label={t('settings.appearance.tarara.title')}
          className="block h-24 w-full resize-none rounded-2xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4" />}
      </ComposerPetSlot>
    </div>
  </section>;
}

mountPage({ render: () => <Fixture /> });
