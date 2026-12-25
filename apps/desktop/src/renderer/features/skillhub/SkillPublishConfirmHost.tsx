import * as Dialog from '@radix-ui/react-dialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { isDataOwnerPushStamp } from '../../../shared/dataOwnerPush';
import { parseSkillAudience } from '../../../shared/skillhubAudience';
import { isSkillPublishConfirmSettled, type SkillPublishConfirmRequest } from '../../../shared/skillhubPublishConfirm';
import { ALL_MEMBERS_DRAFT, type AudienceDraft } from '@cindy/plugin-protocol/audience-draft';
import { SkillAudienceField } from './components/SkillAudienceField';
import { draftOfSkillAudience, skillAudienceOfDraft } from './lib/skillAudienceDraft';

const copy = 'skillhub.publishConfirm';
const dialogCopy = 'skillhub.publishDialog';

function isConfirmRequest(value: unknown): value is SkillPublishConfirmRequest {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  const facts = raw.facts as Record<string, unknown> | undefined;
  return typeof raw.requestId === 'string' &&
    isDataOwnerPushStamp(raw.ownerStamp) &&
    !!facts && typeof facts.name === 'string' &&
    (facts.displayName === null || typeof facts.displayName === 'string') &&
    (facts.orgName === null || typeof facts.orgName === 'string') &&
    parseSkillAudience(raw.initialAudience) !== null &&
    Array.isArray(raw.members) &&
    Array.isArray(raw.unresolved);
}

export function SkillPublishConfirmHost() {
  const [queue, setQueue] = useState<SkillPublishConfirmRequest[]>([]);

  const finish = useCallback((requestId: string) => {
    setQueue((current) => current.filter((item) => item.requestId !== requestId));
  }, []);

  useEffect(() => {
    return window.electronAPI.skillhub.onPublishConfirm((raw) => {
      if (isSkillPublishConfirmSettled(raw)) {
        finish(raw.requestId);
        return;
      }
      if (!isConfirmRequest(raw)) return;
      if (!isDataOwnerPushStampCurrent(raw.ownerStamp)) {
        void window.electronAPI.skillhub.resolvePublishConfirm(raw.requestId, { confirmed: false }).catch(() => undefined);
        return;
      }
      setQueue((current) => [...current, raw]);
    });
  }, [finish]);

  const head = queue[0];
  return head ? <SkillPublishConfirmDialog key={head.requestId} request={head} onFinished={finish} /> : null;
}

function SkillPublishConfirmDialog({
  request,
  onFinished,
}: {
  request: SkillPublishConfirmRequest;
  onFinished: (requestId: string) => void;
}) {
  const { t } = useTranslation();
  const { facts, unresolved } = request;
  const [draft, setDraft] = useState<AudienceDraft>(() => {
    const initial = draftOfSkillAudience(request.initialAudience, request.members);
    return unresolved.length > 0 ? { ...ALL_MEMBERS_DRAFT, ...initial, mode: 'matchAny' } : initial;
  });
  const audience = useMemo(() => skillAudienceOfDraft(draft), [draft]);
  const settled = useRef(false);

  const answer = useCallback((confirmed: boolean) => {
    if (settled.current) return;
    settled.current = true;
    void window.electronAPI.skillhub
      .resolvePublishConfirm(request.requestId, confirmed && audience ? { confirmed: true, audience } : { confirmed: false })
      .catch(() => undefined)
      .finally(() => onFinished(request.requestId));
  }, [audience, onFinished, request.requestId]);

  useEffect(() => {
    if (!isDataOwnerPushStampCurrent(request.ownerStamp)) answer(false);
    return window.electronAPI.onAuthStateChange((state) => {
      if (state.dataOwnerId !== request.ownerStamp.dataOwnerId || state.ownerGeneration !== request.ownerStamp.ownerGeneration) {
        answer(false);
      }
    });
  }, [answer, request.ownerStamp]);

  const canConfirm = audience !== null;
  const factRows = [
    ...(facts.orgName ? [[t(`${copy}.org`), facts.orgName] as const] : []),
    [t(`${dialogCopy}.skillNameLabel`), facts.name] as const,
    ...(facts.displayName && facts.displayName !== facts.name ? [[t(`${dialogCopy}.displayNameLabel`), facts.displayName] as const] : []),
  ];

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) answer(false); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onInteractOutside={(event) => event.preventDefault()}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[85vh] w-[calc(100vw-32px)] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col p-6">
          <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
            {t(`${copy}.title`, { name: facts.displayName || facts.name })}
          </Dialog.Title>
          <Dialog.Description className="sr-only">{t(`${copy}.description`)}</Dialog.Description>
          <div className="my-4 min-h-0 space-y-4 overflow-y-auto">
            <dl className="space-y-2 text-13 text-[var(--text-secondary)]">
              {factRows.map(([label, value]) => (
                <div key={label} className="flex justify-between gap-4">
                  <dt>{label}</dt>
                  <dd className="min-w-0 break-all text-right text-[var(--text-primary)]">{value}</dd>
                </div>
              ))}
            </dl>
            <section aria-label={t('settings.ghosts.audience.title')}>
              <SkillAudienceField draft={draft} onChange={setDraft} unresolved={unresolved} />
            </section>
          </div>
          <div className="flex shrink-0 justify-end gap-2">
            <Button variant="secondary" palette="confirmation" size="lg" onClick={() => answer(false)}>{t(`${copy}.cancel`)}</Button>
            <Button variant="primary" palette="confirmation" size="lg" disabled={!canConfirm} onClick={() => answer(true)}>
              {t(`${copy}.confirm`)}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
