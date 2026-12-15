import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import {
  botImConnectionApi,
  botImConnectionFeishuReplySupported,
  setBotImConnectionFeishuReplySetting,
  useBotImConnections,
} from '@/features/bots/botImConnectionClient';
import { toast } from '@/lib/toast';
import { PERSONAL_FEISHU_CONNECTION_ID, type FeishuReplySetting } from '../../../shared/botImConnection';

function FeishuReplyRows({ id }: { id: string }) {
  const { t } = useTranslation();
  const api = botImConnectionApi();
  const { payload, apply } = useBotImConnections(api);
  const [pending, setPending] = useState<{ setting: FeishuReplySetting; enabled: boolean } | null>(null);
  const personal = id === PERSONAL_FEISHU_CONNECTION_ID;
  const connection = payload?.connections.find((item) => item.id === id && item.channel === 'feishu');
  const reply = personal ? payload?.personalFeishuReply : connection?.feishuReply;
  const save = (setting: FeishuReplySetting, enabled: boolean) => {
    setPending({ setting, enabled });
    void setBotImConnectionFeishuReplySetting(api, { id, setting, enabled })
      .then(apply)
      .catch(() => toast.error(t('bots.channels.feishuReply.saveFailed')))
      .finally(() => setPending(null));
  };
  const row = (setting: FeishuReplySetting, title: string, hint: string) => (
    <SettingsRow
      title={title}
      hint={hint}
      trailing={
        <Switch
          data-settings-search-action="Change a reply preference for the currently selected Feishu connection"
          aria-label={title}
          checked={pending?.setting === setting
            ? pending.enabled
            : setting === 'minimalProgressCard'
              ? reply?.minimalProgressCard === true
              : reply?.[setting] !== false}
          disabled={pending !== null || !payload || (!personal && !connection)
            || (setting === 'minimalProgressCard' && reply?.progressCard === false)}
          onCheckedChange={(enabled) => save(setting, enabled)}
        />
      }
    />
  );
  return (
    <>
      {row('reactions', t('bots.channels.feishuReply.reactions'), t('bots.channels.feishuReply.reactionsHint'))}
      {row('progressCard', t('bots.channels.feishuReply.progressCard'), t('bots.channels.feishuReply.progressCardHint'))}
      {row('minimalProgressCard', t('bots.channels.feishuReply.minimalProgressCard'), t('bots.channels.feishuReply.minimalProgressCardHint'))}
    </>
  );
}

export function PersonalFeishuReplySection() {
  const { t } = useTranslation();
  if (!botImConnectionFeishuReplySupported(botImConnectionApi())) return null;
  return (
    <SettingsSection title={t('settings.imBot.replyTarget.label')}>
      <SettingsCard>
        <FeishuReplyRows id={PERSONAL_FEISHU_CONNECTION_ID} />
      </SettingsCard>
    </SettingsSection>
  );
}

export function FeishuConnectionDialog({ id, title, companion, onOpenBot, children }: {
  id: string;
  title: string;
  companion: string;
  onOpenBot?: () => void;
  children: ReactElement;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>{children}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          onPointerDownOutside={(event) => event.preventDefault()}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(420px,calc(100vw-32px))] flex-col gap-3 p-4 outline-none"
        >
          <div className="flex items-center justify-between gap-3">
            <Dialog.Title className="min-w-0 break-words text-16 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
            <Dialog.Close aria-label={t('bots.close')} className="-my-1 -mr-1 flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
              <X size={16} aria-hidden />
            </Dialog.Close>
          </div>
          <SettingsCard className="min-h-0 overflow-y-auto">
            <FeishuReplyRows id={id} />
            {onOpenBot && (
              <SettingsRow title={t('settings.imBot.replyTarget.openCompanion', { name: companion })} chevron onClick={onOpenBot} />
            )}
          </SettingsCard>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
