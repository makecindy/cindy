import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { parseCssColor } from '@/lib/browserComments';
import { cn } from '@/lib/utils';

import {
  BROWSER_COMMENT_DESIGN_PROPS,
  type BrowserCommentDesignBaseline,
  type BrowserCommentDesignPreviewPayload,
  type BrowserCommentStyleChange,
} from '../../../../../shared/browserComment';
import type { BrowserCommentEditorDraft } from './browserCommentEditorDraft';
import { isPlainUnconsumedEscape } from './lib/browserCommentEscape';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

interface BrowserCommentPopoverProps {
  visible?: boolean;
  anchor: { x: number; y: number };
  submitting: boolean;
  designBaseline: BrowserCommentDesignBaseline | null;
  editorDraft: BrowserCommentEditorDraft;
  onEditorDraftChange: (draft: BrowserCommentEditorDraft) => void;
  onSubmit: (text: string, styleChanges?: BrowserCommentStyleChange[]) => void;
  onCancel: () => void;
  onPreviewDesign: (payload: BrowserCommentDesignPreviewPayload) => void;
  onResetDesign: () => void;
  canHandleHostEscape?: (event: KeyboardEvent) => boolean;
}

const POPOVER_WIDTH = 300;
const ANCHOR_GAP = 12;
const SLOT_PADDING = 8;

function cssColorToHex(raw: string): string | null {
  const c = parseCssColor(raw);
  if (!c) return null;
  const hex = (v: number) => v.toString(16).padStart(2, '0');
  return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
}

function pickerHexForBaseline(raw: string): string | null {
  const c = parseCssColor(raw);
  if (!c || c.a < 1) return null;
  return cssColorToHex(raw);
}

const COLOR_PROPS = new Set(['color', 'background-color']);

function isSameStyleValue(property: string, a: string, b: string): boolean {
  if (COLOR_PROPS.has(property)) {
    const ca = parseCssColor(a);
    const cb = parseCssColor(b);
    if (ca && cb) return ca.r === cb.r && ca.g === cb.g && ca.b === cb.b && ca.a === cb.a;
  }
  return a === b;
}

