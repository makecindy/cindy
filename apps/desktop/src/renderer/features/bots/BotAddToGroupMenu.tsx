import { useRef, useState } from 'react';
import { MessagesSquare, UserPlus, Users } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Tip } from '@/components/ui/tooltip';
import '@/components/ui/button.css';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { BotGroupCreateDialog, isSelectable } from './BotGroupCreateDialog';
import { refreshBotGroups, useBotGroupList } from './botGroupStore';
import { useBotProfiles } from './botStore';
import { chatErrorKey } from './chatError';
import { localCompanionNeedsRecovery } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { useRemoteBots } from './useRemoteBots';

const key = (name: string) => `bots.groupChat.addFromChat.${name}`;
const groupRoute = (id: string) => `/bots/groups/${encodeURIComponent(id)}`;

export function BotAddToGroupMenu({
  botId,
  deviceId,
  botName,
}: {
  botId: string;
  deviceId?: string;
  botName?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const localBot = useBotProfiles().find(profile => profile.id === botId);
  const remoteBots = useRemoteBots();
  const cloud = useCompanionCloud();
  const { groups } = useBotGroupList();
  const [creating, setCreating] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cloudActor = cloud.enabled ? cloud.actors.find(actor => actor.externalId === botId) : undefined;
  const remoteBot = deviceId
    ? remoteBots.find(candidate => candidate.id === botId && candidate.deviceId === deviceId)
    : undefined;
  let resolvedName = '';
  if (deviceId) {
    if (!cloudActor || localCompanionNeedsRecovery(cloud, botId)) return null;
    if (remoteBot?.status && remoteBot.status !== 'active' && remoteBot.status !== 'error') return null;
    resolvedName = remoteBot?.name || cloudActor.name || botName || '';
  } else {
    if (!localBot || !isSelectable(localBot)) return null;
    resolvedName = localBot.name;
  }
  if (!resolvedName) return null;
  const joinable = groups.filter(group => group.serverBacked && !group.archived
    && !group.members.some(member => member.botId === botId || (cloudActor && member.actorId === cloudActor.id)));

  async function addTo(groupId: string, groupName: string) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    const owner = getDataOwnerGeneration();
    const failed = (code: string) => { if (isDataOwnerGenerationCurrent(owner)) toast.error(t(chatErrorKey(code))); };
    try {
      const api = window.electronAPI.maker.chatServer;
      const owned = await api.ownedBots();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!owned.ok) { failed(owned.errorCode); return; }
      const actorId = owned.bots.find(candidate => candidate.botId === botId)?.actorId;
      if (!actorId) { toast.error(t(key('unavailable'), { name: resolvedName })); return; }
      const result = await api.manage({ groupId, action: { type: 'member', actorId, action: 'invite' } });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) { failed(result.errorCode); return; }
      refreshBotGroups();
      toast.success(t(key('added'), { name: resolvedName, group: groupName }), {
        duration: 6000,
        action: { label: t(key('openGroup')), onClick: () => { if (isDataOwnerGenerationCurrent(owner)) navigate(groupRoute(groupId)); } },
      });
    } catch {
      failed('REQUEST_FAILED');
    } finally {
      busyRef.current = false; setBusy(false);
    }
  }

  const label = t(key('triggerFor'), { name: resolvedName });
  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={open => {
        if (open && busyRef.current) return;
        if (open) refreshBotGroups();
        setMenuOpen(open);
      }}>
        <DropdownMenuTrigger asChild><Tip text={label}>
          <button
            ref={trigger}
            type="button"
            aria-label={label}
            disabled={busy}
            className="cindy-button-frame flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--surface-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] data-[state=open]:[--button-face-bg:var(--surface-hover)] data-[state=open]:text-[var(--text-primary)]"
            style={WINDOW_NO_DRAG_STYLE}
          >
            <UserPlus size={15} aria-hidden />
          </button>
        </Tip></DropdownMenuTrigger>
        <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (creating) event.preventDefault(); }}>
          <DropdownMenuItem onSelect={() => setCreating(true)}>
            <Users size={14} className="mr-2" />
            {t(key('newGroup'))}
          </DropdownMenuItem>
          {joinable.length > 0 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <MessagesSquare size={14} className="mr-2" />
                {t(key('existingGroup'))}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 max-w-64 overflow-y-auto">
                <DropdownMenuLabel className="truncate">{t(key('addTo'), { name: resolvedName })}</DropdownMenuLabel>
                {joinable.map(group => (
                  <DropdownMenuItem key={group.id} disabled={busy} onSelect={() => void addTo(group.id, group.name)}>
                    <span className="min-w-0 truncate">{group.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {creating ? (
        <BotGroupCreateDialog
          privateChatBotId={botId}
          onOpenChange={open => { if (!open) { setCreating(false); trigger.current?.focus(); } }}
          onCreated={id => { setCreating(false); navigate(groupRoute(id), { state: { createdGroupInvite: id } }); }}
        />
      ) : null}
    </>
  );
}
