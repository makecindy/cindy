import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import type { HiddenChatGroup } from '@cindy/maker-shared/chatConversationList';
import { Button } from '@/components/ui/button';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { chatErrorKey } from './chatError';
import { refreshBotGroups } from './botGroupStore';

export function HiddenChatGroupsDialog({ onClose, initialGroup, onRestored }: {
  onClose(): void;
  initialGroup?: HiddenChatGroup;
  onRestored?(id: string): void;
}) {
  const { t } = useTranslation();
  const owner = useRef(getDataOwnerGeneration()).current;
  const [groups, setGroups] = useState<HiddenChatGroup[]>(initialGroup ? [initialGroup] : []);
  const [unconfirmed, setUnconfirmed] = useState<string>();
  const [busy, setBusy] = useState(!initialGroup);
  const [error, setError] = useState<string>();
  const active = useRef(false);
  const pending = useRef(false);
  const current = () => active.current && isDataOwnerGenerationCurrent(owner);
  const api = window.electronAPI.maker.chatServer.hiddenGroups;

  const load = async (verifyId?: string) => {
    const response = await api?.({ type: 'list' });
    if (!response?.ok) throw new Error(response?.errorCode ?? 'REQUEST_FAILED');
    if (!current()) return;
    setGroups(initialGroup ? response.groups.filter(row => row.id === initialGroup.id && !row.dissolvedAt) : response.groups);
    if (verifyId) {
      const missing = !response.groups.some(row => row.id === verifyId);
      if (missing && onRestored) {
        const listed = await window.electronAPI.maker.listBotGroups();
        if (!current() || !listed.ok) return;
        if (!listed.groups.some(row => row.id === verifyId && !row.archived && !row.dissolvedAt)) return;
      }
      setUnconfirmed(undefined);
      if (missing) {
        refreshBotGroups();
        onRestored?.(verifyId);
      }
    }
  };
  const run = async (group?: HiddenChatGroup) => {
    if (pending.current || !current()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      if (!group) await load(unconfirmed);
      else {
        const response = await api?.({ type: 'restore', id: group.id, revision: group.revision });
        if (!current()) return;
        if (!response?.ok) throw new Error(response?.errorCode ?? 'REQUEST_FAILED');
        setGroups(rows => rows.filter(row => row.id !== group.id));
        refreshBotGroups();
        onRestored?.(group.id);
      }
    } catch (failure) {
      if (!current()) return;
      const code = extractIpcError(failure)?.code ?? (failure instanceof Error ? failure.message : 'REQUEST_FAILED');
      if (group && code === 'RESULT_UNKNOWN') {
        setUnconfirmed(group.id);
        await load(group.id).catch(() => undefined);
      } else {
        setError(code);
        if (group) {
          setGroups([]);
          await load().catch(() => undefined);
        }
      }
    } finally {
      pending.current = false;
      if (current()) setBusy(false);
    }
  };
  useEffect(() => {
    active.current = true;
    if (!initialGroup) void run();
    return () => { active.current = false; };
  }, []);

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content onPointerDownOutside={event => event.preventDefault()} aria-describedby={undefined} className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(460px,calc(100vw-32px))] flex-col gap-4 p-5 outline-none">
          <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">{t('bots.groupChat.lifecycle.hiddenGroups')}</Dialog.Title>
          {unconfirmed && !busy && <p role="alert" className="text-13 text-[var(--error-fg)]">{t('bots.groupChat.lifecycle.restoreUnverified')}</p>}
          {!unconfirmed && error && <p role="alert" className="text-13 text-[var(--error-fg)]">{t(chatErrorKey(error))}</p>}
          {busy && <p role="status" className="text-13 text-[var(--text-secondary)]">{unconfirmed ? t('bots.groupChat.lifecycle.checkingRestore') : t('ccAgent.common.loading')}</p>}
          {!busy && !error && !unconfirmed && !groups.length && (
            <p className="text-13 text-[var(--text-secondary)]">{t('bots.groupChat.lifecycle.hiddenGroupsEmpty')}</p>
          )}
          {groups.length > 0 && (
            <ul className="min-h-0 overflow-auto">
              {groups.map(group => (
                <li key={group.id} className="flex items-center justify-between gap-3 py-1">
                  <span className="truncate text-13" title={group.name}>{group.name}</span>
                  <Button variant="secondary" disabled={busy || !!unconfirmed} aria-label={t('bots.list.unhideNamed', { name: group.name })}
                    onClick={() => void run(group)}>{t('bots.groupChat.lifecycle.unhide')}</Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            {(error || (unconfirmed && !busy)) && <Button variant="secondary" disabled={busy} onClick={() => void run()}>{t('commonUi.retry')}</Button>}
            <Dialog.Close asChild><Button variant="secondary">{t('commonUi.confirmDialog.cancel')}</Button></Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