export function BrowserCommentPopover({
  visible = true,
  anchor,
  submitting,
  designBaseline,
  editorDraft,
  onEditorDraftChange,
  onSubmit,
  onCancel,
  onPreviewDesign,
  onResetDesign,
  canHandleHostEscape,
}: BrowserCommentPopoverProps) {
  const { t } = useTranslation();
  const [showStyles, setShowStyles] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const { text, styleEdits, textEdit } = editorDraft;
  const editorDraftRef = useRef(editorDraft);
  editorDraftRef.current = editorDraft;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const submittingVoiceRef = useRef(false);

  const voice = useFieldVoiceInput({
    draftKey: 'browser-comment',
    inputRef: textareaRef,
    value: text,
    onChange: (next) => onEditorDraftChange({ ...editorDraftRef.current, text: next }),
    disabled: submitting,
  });
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: anchor.x,
    top: anchor.y + ANCHOR_GAP,
  });

  useLayoutEffect(() => {
    const el = rootRef.current;
    const slot = el?.parentElement;
    if (!el || !slot) return;
    const slotW = slot.clientWidth;
    const slotH = slot.clientHeight;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = anchor.x - w / 2;
    let top = anchor.y + ANCHOR_GAP;
    if (top + h > slotH - SLOT_PADDING) {
      top = anchor.y - ANCHOR_GAP - h;
    }
    left = Math.max(SLOT_PADDING, Math.min(left, slotW - w - SLOT_PADDING));
    top = Math.max(SLOT_PADDING, Math.min(top, slotH - h - SLOT_PADDING));
    setPos({ left, top });
    if (!showStyles) textareaRef.current?.focus();
  }, [anchor.x, anchor.y, showStyles]);

  const buildChanges = useCallback((): BrowserCommentStyleChange[] => {
    if (!designBaseline) return [];
    const changes: BrowserCommentStyleChange[] = [];
    if (
      designBaseline.editableText !== null &&
      textEdit !== null &&
      textEdit !== designBaseline.editableText
    ) {
      changes.push({
        property: 'text content',
        previousValue: designBaseline.editableText,
        value: textEdit,
      });
    }
    for (const [property, value] of Object.entries(styleEdits)) {
      const baseline = designBaseline.styles[property] ?? '';
      const trimmed = value.trim();
      if (trimmed && !isSameStyleValue(property, trimmed, baseline)) {
        changes.push({ property, previousValue: baseline, value: trimmed });
      }
    }
    return changes;
  }, [designBaseline, styleEdits, textEdit]);

  const pushPreview = useCallback(
    (nextEdits: Record<string, string>, nextText: string | null) => {
      if (!designBaseline) return;
      const styles: Record<string, string> = {};
      for (const [property, value] of Object.entries(nextEdits)) {
        const trimmed = value.trim();
        if (
          trimmed &&
          !isSameStyleValue(property, trimmed, designBaseline.styles[property] ?? '')
        ) {
          styles[property] = trimmed;
        }
      }
      const textChanged =
        designBaseline.editableText !== null &&
        nextText !== null &&
        nextText !== designBaseline.editableText;
      onPreviewDesign({ styles, text: textChanged ? nextText : null });
    },
    [designBaseline, onPreviewDesign],
  );

  useEffect(() => {
    if (!designBaseline || designBaseline.editableText !== null || textEdit === null) return;
    onEditorDraftChange({ ...editorDraft, textEdit: null });
  }, [designBaseline, editorDraft, onEditorDraftChange, textEdit]);

  useEffect(() => {
    pushPreview(styleEdits, textEdit);
  }, [pushPreview, styleEdits, textEdit]);

  const setStyleEdit = useCallback(
    (property: string, value: string) => {
      const next = { ...styleEdits, [property]: value };
      onEditorDraftChange({
        ...editorDraft,
        styleEdits: next,
      });
    },
    [editorDraft, onEditorDraftChange, styleEdits],
  );

  const handleTextEdit = useCallback(
    (value: string) => {
      onEditorDraftChange({ ...editorDraft, textEdit: value });
    },
    [editorDraft, onEditorDraftChange],
  );

  const handleResetStyles = useCallback(() => {
    onEditorDraftChange({
      ...editorDraft,
      styleEdits: {},
      textEdit: null,
    });
    onResetDesign();
  }, [editorDraft, onEditorDraftChange, onResetDesign]);

  const changes = buildChanges();
  const busy = submitting || stoppingVoice;
  const canSubmit = (voice.displayText.trim().length > 0 || changes.length > 0) && !busy;

  const handleSubmit = async () => {
    if (!canSubmit || submittingVoiceRef.current) return;
    let finalText = text;
    if (voice.isBusy) {
      submittingVoiceRef.current = true;
      setStoppingVoice(true);
      try {
        const stoppedText = await voice.stop();
        if (stoppedText === null) return;
        finalText = stoppedText;
      } finally {
        submittingVoiceRef.current = false;
        setStoppingVoice(false);
      }
      if (!finalText.trim() && changes.length === 0) return;
    }
    onSubmit(finalText, changes.length > 0 ? changes : undefined);
  };

  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const voiceBusyRef = useRef(voice.isBusy);
  voiceBusyRef.current = voice.isBusy;

  useEffect(() => {
    if (!visible || !canHandleHostEscape) return;
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (voiceBusyRef.current) return;
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      if (!canHandleHostEscape(event)) return;
      event.preventDefault();
      if (!submittingRef.current) onCancelRef.current();
    };
    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => document.removeEventListener('keydown', handleDocumentKeyDown);
  }, [visible, canHandleHostEscape]);

  const handleContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.isDefaultPrevented() || !isPlainUnconsumedEscape(e.nativeEvent)) return;
    if (voice.isBusy) return;
    e.preventDefault();
    e.stopPropagation();
    if (!submitting) onCancel();
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const inputCls = cn(
    'w-full rounded-full border border-[var(--border-default)] bg-transparent',
    'px-2 py-1 text-12 leading-[1.4] text-[var(--text-primary)]',
    'placeholder:text-[var(--text-placeholder)] outline-none',
    'focus:border-[var(--focus-ring)] focus:ring-1 focus:ring-[var(--focus-ring-soft)]',
  );
  const styleTweaksLabel = submitting
    ? t('rightSidebar.browser.styleTweaksSubmitting')
    : showStyles
      ? t('rightSidebar.browser.styleTweaksCollapse')
      : t('rightSidebar.browser.styleTweaksExpand');
  const styleTweaksButton = (
    <button
      type="button"
      aria-label={styleTweaksLabel}
      aria-hidden={submitting ? true : undefined}
      onClick={() => setShowStyles((v) => !v)}
      disabled={submitting}
      className={cn(
        'flex size-6 items-center justify-center rounded-lg transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        showStyles || changes.length > 0
          ? 'bg-sidebar-item-active text-sidebar-item-active-foreground'
          : 'text-sidebar-action-icon hover:bg-sidebar-item-active hover:text-sidebar-item-active-foreground',
      )}
    >
      <SlidersHorizontal size={13} strokeWidth={2} />
    </button>
  );

  return (
    <div
      ref={rootRef}
      onKeyDown={handleContainerKeyDown}
      className={cn(
        'absolute z-page-float flex flex-col gap-2 rounded-lg border border-[var(--border-default)]',
        'bg-[var(--surface-elevated)] p-2.5 shadow-[shadow:var(--shadow-menu)]',
      )}
      style={{ left: pos.left, top: pos.top, width: POPOVER_WIDTH }}
    >
      <div
        className={cn(
          'flex flex-col rounded-lg border border-[var(--border-default)] bg-transparent',
          'focus-within:border-[var(--focus-ring)] focus-within:ring-1 focus-within:ring-[var(--focus-ring-soft)]',
        )}
      >
        <textarea
          ref={textareaRef}
          value={voice.displayText}
          readOnly={voice.isBusy}
          onChange={(e) => onEditorDraftChange({ ...editorDraft, text: e.target.value })}
          onKeyDown={handleTextareaKeyDown}
          rows={2}
          disabled={submitting}
          placeholder={t('rightSidebar.browser.commentPlaceholder')}
          className={cn(
            'w-full resize-none bg-transparent',
            'px-2 pt-1.5 pb-1 text-12 leading-[1.5] text-[var(--text-primary)]',
            'placeholder:text-[var(--text-placeholder)] outline-none',
          )}
        />
        <div className="flex items-center justify-end px-1.5 pb-1.5 pt-0.5">
          <VoiceInputButton {...voice.buttonProps} testId="browser-comment-voice" tipSide="top" />
        </div>
      </div>
      <FieldVoiceInputNotice {...voice.noticeProps} />

      {designBaseline && showStyles && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-[var(--border-default)] p-2">
          {designBaseline.editableText !== null && (
            <label className="flex items-center gap-2 text-11 text-[var(--text-secondary)]">
              <span className="w-[88px] shrink-0 truncate">
                {t('rightSidebar.browser.styleTextLabel')}
              </span>
              <input
                type="text"
                value={textEdit ?? designBaseline.editableText}
                onChange={(e) => handleTextEdit(e.target.value)}
                disabled={submitting}
                className={inputCls}
              />
            </label>
          )}
          {BROWSER_COMMENT_DESIGN_PROPS.map((property) => {
            const baseline = designBaseline.styles[property] ?? '';
            const value = styleEdits[property] ?? baseline;
            const hexBaseline = COLOR_PROPS.has(property) ? pickerHexForBaseline(baseline) : null;
            return (
              <label
                key={property}
                className="flex items-center gap-2 text-11 text-[var(--text-secondary)]"
              >
                <span className="w-[88px] shrink-0 truncate font-mono">{property}</span>
                {COLOR_PROPS.has(property) && hexBaseline ? (
                  <input
                    type="color"
                    value={cssColorToHex(value) ?? hexBaseline}
                    onChange={(e) => setStyleEdit(property, e.target.value)}
                    disabled={submitting}
                    className="h-6 w-10 shrink-0 cursor-pointer rounded-[4px] border border-[var(--border-default)] bg-transparent p-0.5"
                  />
                ) : (
                  <input
                    type="text"
                    value={value}
                    onChange={(e) => setStyleEdit(property, e.target.value)}
                    disabled={submitting}
                    className={inputCls}
                  />
                )}
              </label>
            );
          })}
          <div className="flex justify-end">
            <Button
              variant="secondary"
              size="xxs"
              compact
              tone="quiet"
              type="button"
              onClick={handleResetStyles}
              disabled={submitting}
            >
              {t('rightSidebar.browser.styleReset')}
            </Button>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-1.5">
        {designBaseline ? (
          <Tip text={styleTweaksLabel} side="bottom">
            {submitting ? (
              <span
                role="button"
                aria-disabled="true"
                aria-label={styleTweaksLabel}
                tabIndex={0}
                className="inline-flex rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                {styleTweaksButton}
              </span>
            ) : (
              styleTweaksButton
            )}
          </Tip>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="xs"
            compact
            tone="quiet"
            type="button"
            onClick={onCancel}
            disabled={busy}
          >
            {t('rightSidebar.browser.commentCancel')}
          </Button>
          <Button
            variant="cta"
            size="xs"
            compact
            loading={busy}
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
          >
            {t('rightSidebar.browser.commentSubmit')}
          </Button>
        </div>
      </div>
    </div>
  );
}
