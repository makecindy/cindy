import { FileInput } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

export function PluginFileOpenerSwitch({
  ghostId,
  name,
  extensions,
  surfaceClassName,
}: {
  ghostId: string;
  name: string;
  extensions: readonly string[];
  surfaceClassName: string;
}) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<{ enabled: boolean; automatic: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    const api = window.electronAPI.ghosts;
    if (typeof api.fileOpener !== 'function') return undefined;
    api.fileOpener(ghostId).then(
      (result) => {
        if (alive) setPrefs(result.declared ? result : null);
      },
      () => {
        if (alive) setPrefs(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [ghostId]);

  if (!prefs) return null;

  const rows = [
    { mode: 'manual', field: 'enabled', title: t('settings.ghosts.detail.fileOpenerTitle'),
      description: t('settings.ghosts.detail.fileOpenerDescription', { name, extensions: extensions.join(' ') }) },
    { mode: 'automatic', field: 'automatic', title: t('settings.ghosts.detail.fileOpenerAutomaticTitle'),
      description: t('settings.ghosts.detail.fileOpenerAutomaticDescription', { name, extensions: extensions.join(' ') }) },
  ] as const;

  return (
    <>
      {rows.map(({ mode, field, title, description }) => (
        <div key={mode} className={cn(surfaceClassName, 'flex min-h-20 items-center gap-3 rounded-xl px-5 py-4')}>
          <FileInput size={18} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-14 font-medium leading-[1.571] text-[var(--text-primary)]">{title}</p>
            <p className="mt-0.5 text-13 leading-[1.54] text-[var(--text-secondary)]">{description}</p>
          </div>
          <Switch
            checked={prefs[field]}
            disabled={saving}
            aria-label={title}
            onCheckedChange={async (next) => {
              setSaving(true);
              setPrefs({ ...prefs, [field]: next });
              try {
                const result = await window.electronAPI.ghosts.setFileOpener(ghostId, next, mode);
                setPrefs(result.declared ? result : null);
              } catch {
                setPrefs(prefs);
              } finally {
                setSaving(false);
              }
            }}
          />
        </div>
      ))}
    </>
  );
}
