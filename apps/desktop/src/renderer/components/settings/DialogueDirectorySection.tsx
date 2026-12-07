import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Copy, Folder, Info, MoreHorizontal, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SETTINGS_HINT, SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { DialogueWorkspaceSettingsState } from '../../../shared/dialogueWorkspaceSettings';
import { dialogueDirectoryDisplayParts } from './dialogueDirectoryDisplay';

export function DialogueDirectorySection({ embedded = false }: { embedded?: boolean } = {}) {
  const setting = useSettingDefinition(additionalSettings.dialogueDirectory);
  const { t } = useTranslation();
  const [state, setState] = useState<DialogueWorkspaceSettingsState | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const api = window.electronAPI.dialogueWorkspace;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const request = ++revision.current;
    void api.get().then((value) => { if (active && request === revision.current) setState(value); }).catch((error) => {
      if (active) toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.dialogueDirectoryFailed' })));
    });
    return () => { active = false; revision.current++; };
  }, [api, t]);

  const update = async (action: 'choose' | 'reset') => {
    if (pending.current) return;
    pending.current = true;
    const request = ++revision.current;
    setBusy(true);
    try {
      const value = await api[action]();
      if (request === revision.current) setState(value);
    } catch (error) {
      toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.dialogueDirectoryFailed' })));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const copyPath = async () => {
    if (!state) return;
    try {
      await navigator.clipboard.writeText(state.directory);
      toast.success(t('settings.about.storage.dialogueDirectoryCopied'));
    } catch {
      toast.error(t('settings.about.storage.dialogueDirectoryCopyFailed'));
    }
  };

  const openDirectory = async () => {
    if (!state) return;
    try {
      const result = await api.open();
      if (!result.success) toast.error(t('ccAgent.common.openFolderFailed'));
    } catch {
      toast.error(t('ccAgent.common.openFolderFailed'));
    }
  };

  if (!api) return null;
  const row = (
    <SettingsRow
      {...(embedded ? setting.anchorProps : {})}
      wrap
      title={
        <span className="inline-flex items-center gap-1.5">
          <span role="heading" aria-level={3}>{setting.title}</span>
          {embedded && setting.description && (
            <Tip text={setting.description}>
              <span
                tabIndex={0}
                className="inline-flex items-center text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded-full"
                aria-label={setting.description}
              >
                <Info size={13} aria-hidden />
              </span>
            </Tip>
          )}
        </span>
      }
      tag={state && <Badge>
        {t(state.isCustomized ? 'settings.defaults.customizedBadge' : 'settings.about.storage.dialogueDirectoryDefault')}
      </Badge>}
      hint={state && (
        <span className="flex min-w-0 items-center gap-1.5 font-mono text-12">
          <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          {dialogueDirectoryDisplayParts(state.directory, window.electronAPI.platform).map((part, index) => (
            <span key={index} className="flex min-w-0 items-center gap-1">
              {index > 0 && <ChevronRight size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
              <span className="max-w-[180px] truncate">{part}</span>
            </span>
          ))}
          <Popover>
            <PopoverTrigger asChild>
              <Tip text={t('settings.about.storage.dialogueDirectoryFullPath')}>
                <Button {...setting.controlProps} variant="secondary" tone="quiet" size="xs" compact className="w-6 px-0" aria-label={t('settings.about.storage.dialogueDirectoryFullPath')}>
                  <MoreHorizontal size={14} aria-hidden />
                </Button>
              </Tip>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-[340px] max-w-[calc(100vw-32px)] rounded-xl border-[var(--border-default)] bg-[var(--surface-elevated)] p-4 text-[var(--text-primary)] shadow-none">
              <p className="mb-2 text-12 text-[var(--text-secondary)]">{t('settings.about.storage.dialogueDirectoryFullPath')}</p>
              <p className="select-text break-all font-mono text-12 leading-relaxed">{state.directory}</p>
              <p className="mt-2 text-12 leading-relaxed text-[var(--text-secondary)]">{t('settings.about.storage.dialogueDirectoryDetails')}</p>
              <Button {...setting.controlProps} variant="secondary" size="sm" compact className="mt-3 gap-1.5" onClick={() => void copyPath()}>
                <Copy size={13} aria-hidden />{t('settings.about.storage.dialogueDirectoryCopy')}
              </Button>
            </PopoverContent>
          </Popover>
        </span>
      )}
      trailing={
        <div className="flex shrink-0 items-center gap-1.5">
          {state?.isCustomized && (
            <Tip text={t('settings.about.storage.dialogueDirectoryReset')}>
              <Button {...setting.controlProps} variant="secondary" tone="quiet" size="sm" compact className="w-7 px-0" disabled={busy} aria-label={t('settings.about.storage.dialogueDirectoryReset')} onClick={() => void update('reset')}>
                <RotateCcw size={14} aria-hidden />
              </Button>
            </Tip>
          )}
          <Tip text={t('settings.about.storage.dialogueDirectoryOpen')}>
            <Button {...setting.controlProps} variant="secondary" tone="quiet" size="sm" compact className="w-7 px-0" disabled={busy || !state} aria-label={t('settings.about.storage.dialogueDirectoryOpen')} onClick={() => void openDirectory()}>
              <Folder size={14} aria-hidden />
            </Button>
          </Tip>
          <Button {...setting.controlProps} variant="secondary" size="sm" compact disabled={busy} onClick={() => void update('choose')}>
            {t('settings.about.storage.dialogueDirectoryChoose')}
          </Button>
        </div>
      }
    />
  );
  if (embedded) return row;
  return (
    <SettingsCard {...setting.anchorProps}>
      {row}
      <SettingsBlock>
        <p className={cn('flex items-start gap-1.5', SETTINGS_HINT)}>
          <Info size={13} className="mt-0.5 shrink-0" aria-hidden />{setting.description}
        </p>
      </SettingsBlock>
    </SettingsCard>
  );
}
