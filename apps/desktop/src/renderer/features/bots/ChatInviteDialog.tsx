import { BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS, BOT_GROUP_PERSONAL_REPLIES_ENABLED } from '@cindy/maker-shared/botGroupChat';
import type { HiddenChatGroup } from '@cindy/maker-shared/chatConversationList';
import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input, Textarea } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { BotGroupJoinScope, BotGroupJoinVerification, BotGroupMemberView, ChatInvitePreview } from '../../../shared/botGroupChat';
import { isChatInviteLink } from '../../../shared/chatInvitation';
import { BotAvatar } from './BotAvatar';
import { refreshBotGroups } from './botGroupStore';
import { chatErrorKey } from './chatError';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const key = (name: string) => `bots.groupChat.server.${name}`;
const api = () => window.electronAPI.maker.chatServer;

export function ChatInviteDialog({ groupId, initialLink = '', malformedLink = false, created = false, members = [], joinScope, joinVerification, onClose, onJoined }: {
  groupId?: string; initialLink?: string; malformedLink?: boolean; created?: boolean; onClose: () => void; onJoined?: (id: string, configureMask?: boolean) => void;
  members?: readonly BotGroupMemberView[];
  joinScope?: BotGroupJoinScope;
  joinVerification?: BotGroupJoinVerification;
}) {
  const { t, i18n } = useTranslation();
  const [configureMask, setConfigureMask] = useState(false);
  const [maskSupported, setMaskSupported] = useState(false);
  const fromLink = !groupId && (Boolean(initialLink) || malformedLink);
  const [link, setLink] = useState(initialLink);
  const [requestNote, setRequestNote] = useState('');
  const [expiresAt, setExpiresAt] = useState<string | null | undefined>();
  const [reusable, setReusable] = useState<boolean | undefined>();
  const [publicAddress, setPublicAddress] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [revokeConfirm, setRevokeConfirm] = useState(false);
  const [revokeUnsupported, setRevokeUnsupported] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [preview, setPreview] = useState<ChatInvitePreview | null>(null);
  const [hidden, setHidden] = useState<(HiddenChatGroup & { owner: DataOwnerGeneration }) | null>(null);
  const [error, setError] = useState(() => malformedLink ? t(key('malformedInvite')) : '');
  const [unusable, setUnusable] = useState(malformedLink);
  const [busy, setBusy] = useState(!!groupId || (fromLink && !malformedLink));
  const [copied, setCopied] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const operation = useRef(crypto.randomUUID());
  const revokeOperation = useRef(crypto.randomUUID());
  const contentRef = useRef<HTMLDivElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!hidden) return;
    return subscribeDataOwnerGeneration(() => {
      setHidden(null);
      setError(t(key('loginRequired')));
    });
  }, [hidden, t]);
  useEffect(() => {
    if (groupId && link && document.activeElement === contentRef.current) copyButtonRef.current?.focus();
  }, [groupId, link]);
  useEffect(() => { if ((fromLink && !malformedLink) || groupId) void run(); }, []);
  const expiry = groupId ? expiresAt : preview?.expiresAt;
  const expired = typeof expiry === 'string' && Date.parse(expiry) <= now;
  useEffect(() => {
    if (groupId && link && expired) operation.current = crypto.randomUUID();
  }, [groupId, link, expired]);
  useEffect(() => {
    if (typeof expiry !== 'string' || !Number.isFinite(Date.parse(expiry))) return;
    const remaining = Date.parse(expiry) - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(remaining, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [expiry, now]);
  const validity = revoked ? t(key('revokedLink'))
    : groupId && publicAddress ? t(key('publicAddressHint'))
    : !groupId && preview?.publicAddress ? ''
    : !groupId && expiry === null && preview?.reusable === true ? t(key('reusableLink'))
    : expired ? t(key('expiredLink'))
    : typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))
      ? t(key('singleUseUntil'), { date: new Date(expiry).toLocaleString(i18n.language) }) : '';
  const pendingRequest = preview?.pendingRequest ?? null;
  const requiresApproval = preview?.requiresApproval === true;
  const policyNote = groupId
    ? [
      joinScope === 'org_only' ? t(key('policyOrgOnlySummary')) : '',
      joinVerification === 'closed' ? t(key('policyClosedSummary'))
        : joinVerification === 'approval_required' ? t(key('policyApprovalSummary'))
        : joinVerification === 'external_approval' ? t(key('policyExternalApprovalSummary'))
        : '',
    ].filter(Boolean).join(' · ')
    : '';
  const canRevoke = !publicAddress && reusable !== undefined && typeof api().revokeInvite === 'function' && !revokeUnsupported;
  async function run(action: 'main' | 'revoke' | 'copy' | 'withdraw' = 'main') {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    const owner = getDataOwnerGeneration();
    const current = () => mounted.current && isDataOwnerGenerationCurrent(owner);
    const reading = action === 'main' && !groupId && !preview && !hidden;
    try {
      if (action === 'copy') {
        setCopied(false);
        if (expired || (typeof expiry === 'string' && Date.parse(expiry) <= Date.now()) || revoked || !link) return;
        await navigator.clipboard.writeText(link);
        if (current()) setCopied(true);
      } else if (action === 'withdraw') {
        if (!preview || !pendingRequest) return;
        const result = await api().manage({ groupId: preview.groupId, action: { type: 'withdrawJoinRequest' } });
        if (!current()) return;
        if (!result.ok) { setError(t(chatErrorKey(result.errorCode))); return; }
        setPreview(currentPreview => currentPreview ? { ...currentPreview, pendingRequest: null } : null);
        operation.current = crypto.randomUUID();
        toast.success(t(key('joinRequestWithdrawn')));
      } else if (action === 'revoke') {
        if (!groupId || !link || revoked || !canRevoke) return;
        const result = await api().revokeInvite({ groupId, link, clientId: revokeOperation.current });
        if (!current()) return;
        setRevokeConfirm(false);
        if (!result.ok) {
          if (result.errorCode === 'INVITE_REVOKE_UNSUPPORTED') setRevokeUnsupported(true);
          setError(t(chatErrorKey(result.errorCode))); return;
        }
        if (result.revoked !== true) { setError(t(key('requestFailed'))); return; }
        setRevoked(true); operation.current = crypto.randomUUID();
        toast.success(t(key('revokedLink')));
      } else if (groupId) {
        setCopied(false);
        const result = await api().createInvite({ groupId, clientId: operation.current });
        if (!current()) return;
        if (!result.ok) { setError(t(chatErrorKey(result.errorCode))); return; }
        setLink(result.link); setPublicAddress(result.publicAddress === true);
        setExpiresAt(result.expiresAt); setReusable(result.reusable); setNow(Date.now());
        setRevoked(false); setRevokeUnsupported(false); revokeOperation.current = crypto.randomUUID();
      } else if (hidden) {
        if (!isDataOwnerGenerationCurrent(hidden.owner)) return;
        const result = await api().hiddenGroups?.({ type: 'restore', id: hidden.id, revision: hidden.revision });
        if (!current()) return;
        if (!result?.ok) throw new Error(result?.errorCode ?? 'LIFECYCLE_UNAVAILABLE');
        refreshBotGroups();
        onJoined?.(hidden.id); onClose();
      } else if (!preview) {
        const result = isChatInviteLink(link)
          ? await api().previewInvite({ link })
          : { ok: false as const, errorCode: 'INVALID_INPUT' };
        if (!current()) return;
        if (!result.ok) {
          setUnusable(
            chatErrorKey(result.errorCode) === key('invalidInvite')
            || ['ORG_MEMBERSHIP_REQUIRED', 'MEMBER_BANNED', 'JOIN_DISABLED'].includes(result.errorCode),
          );
          setError(t(chatErrorKey(result.errorCode))); return;
        }
        if (result.joined) {
          const list = await api().hiddenGroups?.({ type: 'list' }).catch(failure => {
            if (extractIpcError(failure)?.code !== 'UNSUPPORTED_CAPABILITY') throw failure;
          });
          if (!current()) return;
          if (list && !list.ok && list.errorCode !== 'LIFECYCLE_UNAVAILABLE') {
            setError(t(chatErrorKey(list.errorCode))); return;
          }
          const group = list?.ok && list.groups.find(item => item.id === result.groupId);
          if (group) {
            setHidden({ ...group, owner });
          } else {
            onJoined?.(result.groupId); onClose();
          }
          return;
        }
        const status = BOT_GROUP_PERSONAL_REPLIES_ENABLED ? await api().status().catch(() => undefined) : undefined;
        if (!current()) return;
        setMaskSupported(status?.personalMask === true);
        setPreview(result); setNow(Date.now());
      } else {
        if (expired || (typeof expiry === 'string' && Date.parse(expiry) <= Date.now())) return;
        const result = await api().acceptInvite({
          link,
          clientId: operation.current,
          ...(requiresApproval ? { mode: 'request' as const, ...(requestNote.trim() ? { note: requestNote.trim() } : {}) } : {}),
        });
        if (!current()) return;
        if (!result.ok) {
          if (['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE', 'INVITATION_EXHAUSTED', 'ORG_MEMBERSHIP_REQUIRED', 'MEMBER_BANNED', 'JOIN_DISABLED'].includes(result.errorCode)) {
            setPreview(null); setUnusable(fromLink);
          }
          setError(t(chatErrorKey(result.errorCode))); return;
        }
        if (result.status === 'pending') {
          setPreview(currentPreview => currentPreview ? {
            ...currentPreview,
            pendingRequest: {
              id: result.requestId ?? operation.current,
              status: 'pending',
              note: requestNote.trim() || null,
              createdAt: new Date().toISOString(),
              expiresAt: result.expiresAt ?? null,
            },
          } : null);
          toast.success(t(key('joinRequestSubmitted')));
          return;
        }
        refreshBotGroups();
        if (configureMask && maskSupported) onJoined?.(result.groupId, true); else onJoined?.(result.groupId);
        onClose();
      }
    } catch (failure) {
      if (!current()) return;
      if (hidden) {
        setHidden(null);
        const code = extractIpcError(failure)?.code ?? (failure instanceof Error ? failure.message : 'REQUEST_FAILED');
        setError(t(code === 'RESULT_UNKNOWN' || code === 'REVISION_CONFLICT'
          ? 'bots.groupChat.lifecycle.restoreUnverified' : chatErrorKey(code)));
      } else {
        setRevokeConfirm(false); setError(t(key(action === 'copy' ? 'copyFailed' : 'requestFailed')));
      }
    }
    finally {
      busyRef.current = false;
      if (mounted.current) {
        setBusy(false);
        if (action === 'revoke') setRevokeConfirm(false);
        if (reading && !isDataOwnerGenerationCurrent(owner)) void run();
      }
    }
  }
  if (hidden) return <ConfirmDialog open title={t('bots.groupChat.lifecycle.hiddenGroups')} description={hidden.name}
    confirmText={t('bots.groupChat.lifecycle.unhide')} cancelText={t('bots.close')} loading={busy}
    onOpenChange={open => { if (!open && !busyRef.current) onClose(); }}
    onConfirm={() => void run()} />;
  const title = t(key(groupId ? created ? 'groupCreated' : 'invite' : 'join'));
  const creator = members.find(member => member.isSelf);
  const locked = () => busyRef.current && (revokeConfirm || (!groupId && !(fromLink && !preview)));
  return <Dialog.Root open onOpenChange={open => !open && !locked() && onClose()}>
    <Dialog.Portal><Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content ref={contentRef} onPointerDownOutside={e => e.preventDefault()}
        onOpenAutoFocus={e => { if (groupId) { e.preventDefault(); contentRef.current?.focus(); } }}
        onEscapeKeyDown={e => { if (e.isComposing || e.keyCode === 229 || locked()) e.preventDefault(); }}
        className={cn('modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] flex-col outline-none',
          groupId && created ? 'w-[min(420px,calc(100vw-32px))]' : 'w-[min(460px,calc(100vw-32px))]',
          groupId ? 'gap-5 p-6' : 'gap-4 p-5')}>
        {groupId ? <div className="flex flex-col items-center gap-3 pt-1 text-center">
          <div aria-hidden className="flex items-center">
            {creator && <span className="flex rounded-full border-2 border-[var(--confirm-bg)]">
              <BotAvatar bot={creator} size="md" />
            </span>}
            <span className={cn('relative flex h-11 w-11 rounded-full border-2 border-[var(--confirm-bg)] bg-[var(--confirm-bg)] text-[var(--text-secondary)]', creator && '-ml-3')}>
              <span className="flex h-full w-full items-center justify-center rounded-full border border-dashed border-[var(--text-tertiary)] bg-[var(--surface-chip)]">
                <Plus size={20} strokeWidth={1.6} />
              </span>
            </span>
          </div>
          <div className="flex flex-col gap-2">
            <Dialog.Title className="text-20 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
            <Dialog.Description className="text-13 leading-normal text-[var(--text-secondary)]">{t(key('inviteFriends'))}</Dialog.Description>
          </div>
        </div> : <>
          <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
          <Dialog.Description className="text-13 leading-normal text-[var(--confirm-desc)]">{t(key(fromLink ? 'linkDescription' : 'joinDescription'))}</Dialog.Description>
        </>}
        {groupId && busy && !link && <p role="status" className="text-13 text-[var(--text-secondary)]">{t(key('generatingLink'))}</p>}
        {!fromLink && (!groupId || link) && <Input aria-label={t(key('inviteLink'))} value={link} readOnly={!!groupId} disabled={busy || revoked}
          size={groupId ? 'md' : 'lg'} inputClassName={groupId ? 'text-12 text-[var(--text-secondary)]' : undefined}
          placeholder={t(key('pasteLink'))} onChange={value => { setLink(value); setPreview(null); setError(''); operation.current = crypto.randomUUID(); }} />}
        {!groupId && preview && maskSupported && <label className="flex min-h-10 cursor-pointer items-center gap-2 text-13">
          <Checkbox checked={configureMask} disabled={busy} onChange={event => setConfigureMask(event.currentTarget.checked)} />
          <span>{t('bots.groupChat.mask.joinSetup')}</span>
        </label>}
        {fromLink && !preview && !error && <p role="status" className="text-13 leading-normal text-[var(--text-secondary)]">{t(key('loadingInvite'))}</p>}
        {preview && <div className="space-y-1 rounded-lg bg-[var(--surface-elevated)] p-3">
          <p className="text-15 font-medium text-[var(--text-primary)]">{preview.name}</p>
          <p className="text-13 text-[var(--text-secondary)]">{preview.publicAddress ? t(key('publicGroup')) : t(key('invitedBy'), { name: preview.inviterName ?? '' })}</p>
          {preview.orgName && <p className="text-12 text-[var(--text-tertiary)]">{preview.orgName}</p>}
          {requiresApproval && !pendingRequest && <p className="pt-1 text-12 text-[var(--text-secondary)]">{t(key('approvalRequiredHint'))}</p>}
        </div>}
        {!groupId && preview && requiresApproval && !pendingRequest && (
          <Textarea
            data-testid="chat-invite-request-note"
            aria-label={t(key('joinRequestNoteLabel'))}
            placeholder={t(key('joinRequestNotePlaceholder'))}
            value={requestNote}
            maxLength={BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS}
            rows={2}
            disabled={busy}
            onChange={setRequestNote}
          />
        )}
        {!groupId && preview && pendingRequest && (
          <div className="space-y-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3" role="status" data-testid="chat-invite-pending-card">
            <p className="text-13 font-medium text-[var(--text-primary)]">{t(key('joinRequestPendingTitle'))}</p>
            <p className="text-12 text-[var(--text-secondary)]">{t(key('joinRequestPendingHint'))}</p>
            {pendingRequest.note && <p className="pt-1 text-12 text-[var(--text-tertiary)] [overflow-wrap:anywhere]">{pendingRequest.note}</p>}
          </div>
        )}
        {policyNote && <p className="text-12 leading-normal text-[var(--text-secondary)]">{policyNote}</p>}
        {validity && <p role="status" className="text-13 leading-normal text-[var(--text-secondary)]">{validity}</p>}
        {!created && groupId && link && !publicAddress && !revoked && !expired && !canRevoke && <p className="text-13 leading-normal text-[var(--text-secondary)]">{t(key('revokeUnsupported'))}</p>}
        {error && <p role="alert" className="text-13 text-[var(--error-fg)]">{error}</p>}
        <div className={cn('flex flex-wrap justify-end gap-2', groupId && 'pt-1')}>
          <Button variant="secondary" palette="confirmation" size="lg" compact={!!groupId && !created} disabled={locked()} onClick={onClose}>{t('bots.close')}</Button>
          {!created && groupId && link && !publicAddress && !revoked && !expired && <Button variant="secondary" palette="confirmation" size="lg" compact disabled={busy || !canRevoke} onClick={() => setRevokeConfirm(true)}>{t(key('revokeLink'))}</Button>}
          {!groupId && preview && pendingRequest
            ? <Button variant="secondary" palette="confirmation" size="lg" loading={busy} onClick={() => void run('withdraw')}>{t(key('withdrawJoinRequest'))}</Button>
            : groupId && link && !expired && !revoked
              ? <Button ref={copyButtonRef} variant="cta" palette="confirmation" size="lg" compact={!created} loading={busy} onClick={() => void run('copy')}>{t(key(copied ? 'copied' : 'copyLink'))}</Button>
              : (!fromLink || preview || (error && !unusable)) && <Button variant="cta" palette="confirmation" size="lg" loading={busy} disabled={!groupId && (!link.trim() || expired)} onClick={() => void run()}>
                  {t(key(groupId ? 'createLink' : preview ? (requiresApproval ? 'requestJoin' : 'accept') : fromLink ? 'retryInvite' : 'previewInvite'))}
                </Button>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
    <ConfirmDialog open={revokeConfirm} zIndex={Z_INDEX_LAYERS['modal-nested']}
      onOpenChange={open => { if (!busyRef.current) setRevokeConfirm(open); }}
      title={t(key('revokeLink'))} description={t(key('revokeDescription'))}
      confirmText={t(key('revokeLink'))} confirmVariant="destructive" loading={busy}
      onConfirm={() => void run('revoke')} />
  </Dialog.Root>;
}
