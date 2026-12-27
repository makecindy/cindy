import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { BOT_GROUP_MESSAGE_MAX_CHARS } from '@cindy/maker-shared/botGroupChat';
import type { RenderItem } from '@/components/chat/messageWorkGroups';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { botGroupAttachmentScope, botGroupAttachmentSignature } from './botGroupAttachments';
import { botGroupSendSignature, enqueueBotGroupSend } from './botGroupOutbox';
import { getBotGroupListSnapshot, useBotGroupList } from './botGroupStore';
import { canForwardToGroup, groupContextText } from './groupContext';

export interface GroupContextRequest {
  sessionId: string;
  items: readonly RenderItem[];
  selectedIds?: string[];
  owner: ReturnType<typeof getDataOwnerGeneration>;
}

export default function GroupContextDialog({ request, onClose }: {
  request: GroupContextRequest;
  onClose(sent: boolean): void;
}) {
  const { t } = useTranslation();
  const { groups, loaded } = useBotGroupList();
  const currentOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerCurrent = currentOwner.dataOwnerId === request.owner.dataOwnerId
    && currentOwner.generation === request.owner.generation;
  const [snapshot] = useState(() => groupContextText(request.items, request.selectedIds, t('chat.groupContext.user')));
  const [text, setText] = useState(snapshot.text);
  const [groupId, setGroupId] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const lastAttempt = useRef<{ signature: string; clientId: string; enqueueOperationId: string } | null>(null);
  useEffect(() => {
    if (!ownerCurrent && !sending.current) onClose(false);
  }, [ownerCurrent, onClose]);
  const options = groups.filter(canForwardToGroup).map(group => ({
    value: group.id,
    label: [group.name, group.orgName, group.external && t('bots.groupChat.externalBadge')].filter(Boolean).join(' · '),
  }));
  const body = text.trim();
  const tooLong = body.length > BOT_GROUP_MESSAGE_MAX_CHARS;
  const ready = ownerCurrent && !busy && body.length > 0 && !tooLong && options.some(option => option.value === groupId);

  async function send() {
    if (!ready || sending.current || !isDataOwnerGenerationCurrent(request.owner)) return;
    const group = getBotGroupListSnapshot().groups.find(item => item.id === groupId);
    if (!group || !canForwardToGroup(group)) return;
    sending.current = true;
    setBusy(true);
    const fields = { groupId, text: body, mentions: { all: false, botIds: [] } };
    const signature = botGroupSendSignature({ ...fields, clientId: '' }, botGroupAttachmentSignature([]));
    const attempt = lastAttempt.current?.signature === signature ? lastAttempt.current
      : { signature, clientId: crypto.randomUUID(), enqueueOperationId: crypto.randomUUID() };
    lastAttempt.current = attempt;
    try {
      await enqueueBotGroupSend({
        input: { ...fields, clientId: attempt.clientId }, signature, draft: body,
        enqueueOperationId: attempt.enqueueOperationId,
        tracked: [], quote: null, files: [], attachmentScope: botGroupAttachmentScope(groupId),
      });
    } catch {
      sending.current = false;
      setBusy(false);
      if (isDataOwnerGenerationCurrent(request.owner)) toast.error(t('bots.groupChat.composer.sendFailed'));
      return;
    }
    if (!isDataOwnerGenerationCurrent(request.owner)) return;
    toast.success(t('chat.groupContext.queued', { name: group.name }));
    onClose(true);
  }

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !sending.current) onClose(false); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[85vh] w-[min(520px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-auto p-5 text-[var(--text-primary)] outline-none"
          onPointerDownOutside={event => event.preventDefault()}
        >
          <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
            {t(request.selectedIds ? 'chat.groupContext.forward' : 'chat.groupContext.share')}
          </Dialog.Title>
          <Dialog.Description className="text-13 leading-normal text-[var(--confirm-desc)]">
            {t('chat.groupContext.notice')}
          </Dialog.Description>
          <Select
            width="full"
            label={t('scheduler.editor.fields.groupPickerPlaceholder')}
            placeholder={t('scheduler.editor.fields.groupPickerPlaceholder')}
            options={options}
            value={groupId}
            onValueChange={setGroupId}
            disabled={busy || !options.length}
          />
          {loaded && !options.length && <p className="text-13">{t('chat.groupContext.noGroups')}</p>}
          {(snapshot.incomplete || !snapshot.text) && <p role="status" className="text-13">{t('chat.groupContext.missing')}</p>}
          <Textarea
            aria-label={t('chat.groupContext.forward')}
            className="min-h-32 resize-y"
            rows={10}
            value={text}
            onChange={setText}
            disabled={busy}
            error={tooLong}
          />
          {tooLong && (
            <div role="status" className="flex flex-wrap items-center gap-2 text-13 text-[var(--error-fg)]">
              {t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_MESSAGE_MAX_CHARS })}
              {snapshot.recent && text === snapshot.text && (
                <Button type="button" variant="secondary" onClick={() => setText(snapshot.recent)}>
                  {t('chat.groupContext.recent')}
                </Button>
              )}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <span className="mr-auto text-12 text-[var(--text-secondary)]">
              {body.length} / {BOT_GROUP_MESSAGE_MAX_CHARS}
            </span>
            <Dialog.Close asChild>
              <Button type="button" variant="secondary" palette="confirmation" size="lg" disabled={busy}>
                {t('chat.shareImage.cancel')}
              </Button>
            </Dialog.Close>
            <Button type="button" variant="cta" palette="confirmation" size="lg" disabled={!ready}
              loading={busy} onClick={() => void send()}>
              {t('scheduler.editor.fields.finishSendToGroup')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
