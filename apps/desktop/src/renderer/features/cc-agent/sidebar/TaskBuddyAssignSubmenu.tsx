import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { useSessionAttachedBot, useSessionDelegatingBot } from '@/features/bots/botFollowScopes';
import { ensureBotProfilesLoaded, useBotProfiles } from '@/features/bots/botStore';
import type { Session } from '@/lib/ccAgent.types';
import { toast } from '@/lib/toast';
import { isWorkbenchTaskSource } from '../../../../shared/botWorkbench';
import { isEmptyDraftSession } from '../lib/sessionDisplayTitle';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';

interface Props {
  session: Session;
  disabled: boolean;
  onEscapeKeyDown: (event: KeyboardEvent) => void;
}

export function TaskBuddyAssignSubmenu({ session, disabled, onEscapeKeyDown }: Props) {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = useState(false);
  const setOwnerApi = window.electronAPI?.localDb?.bots?.tasks?.setOwner;
  const profiles = useBotProfiles();
  const delegatingBot = useSessionDelegatingBot(session);
  const attachedBot = useSessionAttachedBot(session);

  const eligible = Boolean(
    setOwnerApi
    && !isEmptyDraftSession(session)
    && !session.deviceLinkDeviceId
    && !session.remoteHostId
    && session.source !== 'bot'
    && session.source !== 'plugin-page'
    && session.orcaRole !== 'worker'
    && session.companion?.role !== 'collab'
    && isWorkbenchTaskSource(session.source)
    && teammateFolderOfProjectPath(sessionProjectDirectory(session)) === null
    && !delegatingBot
    && !session.createdBySession?.botId,
  );

  useEffect(() => {
    if (!eligible) return;
    void ensureBotProfilesLoaded().catch(() => {});
  }, [eligible]);

  const assignableBots = useMemo(
    () =>
      profiles
        .filter((bot) => !bot.hiddenAt && bot.status !== 'deleting' && bot.status !== 'archived')
        .sort((a, b) => a.name.localeCompare(b.name)),
    [profiles],
  );

  if (!eligible || (assignableBots.length === 0 && !attachedBot)) {
    return null;
  }

  const handleAssign = async (botId: string | null, botName?: string) => {
    if (!setOwnerApi || submitting) return;
    if (botId !== null && attachedBot?.id === botId) return;
    setSubmitting(true);
    const owner = getDataOwnerGeneration();
    try {
      await setOwnerApi(session.id, botId);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      toast.success(
        botName
          ? t('ccAgent.sidebar.sessionMenu.assignToBuddyDone', { name: botName })
          : t('ccAgent.sidebar.sessionMenu.removeBuddyDone'),
      );
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) {
        toast.error(t('ccAgent.sidebar.sessionMenu.assignToBuddyFailed'));
      }
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) {
        setSubmitting(false);
      }
    }
  };

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS} disabled={disabled || submitting}>
        <span className="flex-1">{t('ccAgent.sidebar.sessionMenu.assignToBuddy')}</span>
        <ChevronRight
          size={14}
          className="ml-2 shrink-0 text-[var(--cmd-palette-item-meta)]"
          aria-hidden
        />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        onEscapeKeyDown={onEscapeKeyDown}
        sideOffset={4}
        className="max-h-72 min-w-44 overflow-y-auto"
      >
        {assignableBots.map((bot) => {
          const selected = attachedBot?.id === bot.id;
          return (
            <DropdownMenuItem
              key={bot.id}
              className={MENU_ITEM_CLASS}
              disabled={disabled || submitting}
              onSelect={() => {
                void handleAssign(bot.id, bot.name);
              }}
            >
              <BotAvatar bot={bot} size="xs" className="mr-2 h-4 w-4 shrink-0 text-10" />
              <span className="flex-1 truncate">{bot.name}</span>
              {selected && <Check size={14} className="ml-2 shrink-0 text-[var(--text-primary)]" aria-hidden />}
            </DropdownMenuItem>
          );
        })}
        {attachedBot && (
          <>
            {assignableBots.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              className={MENU_ITEM_CLASS}
              disabled={disabled || submitting}
              onSelect={() => {
                void handleAssign(null);
              }}
            >
              {t('ccAgent.sidebar.sessionMenu.removeBuddy')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
