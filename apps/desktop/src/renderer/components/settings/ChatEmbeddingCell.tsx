import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Database } from 'lucide-react';

import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { toast } from '@/lib/toast';
import { SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { createLogger } from '@/lib/logger';
import { chatEmbeddingFailureKey, refreshChatEmbeddingFromMain } from '@/lib/chatEmbeddingStore';
import { useChatEmbedding } from '@/hooks/useChatEmbedding';
import { DefaultOverrideControls } from './DefaultOverrideControls';

const log = createLogger('ChatEmbeddingCell');

export function ChatEmbeddingCell() {
  const { t } = useTranslation();
  const { enabled, configuredEnabled, available, isCustomized, beginMutation, completeMutation, rollbackMutation } =
    useChatEmbedding();
  const [pending, setPending] = useState(false);

  const handleToggle = useCallback(
    async (next: boolean) => {
      const token = beginMutation(next);
      setPending(true);
      try {
        const settings = await window.electronAPI.maker.chatEmbeddingSet(next, {
          dataOwnerId: token.dataOwnerId,
          ownerGeneration: token.ownerGeneration,
        });
        if (completeMutation(token, settings)) {
          toast.success(
            t(
              next
                ? 'settings.chatEmbedding.toast.enabled'
                : 'settings.chatEmbedding.toast.disabled',
            ),
          );
        }
      } catch (err) {
        log.warn('chatEmbeddingSet failed', err);
        if (rollbackMutation(token)) {
          toast.error(t(chatEmbeddingFailureKey(err)));
          void refreshChatEmbeddingFromMain();
        }
      } finally {
        setPending(false);
      }
    },
    [beginMutation, completeMutation, rollbackMutation, t],
  );

  const handleReset = useCallback(async () => {
    const token = beginMutation();
    setPending(true);
    try {
      const next = await window.electronAPI.maker.chatEmbeddingReset({
        dataOwnerId: token.dataOwnerId,
        ownerGeneration: token.ownerGeneration,
      });
      if (completeMutation(token, next)) toast.success(t('settings.defaults.restored'));
    } catch (err) {
      log.warn('chatEmbeddingReset failed', err);
      if (rollbackMutation(token)) {
        const unclaimed = extractIpcError(err)?.code === 'CHAT_EMBEDDING_LEGACY_OPT_OUT_UNCLAIMED';
        toast.error(t(unclaimed ? 'ipcError.CHAT_EMBEDDING_LEGACY_OPT_OUT_UNCLAIMED' : 'settings.defaults.restoreFailed'));
        void refreshChatEmbeddingFromMain();
      }
    } finally {
      setPending(false);
    }
  }, [beginMutation, completeMutation, rollbackMutation, t]);

  return (
    <ChatEmbeddingCellView
      enabled={configuredEnabled ?? enabled}
      available={available}
      isCustomized={isCustomized}
      pending={pending}
      handleToggle={handleToggle}
      handleReset={handleReset}
    />
  );
}

export function ChatEmbeddingCellView({
  enabled,
  available,
  isCustomized,
  pending,
  handleToggle,
  handleReset,
}: {
  enabled: boolean;
  available?: boolean;
  isCustomized: boolean;
  pending: boolean;
  handleToggle: (next: boolean) => Promise<void>;
  handleReset: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(additionalSettings.chatEmbedding);

  return (
    <SettingsRow
      {...setting.anchorProps}
      lead={
        <span
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
            'bg-[var(--settings-input-bg)]',
          )}
        >
          <Database size={18} className="text-[var(--settings-section-title)]" />
        </span>
      }
      title={setting.title}
      hint={available === false ? t('settings.chatEmbedding.cell.runtimeUnavailable') : setting.description}
      trailing={
        <div className="flex items-center gap-2">
          <DefaultOverrideControls
            isCustomized={isCustomized}
            disabled={pending}
            onReset={() => void handleReset()}
          />
          <Switch
            {...setting.controlProps}
            checked={enabled}
            disabled={pending || (available === false && !enabled)}
            onCheckedChange={(v) => void handleToggle(v)}
            aria-label={t('settings.chatEmbedding.toggleAria')}
          />
        </div>
      }
    />
  );
}
