import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { useVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { MAX_WAKE_WORD_PHRASE_CHARS, defaultWakeWordPhrase } from '../../../../shared/wakeWord';
import { getBotProfiles, subscribeBotProfiles } from '../botStore';

export function CompanionWakeWordSettings({ botId, disabled }: { botId: string; disabled?: boolean }) {
  const { t } = useTranslation();
  const { settings, setWakeWordPhrase } = useVoiceInputSettings();
  const botName = useSyncExternalStore(
    subscribeBotProfiles,
    () => getBotProfiles().find((bot) => bot.id === botId)?.name ?? '',
  );
  const defaultPhrase = defaultWakeWordPhrase(botName);
  const stored = settings.wakeWordPhrases?.[botId] ?? '';
  const [value, setValue] = useState(stored);
  const [unresolved, setUnresolved] = useState(false);

  useEffect(() => setValue(stored), [stored]);

  useEffect(() => {
    let disposed = false;
    const api = window.electronAPI?.wakeWord;
    if (!api) return;
    const apply = (status: { unresolved: string[] }) => {
      if (!disposed) setUnresolved(status.unresolved.includes(botId));
    };
    void api.getStatus().then(apply);
    const unsubscribe = api.onStatus(apply);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [botId]);

  const commit = () => {
    if (value.trim() === stored) return;
    setWakeWordPhrase(botId, value.trim() || null);
  };

  return (
    <section className="space-y-2 border-t border-[var(--border-default)] pt-3">
      <h3 className="text-13 font-medium text-[var(--text-primary)]">
        {t('bots.wakeWord.label')}
      </h3>
      <p className="text-12 text-[var(--text-tertiary)]">
        {t('bots.wakeWord.hint', { phrase: defaultPhrase })}
      </p>
      <Input
        size="md"
        value={value}
        maxLength={MAX_WAKE_WORD_PHRASE_CHARS}
        placeholder={defaultPhrase}
        disabled={disabled}
        onChange={setValue}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur();
        }}
        ariaLabel={t('bots.wakeWord.ariaLabel')}
      />
      <p className="text-11 text-[var(--text-tertiary)]">
        {t('bots.wakeWord.supportedHint')}
      </p>
      {unresolved ? (
        <p className="text-11 text-[var(--warning-fg)]">
          {t('bots.wakeWord.unsupportedName')}
        </p>
      ) : null}
    </section>
  );
}
