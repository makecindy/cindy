import { BOT_GROUP_PERSONAL_REPLIES_ENABLED } from '@cindy/maker-shared/botGroupChat';
import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { BotGroupMemberView, ChatInvitePreview } from '../../../shared/botGroupChat';
import { isChatInviteLink } from '../../../shared/chatInvitation';
import { BotAvatar } from './BotAvatar';
import { botGroupVisibility, refreshBotGroups } from './botGroupStore';
import { chatErrorKey } from './chatError';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const key = (name: string) => `bots.groupChat.server.${name}`;
const api = () => window.electronAPI.maker.chatServer;
type InviteConfirmation = ChatInvitePreview & ({ joined: false } | { joined: true; revision: number; owner: DataOwnerGeneration });
const hasExpired = (expiry?: string | null) => typeof expiry === 'string' && Date.parse(expiry) <= Date.now();

async function readHiddenGroup(id: string) {
  const result = await api().hiddenGroups?.({ type: 'list' });
  if (!result || (!result.ok && result.errorCode === 'LIFECYCLE_UNAVAILABLE')) return;
  if (!result.ok) throw new Error(result.errorCode);
  return result.groups.find(group => group.id === id);
}

export function ChatInviteDialog({ groupId, initialLink = '', malformedLink = false, created = false, members = [], onClose, onJoined }: {
  groupId?: string; initialLink?: string; malformedLink?: boolean; created?: boolean; onClose: () => void; onJoined?: (id: string, configureMask?: boolean) => void;
  members?: readonly BotGroupMemberView[];
}) {
  const { t, i18n } = useTranslation();
  const [configureMask, setConfigureMask] = useState(false);
  const [maskSupported, setMaskSupported] = useState(false);
  const fromLink = !groupId && (Boolean(initialLink) || malformedLink);
  const [link, setLink] = useState(initialLink);
  const [expiresAt, setExpiresAt] = useState<string | null | undefined>();
  const [reusable, setReusable] = useState<boolean | undefined>();
  const [publicAddress, setPublicAddress] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [revokeConfirm, setRevokeConfirm] = useState(false);
  const [revokeUnsupported, setRevokeUnsupported] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [preview, setPreview] = useState<InviteConfirmation | null>(null);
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
    if (!preview?.joined) return;
    const check = () => { if (!isDataOwnerGenerationCurrent(preview.owner)) onClose(); };
    check();
    return subscribeDataOwnerGeneration(check);
  }, [preview, onClose]);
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
    : preview?.joined ? expired ? t(key('expiredLink')) : ''
    : !groupId && preview?.publicAddress ? ''
    : !groupId && expiry === null && preview?.reusable === true ? t(key('reusableLink'))
    : expired ? t(key('expiredLink'))
    : typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))
      ? t(key('singleUseUntil'), { date: new Date(expiry).toLocaleString(i18n.language) }) : '';
  const canRevoke = !publicAddress && reusable !== undefined && typeof api().revokeInvite === 'function' && !revokeUnsupported;
  async function run(action: 'main' | 'revoke' | 'copy' = 'main') {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    const owner = preview?.joined ? preview.owner : getDataOwnerGeneration();
    const current = () => mounted.current && isDataOwnerGenerationCurrent(owner);
    const reading = action === 'main' && !groupId && !preview;
    try {
      if (action === 'copy') {
        setCopied(false);
        if (expired || (typeof expiry === 'string' && Date.parse(expiry) <= Date.now()) || revoked || !link) return;
        await navigator.clipboard.writeText(link);
        if (current()) setCopied(true);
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
      } else if (!preview) {
        const result = isChatInviteLink(link)
          ? await api().previewInvite({ link })
          : { ok: false as const, errorCode: 'INVALID_INPUT' };
        if (!current()) return;
        if (!result.ok) {
          setUnusable(chatErrorKey(result.errorCode) === key('invalidInvite'));
          setError(t(chatErrorKey(result.errorCode))); return;
        }
        if (result.joined) {
          if (hasExpired(result.expiresAt)) { setUnusable(fromLink); setError(t(key('expiredLink'))); return; }
          if (!owner.dataOwnerId) { setError(t(key('loginRequired'))); return; }
          if (botGroupVisibility(result.groupId) !== 'visible') {
            const hidden = await readHiddenGroup(result.groupId);
            if (!current()) return;
            if (hasExpired(result.expiresAt)) { setUnusable(fromLink); setError(t(key('expiredLink'))); return; }
            if (hidden) {
              setPreview({ ...result, joined: true, revision: hidden.revision, owner });
              setNow(Date.now());
              return;
            }
            if (botGroupVisibility(result.groupId) === 'hidden') {
              setError(t(key('visibilityChanged')));
              return;
            }
          }
          onJoined?.(result.groupId); onClose(); return;
        }
        const status = BOT_GROUP_PERSONAL_REPLIES_ENABLED ? await api().status().catch(() => undefined) : undefined;
        if (!current()) return;
        setMaskSupported(status?.personalMask === true);
        setPreview({ ...result, joined: false }); setNow(Date.now());
      } else if (preview.joined) {
        if (!current() || hasExpired(preview.expiresAt)) return;
        const fresh = await api().previewInvite({ link });
        if (!current()) return;
        if (!fresh.ok || !fresh.joined || fresh.groupId !== preview.groupId || hasExpired(fresh.expiresAt) || hasExpired(preview.expiresAt)) {
          const message = fresh.ok ? key('invalidInvite') : chatErrorKey(fresh.errorCode);
          setPreview(null); setUnusable(fromLink && message === key('invalidInvite')); setError(t(message));
          return;
        }
        try {
          const result = await api().hiddenGroups?.({ type: 'restore', id: preview.groupId, revision: preview.revision });
          if (!current()) return;
          if (!result?.ok) throw new Error(result?.errorCode ?? 'REQUEST_FAILED');
        } catch (failure) {
          if (!current()) return;
          const code = extractIpcError(failure)?.code ?? (failure instanceof Error ? failure.message : 'RESULT_UNKNOWN');
          const hidden = await readHiddenGroup(preview.groupId).catch(() => undefined);
          if (!current()) return;
          const canRetry = code === 'REVISION_CONFLICT' || code === 'RESULT_UNKNOWN';
          setPreview(hidden && canRetry ? { ...preview, revision: hidden.revision } : null);
          if (!hidden) refreshBotGroups();
          setError(t(code === 'RESULT_UNKNOWN' && !hidden ? 'bots.groupChat.lifecycle.restoreUnverified'
            : canRetry ? key('visibilityChanged') : chatErrorKey(code)));
          return;
        }
        refreshBotGroups();
        onJoined?.(preview.groupId);
        onClose();
      } else {
        if (expired || (typeof expiry === 'string' && Date.parse(expiry) <= Date.now())) return;
        const result = await api().acceptInvite({ link, clientId: operation.current });
        if (!current()) return;
        if (!result.ok) {
          if (['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE'].includes(result.errorCode)) { setPreview(null); setUnusable(fromLink); }
          setError(t(chatErrorKey(result.errorCode))); return;
        }
        refreshBotGroups();
        if (configureMask && maskSupported) onJoined?.(result.groupId, true); else onJoined?.(result.groupId);
        onClose();
      }
    } catch {
      if (current()) { setRevokeConfirm(false); setError(t(key(action === 'copy' ? 'copyFailed' : 'requestFailed'))); }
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
  const title = preview?.joined ? preview.name : t(key(groupId ? created ? 'groupCreated' : 'invite' : 'join'));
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
          <Dialog.Title className="break-words text-18 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
          <Dialog.Description className="text-13 leading-normal text-[var(--confirm-desc)]">{t(key(preview?.joined ? 'hiddenInvite' : fromLink ? 'linkDescription' : 'joinDescription'))}</Dialog.Description>
        </>}
        {groupId && busy && !link && <p role="status" className="text-13 text-[var(--text-secondary)]">{t(key('generatingLink'))}</p>}
        {!fromLink && (!groupId || link) && <Input aria-label={t(key('inviteLink'))} value={link} readOnly={!!groupId} disabled={busy || revoked}
          size={groupId ? 'md' : 'lg'} inputClassName={groupId ? 'text-12 text-[var(--text-secondary)]' : undefined}
          placeholder={t(key('pasteLink'))} onChange={value => { setLink(value); setPreview(null); setError(''); operation.current = crypto.randomUUID(); }} />}
        {!groupId && preview && !preview.joined && maskSupported && <label className="flex min-h-10 cursor-pointer items-center gap-2 text-13">
          <Checkbox checked={configureMask} disabled={busy} onChange={event => setConfigureMask(event.currentTarget.checked)} />
          <span>{t('bots.groupChat.mask.joinSetup')}</span>
        </label>}
        {fromLink && !preview && !error && <p role="status" className="text-13 leading-normal text-[var(--text-secondary)]">{t(key('loadingInvite'))}</p>}
        {preview && !preview.joined && <div className="space-y-1 rounded-lg bg-[var(--surface-elevated)] p-3">
          <p className="text-15 font-medium text-[var(--text-primary)]">{preview.name}</p>
          <p className="text-13 text-[var(--text-secondary)]">{preview.publicAddress ? t(key('publicGroup')) : t(key('invitedBy'), { name: preview.inviterName ?? '' })}</p>
        </div>}
        {validity && <p role="status" className="text-13 leading-normal text-[var(--text-secondary)]">{validity}</p>}
        {!created && groupId && link && !publicAddress && !revoked && !expired && !canRevoke && <p className="text-13 leading-normal text-[var(--text-secondary)]">{t(key('revokeUnsupported'))}</p>}
        {error && <p role="alert" className="text-13 text-[var(--error-fg)]">{error}</p>}
        <div className={cn('flex flex-wrap justify-end gap-2', groupId && 'pt-1')}>
          <Button variant="secondary" palette="confirmation" size="lg" compact={!!groupId && !created} disabled={locked()} onClick={onClose}>{t('bots.close')}</Button>
          {!created && groupId && link && !publicAddress && !revoked && !expired && <Button variant="secondary" palette="confirmation" size="lg" compact disabled={busy || !canRevoke} onClick={() => setRevokeConfirm(true)}>{t(key('revokeLink'))}</Button>}
          {groupId && link && !expired && !revoked
            ? <Button ref={copyButtonRef} variant="cta" palette="confirmation" size="lg" compact={!created} loading={busy} onClick={() => void run('copy')}>{t(key(copied ? 'copied' : 'copyLink'))}</Button>
            : (!fromLink || preview || (error && !unusable)) && <Button variant="cta" palette="confirmation" size="lg" loading={busy} disabled={!groupId && (!link.trim() || expired)} onClick={() => void run()}>
                {preview?.joined ? t('bots.groupChat.lifecycle.unhide') : t(key(groupId ? 'createLink' : preview ? 'accept' : fromLink ? 'retryInvite' : 'previewInvite'))}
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
