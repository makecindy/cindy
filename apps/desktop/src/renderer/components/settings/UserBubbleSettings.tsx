import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { bubbleHueColor, parseUserBubblePreference, USER_BUBBLE_PRESETS, userBubbleSeed } from '@cindy/maker-shared';

import { setDesktopUserBubblePreference, useDesktopUserBubblePreference } from '@/appearance/userBubblePreference';
import { ChatBubble } from '@/components/chat/ChatBubble';
import { SettingsCard, SettingsField, SettingsSection } from '@/components/ui/settings-rows';
import { cn } from '@/lib/utils';

import { appearanceSettings } from './AppearanceSection.settings-search';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { useSettingDefinition } from './useSettingDefinition';

export function UserBubbleSettings() {
  const { t } = useTranslation();
  const preference = useDesktopUserBubblePreference();
  const titleId = useId();
  const setting = useSettingDefinition(appearanceSettings.userBubble);
  const isCustom = preference.startsWith('#');
  const customColor = userBubbleSeed(preference) ?? bubbleHueColor(210);

  return (
    <SettingsSection {...setting.anchorProps} headingLevel={3} titleId={titleId} title={setting.title} aria-labelledby={titleId}>
      <SettingsCard>
        <SettingsField
          title={t('settings.appearance.userBubble.presets')}
          hint={setting.description}
          action={
            <DefaultOverrideControls
              isCustomized={preference !== 'default'}
              onReset={() => setDesktopUserBubblePreference('default')}
            />
          }
        >
          <div role="group" aria-label={t('settings.appearance.userBubble.preview')} className="flex flex-col gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-3">
            <ChatBubble speaker="user" own className="self-end">
              {t('settings.appearance.userBubble.sampleUser')}
            </ChatBubble>
            <ChatBubble bare>
              {t('settings.appearance.userBubble.sampleAssistant')}
            </ChatBubble>
          </div>
          <div role="radiogroup" aria-label={t('settings.appearance.userBubble.presets')} className="flex flex-wrap gap-2">
            {USER_BUBBLE_PRESETS.map(preset => (
              <label key={preset} className="cursor-pointer">
                <input
                  {...setting.controlProps}
                  type="radio"
                  name={titleId}
                  className="peer sr-only"
                  checked={preference === preset}
                  onChange={() => setDesktopUserBubblePreference(preset)}
                />
                <span className="flex min-h-8 items-center gap-2 rounded-full border border-[var(--border-default)] px-3 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)] peer-checked:border-[var(--accent-emphasis)] peer-checked:bg-[var(--surface-chip)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--focus-ring)]">
                  <span
                    aria-hidden="true"
                    className="size-3.5 shrink-0 rounded-full border border-[var(--border-default)]"
                    style={{ backgroundColor: userBubbleSeed(preset) ?? 'var(--msg-user-bg)' }}
                  />
                  {t(`settings.appearance.userBubble.${preset}`)}
                </span>
              </label>
            ))}
          </div>
          <label
            data-custom-selected={isCustom ? 'true' : undefined}
            className={cn(
              'flex min-h-8 w-fit cursor-pointer items-center gap-2 rounded-full border px-2.5 py-1 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)]',
              isCustom ? 'border-[var(--accent-emphasis)] bg-[var(--surface-chip)]' : 'border-[var(--border-default)]',
            )}
          >
            <input
              {...setting.controlProps}
              type="color"
              className="h-6 w-8 cursor-pointer rounded border border-[var(--border-default)] bg-transparent p-0.5 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              value={customColor}
              onChange={event => setDesktopUserBubblePreference(parseUserBubblePreference(event.currentTarget.value))}
            />
            <span>{t('settings.appearance.userBubble.custom')}</span>
          </label>
        </SettingsField>
      </SettingsCard>
    </SettingsSection>
  );
}
