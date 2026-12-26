import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Select } from '@/components/ui/select';
import { SETTINGS_HINT, SETTINGS_PAGE_DIVIDER, SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import {
  DEFAULT_FEISHU_GROUP_SETTINGS, type FeishuGroupSettings, type FeishuMentionedGroup,
} from '../../../shared/feishuGroupSettings';
import type { SlackHookView } from '../../../shared/hookControlIpc';
import { imBotSettings } from './ImBotSection.settings-search';

interface Props {
  appId: string;
  settings?: FeishuGroupSettings;
  searchTarget: boolean;
  activation?: number;
  listGroups(appId: string): Promise<{ groups: FeishuMentionedGroup[]; hook?: SlackHookView }>;
  save(appId: string, settings: FeishuGroupSettings): Promise<{ hook: SlackHookView }>;
  onSaved(view: SlackHookView): void;
}

type Update = (settings: FeishuGroupSettings) => FeishuGroupSettings;

const root = 'settings.remoteControl.hook.feishu.groupSettings';
const INSET_TOP_DIVIDER = 'relative before:pointer-events-none before:absolute before:inset-x-4 before:top-0 before:h-px before:bg-[var(--settings-theme-card-border)]';

function DisclosureValue({ open, text }: { open: boolean; text?: string }) {
  return (
    <span className="flex min-w-0 max-w-[58%] items-center gap-2 text-right text-12 text-[var(--text-secondary)]">
      {text && <span className="min-w-0 tabular-nums [overflow-wrap:anywhere]">{text}</span>}
      <ChevronDown size={14} aria-hidden className={cn(
        'shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)] motion-reduce:duration-0',
        open && 'rotate-180',
      )} />
    </span>
  );
}

export function FeishuGroupSettingsPanel({
  appId, settings = DEFAULT_FEISHU_GROUP_SETTINGS, searchTarget, activation, listGroups, save, onSaved,
}: Props) {
  const { t } = useTranslation();
  const contentId = useId();
  const groupsId = useId();
  const [open, setOpen] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [groups, setGroups] = useState<FeishuMentionedGroup[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [listAttempt, setListAttempt] = useState(0);
  const [saveFailed, setSaveFailed] = useState(false);
  const [updates, setUpdates] = useState<Update[]>([]);
  const confirmed = useRef(settings);
  const saveQueue = useRef(Promise.resolve());
  const setting = imBotSettings.cindyFeishuGroupSettings;
  const displayed = updates.reduce((value, update) => update(value), settings);
  const overrideCount = Object.keys(displayed.overrides).length;
  const overrideSummary = overrideCount === 0 ? '' : t(root + '.overrideCount', { count: overrideCount });
  const summary = [
    displayed.requireMention && t(root + '.mentionRequired'),
    displayed.alwaysUseThread && t(root + '.threadReply'),
    overrideSummary,
  ].filter(Boolean).join(' · ') || t(root + '.default');

  useEffect(() => {
    confirmed.current = settings;
  }, [settings]);

  useEffect(() => {
    if (searchTarget && activation !== undefined) setOpen(true);
  }, [activation, searchTarget]);

  useEffect(() => {
    if (!open || !groupsOpen) return;
    let active = true;
    setListFailed(false);
    void listGroups(appId).then(result => {
      if (!active) return;
      setGroups(result.groups);
      if (result.hook) {
        confirmed.current = result.hook.feishu.feishuGroupSettings?.[appId] ?? DEFAULT_FEISHU_GROUP_SETTINGS;
        onSaved(result.hook);
      }
    }, () => {
      if (active) setListFailed(true);
    });
    return () => { active = false; };
  }, [appId, groupsOpen, listAttempt, listGroups, onSaved, open]);

  function update(change: Update) {
    setSaveFailed(false);
    setUpdates(current => [...current, change]);
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        const { hook } = await save(appId, change(confirmed.current));
        confirmed.current = hook.feishu.feishuGroupSettings?.[appId] ?? DEFAULT_FEISHU_GROUP_SETTINGS;
        onSaved(hook);
      } catch {
        setSaveFailed(true);
      } finally {
        setUpdates(current => current.filter(update => update !== change));
      }
    });
  }

  const modes = [
    { value: 'inherit', label: t(root + '.inherit') },
    { value: 'thread', label: t(root + '.alwaysUseThread') },
    { value: 'origin', label: t(root + '.replyInPlace') },
  ];

  return (
    <>
      <SettingsRow id={searchTarget ? imBotSettings.cindyFeishuGroupSettings.targetId : undefined}
        className="scroll-mt-4 py-3" title={t(root + '.title')} aria-expanded={open} aria-controls={contentId}
        trailing={<DisclosureValue open={open} text={open ? undefined : summary} />}
        data-setting-id={setting.id} data-settings-search-action="Open group chat settings"
        onClick={() => setOpen(value => !value)} />
      <Collapse open={open} id={contentId} innerClassName={INSET_TOP_DIVIDER}>
        <SettingsRow className="py-3" title={t(root + '.requireMention')} hint={t(root + '.requireMentionHint')}
          trailing={<Switch data-setting-id={setting.id} aria-label={t(root + '.requireMention')}
            checked={displayed.requireMention}
            onCheckedChange={requireMention => update(value => ({ ...value, requireMention }))} />} />
        <SettingsRow className="py-3" title={t(root + '.alwaysUseThread')} hint={t(root + '.alwaysUseThreadHint')}
          trailing={<Switch data-setting-id={setting.id} aria-label={t(root + '.alwaysUseThread')}
            checked={displayed.alwaysUseThread}
            onCheckedChange={alwaysUseThread => update(value => ({ ...value, alwaysUseThread }))} />} />
        <SettingsRow className="py-3" title={t(root + '.overrides')} hint={t(root + '.groupsHint')}
          aria-expanded={groupsOpen} aria-controls={groupsId}
          trailing={<DisclosureValue open={groupsOpen} text={overrideSummary} />}
          data-setting-id={setting.id} data-settings-search-action="Open individual group settings"
          onClick={() => setGroupsOpen(value => !value)} />
        <Collapse open={groupsOpen} id={groupsId} innerClassName={INSET_TOP_DIVIDER}>
          {listFailed && (
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <span role="alert" className="text-12 text-[var(--text-danger)]">{t(root + '.listFailed')}</span>
              <Button variant="secondary" size="sm" compact type="button"
                data-settings-search-action="Retry loading Feishu groups"
                onClick={() => setListAttempt(attempt => attempt + 1)}>{t(root + '.retry')}</Button>
            </div>
          )}
          {groups === null && !listFailed && <p role="status" className={cn(SETTINGS_HINT, 'px-4 py-3')}>{t(root + '.loading')}</p>}
          {groups?.length === 0 && !listFailed && <p className={cn(SETTINGS_HINT, 'px-4 py-3')}>{t(root + '.empty')}</p>}
          {groups?.map(group => (
            <SettingsRow key={group.chatId} wrap className="min-h-10 py-2.5"
              title={<span className="font-normal">{group.name}</span>}
              trailing={<Select label={group.name} size="compact" className="w-[220px] max-w-full"
                value={displayed.overrides[group.chatId] ?? 'inherit'} truncateOptions options={modes}
                data-setting-id={setting.id} onValueChange={mode => {
                  update(value => {
                    const overrides = { ...value.overrides };
                    if (mode === 'inherit') delete overrides[group.chatId];
                    else if (mode === 'thread' || mode === 'origin') overrides[group.chatId] = mode;
                    return { ...value, overrides };
                  });
                }} />} />
          ))}
        </Collapse>
        <div className={cn(SETTINGS_PAGE_DIVIDER, 'flex flex-col gap-1.5 px-4 py-3')}>
          {saveFailed && <p role="alert" className="text-12 text-[var(--text-danger)]">{t(root + '.saveFailed')}</p>}
          <p className="text-12 leading-[1.4] text-[var(--text-tertiary)]">{t(root + '.deviceHint')}</p>
        </div>
      </Collapse>
    </>
  );
}
