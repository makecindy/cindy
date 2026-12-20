import { useState } from 'react';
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

export function FeishuReplyRows({ id }: { id: string }) {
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
