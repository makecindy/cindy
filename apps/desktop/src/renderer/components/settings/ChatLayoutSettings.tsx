import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatBubble } from '@/components/chat/ChatBubble';
import { ComposerCard } from '@/components/new-chat/ComposerCard';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsBlock, SettingsRow } from '@/components/ui/settings-rows';
import { Slider } from '@/components/ui/slider';
import { TrackbarRow } from '@/components/ui/trackbar-row';
import { CHAT_WIDTH_PERCENT, setWorkerReports, useChatLayoutPreference, useWorkerReports } from '@/hooks/useChatLayoutPreference';
import { getChatColumnWidths, STANDARD_CHAT_MESSAGE_WIDTH } from '@/hooks/useProportionalWidth';

import { appearanceSettings } from './AppearanceSection.settings-search';
import { DefaultOverrideControls } from './DefaultOverrideControls';

function ChatLayoutPreview({ width }: { width: number }) {
  const paneWidth = 1600;
  const { messageWidth, inputWidth } = getChatColumnWidths(paneWidth, STANDARD_CHAT_MESSAGE_WIDTH, width);
  return (
    <div aria-hidden="true" className="w-24 shrink-0 rounded-xl border border-border bg-content-area py-1">
      <div
        className="mx-auto flex flex-col gap-1"
        style={{ width: `${messageWidth / paneWidth * 100}%` }}
        data-testid="chat-layout-preview-column"
      >
        <ChatBubble speaker="user" own className="ml-auto flex w-[30%] items-center justify-center px-1 py-0.5">
          <span className="h-px w-full rounded-full bg-current opacity-25" />
        </ChatBubble>
        <ChatBubble bare className="flex flex-col gap-0.5">
          <span className="h-px w-full rounded-full bg-current opacity-20" />
          <span className="h-px w-3/5 rounded-full bg-current opacity-20" />
        </ChatBubble>
      </div>
      <ComposerCard
        className="mx-auto mt-1 flex h-3 items-center justify-between px-1"
        style={{ width: `${inputWidth / paneWidth * 100}%` }}
      >
        <span className="h-px w-1/5 rounded-full bg-[var(--text-tertiary)] opacity-30" />
        <span className="size-1 rounded-full bg-[var(--text-secondary)]" />
      </ComposerCard>
    </div>
  );
}

export function ChatLayoutSettings() {
  const { t } = useTranslation();
  const {
    mode, width, savedWidth, setMode, setWidth, preview,
    draftInputPosition, setDraftInputPosition, selectionMenuPlacement, setSelectionMenuPlacement,
  } = useChatLayoutPreference();
  const layout = appearanceSettings.chatLayout;
  const contentWidth = appearanceSettings.chatWidth;
  const position = appearanceSettings.draftInputPosition;
  const workerReports = useWorkerReports();
  const reports = appearanceSettings.workerReports;
  const selectionMenu = appearanceSettings.selectionMenuPlacement;
  const hintId = `${contentWidth.targetId}-hint`;
  const displayWidth = `${width}%`;

  const cancelPreview = useCallback(() => queueMicrotask(() => preview(null)), [preview]);
  useEffect(() => {
    window.addEventListener('blur', cancelPreview);
    return () => {
      window.removeEventListener('blur', cancelPreview);
      preview(null);
    };
  }, [cancelPreview, preview]);

  return (
    <>
      <SettingsRow
        id={appearanceSettings.chatLayout.targetId}
        className="cindy-segmented-row"
        wrap
        title={t(layout.titleKey)}
        trailing={
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <DefaultOverrideControls isCustomized={mode === 'wide'} onReset={() => setMode('standard')} />
            <SegmentedControl
              data-setting-id={layout.id}
              aria-label={t(layout.titleKey)}
              value={mode}
              onValueChange={setMode}
              options={layout.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          </div>
        }
      />
      {mode === 'wide' && (
        <SettingsBlock id={appearanceSettings.chatWidth.targetId} className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 py-2.5">
          <TrackbarRow
            style={{ flex: '1 1 20rem' }}
            label={<span id={`${contentWidth.targetId}-label`}>{t(contentWidth.titleKey)}</span>}
            description={t(contentWidth.descriptionKey)}
            descriptionId={hintId}
            value={displayWidth}
          >
            <Slider
              data-setting-id={contentWidth.id}
              aria-labelledby={`${contentWidth.targetId}-label`}
              aria-describedby={hintId}
              aria-valuetext={displayWidth}
              min={CHAT_WIDTH_PERCENT.min}
              max={CHAT_WIDTH_PERCENT.max}
              step={CHAT_WIDTH_PERCENT.step}
              value={[width]}
              onValueChange={([value]) => preview(value)}
              onValueCommit={([value]) => setWidth(value)}
              onPointerCancel={cancelPreview}
              onLostPointerCapture={cancelPreview}
            />
          </TrackbarRow>
          <div className="flex max-w-full flex-wrap items-center justify-end gap-3">
            <ChatLayoutPreview width={width} />
            <DefaultOverrideControls
              isCustomized={savedWidth !== CHAT_WIDTH_PERCENT.defaultValue}
              onReset={() => setWidth(CHAT_WIDTH_PERCENT.defaultValue)}
            />
          </div>
        </SettingsBlock>
      )}
      <SettingsRow
        id={appearanceSettings.draftInputPosition.targetId}
        className="cindy-segmented-row"
        wrap
        title={t(position.titleKey)}
        trailing={
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <DefaultOverrideControls
              isCustomized={draftInputPosition !== 'center'}
              onReset={() => setDraftInputPosition('center')}
            />
            <SegmentedControl
              data-setting-id={position.id}
              aria-label={t(position.titleKey)}
              value={draftInputPosition}
              onValueChange={setDraftInputPosition}
              options={position.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          </div>
        }
      />
      <SettingsRow
        id={appearanceSettings.workerReports.targetId}
        className="cindy-segmented-row"
        wrap
        title={t(reports.titleKey)}
        trailing={
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <DefaultOverrideControls isCustomized={workerReports !== 'preview'} onReset={() => setWorkerReports('preview')} />
            <SegmentedControl
              data-setting-id={reports.id}
              aria-label={t(reports.titleKey)}
              value={workerReports}
              onValueChange={setWorkerReports}
              options={reports.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          </div>
        }
      />
      <SettingsRow
        id={appearanceSettings.selectionMenuPlacement.targetId}
        className="cindy-segmented-row"
        wrap
        title={t(selectionMenu.titleKey)}
        trailing={
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <DefaultOverrideControls
              isCustomized={selectionMenuPlacement !== 'auto'}
              onReset={() => setSelectionMenuPlacement('auto')}
            />
            <SegmentedControl
              data-setting-id={selectionMenu.id}
              aria-label={t(selectionMenu.titleKey)}
              value={selectionMenuPlacement}
              onValueChange={setSelectionMenuPlacement}
              options={selectionMenu.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          </div>
        }
      />
    </>
  );
}
