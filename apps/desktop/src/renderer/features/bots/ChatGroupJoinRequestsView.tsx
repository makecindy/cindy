import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { SETTINGS_DIVIDER, SettingsCard, SettingsNotice, SettingsSection } from '@/components/ui/settings-rows';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { ChatJoinRequestDecision, ChatJoinRequestItem } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { refreshBotGroups } from './botGroupStore';
import { chatErrorKey } from './chatError';

const key = (name: string) => `bots.groupChat.server.settings.${name}`;
const api = () => window.electronAPI.maker.chatServer;

export function ChatGroupJoinRequestsView({ groupId, disabled }: { groupId: string; disabled?: boolean }) {
  const { t, i18n } = useTranslation();
  const [requests, setRequests] = useState<ChatJoinRequestItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorCode, setErrorCode] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    setErrorCode('');
    const owner = getDataOwnerGeneration();
    try {
      const result = await api().manage({ groupId, action: { type: 'listJoinRequests', status: 'pending', limit: 50 } });
      if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) {
        setErrorCode(result.errorCode || 'REQUEST_FAILED');
        setLoadFailed(true);
        return;
      }
      setRequests(result.joinRequests?.requests ?? []);
    } catch {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) {
        setErrorCode('REQUEST_FAILED');
        setLoadFailed(true);
      }
    } finally {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) setLoading(false);
    }
  }, [groupId]);

  useEffect(() => { void load(); }, [load]);

  async function decide(request: ChatJoinRequestItem, decision: ChatJoinRequestDecision) {
    if (decidingId || disabled) return;
    setDecidingId(request.id);
    setErrorCode('');
    const owner = getDataOwnerGeneration();
    try {
      const result = await api().manage({
        groupId,
        action: { type: 'decideJoinRequest', requestId: request.id, decision },
      });
      if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) {
        if (result.errorCode === 'JOIN_REQUEST_ALREADY_DECIDED') {
          toast.info(t(chatErrorKey(result.errorCode)));
          setRequests(current => current.filter(item => item.id !== request.id));
          refreshBotGroups();
          return;
        }
        setErrorCode(result.errorCode || 'REQUEST_FAILED');
        return;
      }
      setRequests(current => current.filter(item => item.id !== request.id));
      refreshBotGroups();
      toast.success(t(key(decision === 'approve' ? 'joinRequestApproved' : decision === 'reject_and_ban' ? 'joinRequestBanned' : 'joinRequestRejected')));
    } catch {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) setErrorCode('REQUEST_FAILED');
    } finally {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) setDecidingId(null);
    }
  }

  if (loadFailed) return <SettingsNotice tone="error"
    action={<Button variant="secondary" size="sm" onClick={() => void load()}>{t('commonUi.retry')}</Button>}>
    {t(chatErrorKey(errorCode))}
  </SettingsNotice>;
  return <>
    {errorCode && <SettingsNotice tone="error">{t(chatErrorKey(errorCode))}</SettingsNotice>}
    <SettingsSection title={t(key('joinRequestsTitle'))} count={requests.length} testId="chat-group-join-requests">
      {loading
        ? <div className="flex justify-center py-6 text-[var(--text-tertiary)]" role="status"><Spinner size={18} /></div>
        : requests.length === 0
          ? <p className="py-6 text-center text-13 text-[var(--text-secondary)]">{t(key('joinRequestsEmpty'))}</p>
          : <SettingsCard>
            {requests.map(request => {
              const busy = decidingId === request.id || disabled === true;
              const metaParts = [
                request.department || request.orgName || '',
                request.sourceKind === 'public_address'
                  ? t('bots.groupChat.server.publicGroup')
                  : request.inviterName
                    ? t('bots.groupChat.server.invitedBy', { name: request.inviterName })
                    : '',
                Number.isFinite(Date.parse(request.createdAt)) ? new Date(request.createdAt).toLocaleString(i18n.language) : '',
              ].filter(Boolean);
              return <div key={request.id} className={`${SETTINGS_DIVIDER} flex flex-col gap-2.5 px-3.5 py-3`} data-testid={`join-request-${request.id}`}>
                <div className="flex items-start gap-2.5">
                  <BotAvatar bot={{ name: request.displayName, avatarUrl: request.avatarUrl ?? null }} size="sm" className="mt-0.5 h-8 w-8 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-14 font-medium text-[var(--text-primary)]">{request.displayName}</span>
                      {request.external && <BotGroupExternalBadge />}
                    </div>
                    {metaParts.length > 0 && <p className="mt-0.5 text-12 leading-[1.4] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{metaParts.join(' · ')}</p>}
                    {request.note && <p className="mt-1.5 rounded-lg bg-[var(--surface-elevated)] px-2.5 py-1.5 text-13 leading-[1.45] text-[var(--text-primary)] [overflow-wrap:anywhere]">{request.note}</p>}
                  </div>
                </div>
                <div className="flex flex-wrap justify-end gap-1.5">
                  <Button variant="secondary" size="sm" compact disabled={busy} onClick={() => void decide(request, 'reject_and_ban')}>
                    {t(key('joinRequestRejectAndBan'))}
                  </Button>
                  <Button variant="secondary" size="sm" compact disabled={busy} onClick={() => void decide(request, 'reject')}>
                    {t(key('joinRequestReject'))}
                  </Button>
                  <Button variant="cta" size="sm" compact loading={decidingId === request.id} disabled={busy} onClick={() => void decide(request, 'approve')}>
                    {t(key('joinRequestApprove'))}
                  </Button>
                </div>
              </div>;
            })}
          </SettingsCard>}
    </SettingsSection>
  </>;
}
