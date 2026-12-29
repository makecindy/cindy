import { FormEvent, useCallback, useEffect, useMemo, useRef, useSyncExternalStore, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { MessageStream } from '@/components/chat/MessageStream';
import { makerChatStore } from '@/lib/makerChatStore';
import { CindyMakePreflightDialog } from '@/components/cindy-make/CindyMakePreflightDialog';
import { isPlanTurnWorking } from '@/features/cc-agent/lib/planTurnActivity';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import type { TabKindBodyProps } from '../../types';
import type { CindyMakeState } from './index';

function useCindyMakeChat(sessionId: string) {
  return useSyncExternalStore(
    (onChange) => makerChatStore.subscribe(sessionId, onChange),
    () => makerChatStore.getSnapshot(sessionId),
    () => makerChatStore.getSnapshot(sessionId),
  );
}

export function CindyMakeTabBody({ ctx, active = true, shellVisible = true }: TabKindBodyProps<CindyMakeState>) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const scope = useMemo(
    () => ({ owner, sessionId: ctx.sessionId, deviceId: ctx.deviceLinkDeviceId, host: ctx.remoteHostId }),
    [owner, ctx.sessionId, ctx.deviceLinkDeviceId, ctx.remoteHostId],
  );
  const [request, setRequest] = useState<{ draft: string; scope: typeof scope } | null>(null);
  useEffect(() => setRequest(null), [scope]);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const submittingVoiceRef = useRef(false);
  const chat = useCindyMakeChat(ctx.sessionId);

  const voice = useFieldVoiceInput({
    draftKey: `cindy-make-tab:${ctx.sessionId}`,
    inputRef: textareaRef,
    value: draft,
    onChange: (next) => setDraft(next),
    disabled: !ctx.workdir || chat.isStreaming,
  });

  const visible = active && shellVisible;
  useEffect(() => {
    if (!visible) return;
    const leave = ctx.deviceLinkDeviceId ? makerChatStore.enterView(ctx.sessionId) : undefined;
    makerChatStore.ensureInitialMessages(ctx.sessionId);
    const previous = makerChatStore.getSnapshot(ctx.sessionId);
    if (ctx.deviceLinkDeviceId && previous.historyLoaded && typeof previous.historyReadSource === 'object') {
      void makerChatStore.reconcileRemoteMessages(ctx.sessionId).catch(() => undefined);
    }
    return leave;
  }, [ctx.deviceLinkDeviceId, ctx.sessionId, visible]);

  const send = useCallback(async () => {
    if (request?.scope === scope || !ctx.workdir || chat.isStreaming || submittingVoiceRef.current) return;
    let nextDraft = draft;
    if (voice.isBusy) {
      submittingVoiceRef.current = true;
      setStoppingVoice(true);
      try {
        const stoppedDraft = await voice.stop();
        if (stoppedDraft === null) return;
        nextDraft = stoppedDraft;
      } finally {
        submittingVoiceRef.current = false;
        setStoppingVoice(false);
      }
    }
    if (nextDraft.trim()) setRequest({ draft: nextDraft, scope });
  }, [chat.isStreaming, ctx.workdir, draft, request, scope, voice.isBusy, voice.stop]);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send();
  };

  return (
    <div className="app-wallpaper-surface flex h-full min-h-0 flex-col bg-[var(--surface)]">
      {request?.scope === scope && (
        <CindyMakePreflightDialog
          request={request.draft.trim()}
          sessionId={ctx.sessionId}
          onOpenChange={(open, result) => {
            if (open) return;
            if (result === 'created') setDraft(current => current === request.draft ? '' : current);
            setRequest(null);
          }}
        />
      )}
      <div className="min-h-0 flex-1">
        {chat.messages.length === 0 && (
          <div className="border-b border-[var(--border-default)] px-4 py-3 text-13 text-[var(--text-secondary)]">
            {t('cindyMake.description')}
          </div>
        )}
        <MessageStream
          key={ctx.sessionId}
          sessionId={ctx.sessionId}
          workingDir={ctx.workdir}
          remoteHostId={ctx.remoteHostId}
          ownerDeviceId={ctx.deviceLinkDeviceId}
          agentKind={chat.agentKind === 'acp' ? undefined : chat.agentKind === 'claude-code' ? 'cc' : chat.agentKind}
          messages={chat.messages}
          historyLoaded={chat.historyLoaded}
          historyReadSource={chat.historyReadSource}
          isSessionStreaming={chat.isStreaming}
          isPlanTurnWorking={isPlanTurnWorking(chat)}
          onLoadMore={(automatic) => makerChatStore.loadOlderMessages(ctx.sessionId, automatic)}
          isLoadingMore={chat.isLoadingMore}
          hasMoreMessages={chat.hasMoreMessages}
          historyWindowHasIsland={chat.historyWindowIslands.length > 0}
          ownsHardwareScrollActions={false}
        />
      </div>
      <form
        className="shrink-0 border-t border-[var(--border-default)] bg-[var(--surface-elevated)] p-3"
        onSubmit={onSubmit}
      >
        <div className="flex flex-col rounded-xl border border-[var(--border-default)] bg-[var(--surface)] focus-within:ring-2 focus-within:ring-[var(--focus-ring)]">
          <textarea
            ref={textareaRef}
            value={voice.displayText}
            readOnly={voice.isBusy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void send();
              }
            }}
            rows={3}
            disabled={!ctx.workdir || chat.isStreaming}
            placeholder={t('cindyMake.usage')}
            className="w-full resize-none bg-transparent px-3 pt-2 pb-1 text-13 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none"
          />
          <div className="flex items-center justify-end px-2 pb-2 pt-1">
            <VoiceInputButton {...voice.buttonProps} testId="cindy-make-tab-voice" tipSide="top" />
          </div>
        </div>
        <FieldVoiceInputNotice {...voice.noticeProps} className="mt-1.5" />
        <div className="mt-2 flex items-center justify-end gap-2">
          <Button
            type="submit"
            variant="primary"
            size="md"
            loading={stoppingVoice}
            disabled={request?.scope === scope || !voice.displayText.trim() || !ctx.workdir || chat.isStreaming || stoppingVoice}
          >
            {t('settings.cindyMake.source.prepare')}
          </Button>
        </div>
      </form>
    </div>
  );
}
