import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Maximize2, MessageSquarePlus, Minimize2, Minus, Pencil, Plus, Trash2, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import type { PendingPlanReview, PlanViewerState } from '@/lib/makerChatStore';
import {
  createPlanAnnotationId,
  EMPTY_PLAN_ANNOTATION_DRAFT,
  readPlanSelectionQuote,
  type PlanAnnotation,
  type PlanAnnotationDraft,
} from './planAnnotations';

interface PlanViewerCardProps {
  pending: PendingPlanReview;
  viewerState: PlanViewerState;
  workingDir: string;
  lastExpandedState: 'expanded' | 'half' | 'edit';
  onStateChange: (next: PlanViewerState) => void;
  onCancel?: () => void;
  onPlanContentChange?: (
    requestId: string,
    planFilePath: string,
    content: string,
    onWriteError?: (message: string) => void,
  ) => void;
  annotations?: PlanAnnotation[];
  onAnnotationsChange?: (annotations: PlanAnnotation[]) => void;
  draft?: PlanAnnotationDraft;
  onDraftChange?: (updater: (prev: PlanAnnotationDraft) => PlanAnnotationDraft) => void;
  focusEditRequest?: number;
}

interface OutlineEntry {
  id: string;
  label: string;
  level: number;
}

export function PlanViewerCard({
  pending,
  viewerState,
  workingDir,
  onCancel,
  lastExpandedState,
  onStateChange,
  onPlanContentChange,
  annotations: annotationsProp,
  onAnnotationsChange,
  draft: draftProp,
  onDraftChange,
  focusEditRequest = 0,
}: PlanViewerCardProps) {
  const { t } = useTranslation();
  const [saveError, setSaveError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  useEffect(() => {
    if (viewerState !== 'edit') setSaveError(null);
  }, [viewerState]);
  useEffect(() => {
    if (viewerState === 'edit') return;
    const handle = window.requestAnimationFrame(() => {
      const root = contentRef.current;
      if (!root) return;
      const headings = root.querySelectorAll<HTMLElement>('h1, h2, h3');
      const next: OutlineEntry[] = [];
      headings.forEach((el) => {
        const id = el.id;
        const label = (el.textContent ?? '').trim();
        if (!id || !label) return;
        const level = Number(el.tagName.slice(1)) || 2;
        next.push({ id, label, level });
      });
      setOutline((prev) => {
        if (
          prev.length === next.length &&
          prev.every((p, i) => p.id === next[i].id && p.label === next[i].label)
        ) {
          return prev;
        }
        return next;
      });
    });
    return () => window.cancelAnimationFrame(handle);
  }, [pending.plan, viewerState]);
  const [activeAnchor, setActiveAnchor] = useState<string | null>(null);
  const [localAnnotations, setLocalAnnotations] = useState<PlanAnnotation[]>([]);
  const annotations = annotationsProp ?? localAnnotations;
  const controlledAnnotations = annotationsProp !== undefined;
  const previewBodyRef = useRef<HTMLDivElement>(null);
  const [localDraft, setLocalDraft] = useState<PlanAnnotationDraft>(EMPTY_PLAN_ANNOTATION_DRAFT);
  const draft = draftProp ?? localDraft;
  const updateDraft: (updater: (prev: PlanAnnotationDraft) => PlanAnnotationDraft) => void =
    onDraftChange ?? setLocalDraft;
  const { selectionDraft, newComment, editingAnnotationId, editingComment } = draft;
  const editCommentRef = useRef<HTMLTextAreaElement>(null);

  const updateAnnotations = (next: PlanAnnotation[]) => {
    if (onAnnotationsChange) onAnnotationsChange(next);
    else setLocalAnnotations(next);
  };

  useEffect(() => {
    updateDraft(() => EMPTY_PLAN_ANNOTATION_DRAFT);
    if (!controlledAnnotations) setLocalAnnotations([]);
  }, [pending.requestId, controlledAnnotations, updateDraft]);

  useEffect(() => {
    if (viewerState !== 'edit' && viewerState !== 'minimized') return;
    updateDraft((prev) =>
      prev.selectionDraft && !prev.selectionDraft.commenting
        ? { ...prev, selectionDraft: null }
        : prev,
    );
  }, [viewerState, updateDraft]);

  useEffect(() => {
    if (!focusEditRequest || viewerState === 'edit' || viewerState === 'minimized') return;
    editCommentRef.current?.focus();
  }, [focusEditRequest, viewerState, editingAnnotationId]);

  const syncSelection = useCallback(() => {
    if (viewerState === 'edit' || viewerState === 'minimized') return;
    const quote = readPlanSelectionQuote(window.getSelection(), previewBodyRef.current);
    updateDraft((prev) => {
      if (quote) {
        if (prev.selectionDraft?.commenting) return prev;
        if (prev.selectionDraft?.quote === quote) return prev;
        return { ...prev, selectionDraft: { quote, commenting: false } };
      }
      return prev.selectionDraft && !prev.selectionDraft.commenting
        ? { ...prev, selectionDraft: null }
        : prev;
    });
  }, [viewerState, updateDraft]);

  useEffect(() => {
    if (viewerState === 'edit' || viewerState === 'minimized') return;
    document.addEventListener('selectionchange', syncSelection);
    return () => document.removeEventListener('selectionchange', syncSelection);
  }, [viewerState, syncSelection]);

  const handlePreviewScroll = () => {
    updateDraft((prev) =>
      prev.selectionDraft && !prev.selectionDraft.commenting
        ? { ...prev, selectionDraft: null }
        : prev,
    );
  };

  const handleDismissSelection = () => {
    updateDraft((prev) => ({ ...prev, newComment: '', selectionDraft: null }));
    window.getSelection()?.removeAllRanges();
  };

  const handleStartAnnotation = () => {
    if (!selectionDraft) return;
    updateDraft((prev) => ({
      ...prev,
      newComment: '',
      selectionDraft: { quote: selectionDraft.quote, commenting: true },
    }));
  };

  const handleCancelNewAnnotation = () => {
    handleDismissSelection();
  };

  const handleSaveAnnotation = () => {
    if (!selectionDraft) return;
    const comment = newComment.trim();
    if (!comment) return;
    updateAnnotations([
      ...annotations,
      { id: createPlanAnnotationId(), quote: selectionDraft.quote, comment },
    ]);
    handleDismissSelection();
  };

  const handleStartEditAnnotation = (annotation: PlanAnnotation) => {
    updateDraft((prev) => ({
      ...prev,
      editingAnnotationId: annotation.id,
      editingComment: annotation.comment,
    }));
  };

  const handleCancelEditAnnotation = () => {
    updateDraft((prev) => ({ ...prev, editingAnnotationId: null, editingComment: '' }));
  };

  const handleSaveEditAnnotation = () => {
    if (!editingAnnotationId) return;
    const comment = editingComment.trim();
    if (!comment) return;
    updateAnnotations(
      annotations.map((annotation) =>
        annotation.id === editingAnnotationId ? { ...annotation, comment } : annotation,
      ),
    );
    updateDraft((prev) => ({ ...prev, editingAnnotationId: null, editingComment: '' }));
  };

  const handleDeleteAnnotation = (id: string) => {
    updateAnnotations(annotations.filter((annotation) => annotation.id !== id));
    updateDraft((prev) =>
      prev.editingAnnotationId === id
        ? { ...prev, editingAnnotationId: null, editingComment: '' }
        : prev,
    );
  };

  if (viewerState === 'minimized') {
    return (
      <div
        className={cn(
          'w-full max-w-[914px] rounded-xl border',
          'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
          'flex h-[44px] items-center justify-between pl-5 pr-2.5',
        )}
      >
        <span className="text-14 font-medium text-[var(--plan-min-title)]">
          {t('newChat.planReview.title')}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onStateChange(lastExpandedState)}
            aria-label={t('newChat.planReview.restoreAria')}
            className={cn(
              'flex h-[28px] w-[28px] items-center justify-center rounded-lg',
              'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
            )}
          >
            <Plus size={16} className="text-[var(--plan-min-icon)]" />
          </button>
          {onCancel && (
            <ToolbarButton
              icon={X}
              label={`${t('newChat.planReview.cancel')} (Esc)`}
              onClick={onCancel}
            />
          )}
        </div>
      </div>
    );
  }

  const isEdit = viewerState === 'edit';
  const cardHeightClass = viewerState === 'half'
    ? 'h-[280px]'
    : 'h-[calc(100vh-260px)] min-h-[320px]';

  const handleScrollToAnchor = (id: string) => {
    const root = contentRef.current;
    const target = root?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setActiveAnchor(id);
  };

  return (
    <div
      className={cn(
        'flex w-full max-w-[914px] flex-col overflow-hidden rounded-xl border',
        'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
        cardHeightClass,
      )}
    >
      <div
        className={cn(
          'flex h-[44px] shrink-0 items-center justify-between border-b pl-5 pr-2.5',
          'border-[var(--plan-header-divider)]',
        )}
      >
        <span className="text-14 font-medium text-[var(--plan-header-title)]">
          {t('newChat.planReview.title')}
        </span>
        <div className="flex items-center gap-1">
          <ToolbarButton
            icon={Pencil}
            label={isEdit ? t('newChat.planReview.toolbar.exitEdit') : t('newChat.planReview.toolbar.edit')}
            active={isEdit}
            onClick={() => onStateChange(isEdit ? 'expanded' : 'edit')}
          />
          <ToolbarButton
            icon={Minus}
            label={t('newChat.planReview.toolbar.minimize')}
            onClick={() => onStateChange('minimized')}
          />
          <ToolbarButton
            icon={viewerState === 'half' ? Maximize2 : Minimize2}
            label={
              viewerState === 'half'
                ? t('newChat.planReview.toolbar.expand')
                : t('newChat.planReview.toolbar.collapseHalf')
            }
            onClick={() =>
              onStateChange(viewerState === 'half' ? 'expanded' : 'half')
            }
          />
          {onCancel && (
            <ToolbarButton
              icon={X}
              label={`${t('newChat.planReview.cancel')} (Esc)`}
              onClick={onCancel}
            />
          )}
        </div>
      </div>

      {isEdit ? (
        <div
          className={cn(
            'flex flex-1 flex-col overflow-hidden',
            'bg-[var(--plan-content-bg)]',
          )}
        >
          <textarea
            ref={textareaRef}
            value={pending.plan}
            onChange={(e) => {
              const next = e.target.value;
              if (saveError) setSaveError(null);
              onPlanContentChange?.(
                pending.requestId,
                pending.planFilePath,
                next,
                (msg) => setSaveError(msg),
              );
            }}
            spellCheck={false}
            wrap="soft"
            className={cn(
              'flex-1 resize-none overflow-y-auto px-7 py-5',
              'whitespace-pre-wrap break-words bg-transparent outline-none',
              'font-mono text-13 leading-[1.7]',
              'text-[var(--plan-edit-body)]',
            )}
            aria-label={t('newChat.planReview.toolbar.edit')}
          />
          {saveError && (
            <div
              className={cn(
                'shrink-0 border-t px-7 py-2 text-12',
                'border-[var(--plan-header-divider)]',
                'bg-[var(--plan-content-bg)] text-[var(--error-fg)]',
              )}
              role="status"
            >
              {t('newChat.planReview.saveFailed', { message: saveError })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-1 overflow-hidden">
          <div
            className={cn(
              'flex w-[180px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r px-3 py-4',
              'bg-[var(--plan-outline-bg)] border-[var(--plan-outline-border)]',
            )}
          >
            <div className="pb-1">
              <span className="text-12 font-semibold text-[var(--plan-outline-label)]">
                {t('newChat.planReview.outlineLabel')}
              </span>
            </div>
            {outline.length === 0 ? (
              <span className="px-2 py-1.5 text-12 text-[var(--plan-outline-item-text)]">
                {t('newChat.planReview.outlineEmpty')}
              </span>
            ) : (
              outline.map((entry) => {
                const isActive = activeAnchor === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => handleScrollToAnchor(entry.id)}
                    className={cn(
                      'flex items-center rounded-lg px-[8px] py-[6px] text-left',
                      'text-12',
                      'transition-colors hover:bg-[var(--plan-outline-active-bg)]',
                      isActive
                        ? 'bg-[var(--plan-outline-active-bg)] text-[var(--plan-outline-active-text)] font-medium'
                        : 'text-[var(--plan-outline-item-text)]',
                      entry.level >= 3 && 'pl-4',
                    )}
                  >
                    <span className="truncate">{entry.label}</span>
                  </button>
                );
              })
            )}
          </div>

          <div
            className={cn(
              'relative flex min-w-0 flex-1 flex-col overflow-hidden',
              'bg-[var(--plan-content-bg)]',
            )}
          >
            <div
              ref={contentRef}
              onMouseUp={syncSelection}
              onKeyUp={syncSelection}
              onScroll={handlePreviewScroll}
              className={cn(
                'flex-1 overflow-y-auto px-7 py-5',
                'bg-[var(--plan-content-bg)]',
              )}
            >
              <div ref={previewBodyRef}>
                <MarkdownRenderer
                  workingDir={workingDir}
                  content={pending.plan}
                />
              </div>
            </div>
            {selectionDraft && (
              <div
                role="region"
                aria-label={t('newChat.planReview.selectionCommentRegion')}
                data-testid="plan-selection-comment-entry"
                className={cn(
                  'absolute bottom-3 left-4 right-4 z-10 flex flex-col gap-2 rounded-lg border p-3',
                  'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
                )}
              >
                <div className="flex items-start gap-2">
                  <blockquote
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === 'Escape') e.stopPropagation();
                    }}
                    className={cn(
                      'max-h-16 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-2 text-12',
                      'border-[var(--plan-card-border)] text-[var(--plan-action-fb-text)]',
                    )}
                  >
                    {selectionDraft.quote}
                  </blockquote>
                  {!selectionDraft.commenting && (
                    <button
                      type="button"
                      onClick={handleStartAnnotation}
                      className={cn(
                        'flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-12 font-medium',
                        'bg-[var(--plan-outline-active-bg)] text-[var(--plan-outline-active-text)]',
                        'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                      )}
                    >
                      <MessageSquarePlus size={14} />
                      {t('newChat.planReview.addComment')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleDismissSelection}
                    aria-label={t('newChat.planReview.dismissSelection')}
                    className={cn(
                      'flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-lg',
                      'text-[var(--plan-toolbar-btn-icon)] transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                    )}
                  >
                    <X size={14} />
                  </button>
                </div>
                {selectionDraft.commenting && (
                  <div className="flex flex-col gap-2">
                    <textarea
                      autoFocus
                      value={newComment}
                      onChange={(e) =>
                        updateDraft((prev) => ({ ...prev, newComment: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          handleCancelNewAnnotation();
                        }
                      }}
                      placeholder={t('newChat.planReview.commentPlaceholder')}
                      aria-label={t('newChat.planReview.commentInputAria')}
                      rows={2}
                      className={cn(
                        'w-full resize-none rounded-lg border bg-transparent px-2 py-1.5 text-13 outline-none',
                        'border-[var(--plan-card-border)] focus:border-[var(--chat-input-border-focus)]',
                        'text-[var(--plan-action-fb-text)] placeholder:text-[var(--plan-action-fb-placeholder)]',
                      )}
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={handleCancelNewAnnotation}
                        className={cn(
                          'rounded-lg px-2 py-1 text-12',
                          'text-[var(--plan-action-fb-text)] transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                        )}
                      >
                        {t('newChat.planReview.cancelComment')}
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveAnnotation}
                        disabled={!newComment.trim()}
                        className={cn(
                          'rounded-lg px-2 py-1 text-12 font-medium',
                          'bg-[var(--plan-outline-active-bg)] text-[var(--plan-outline-active-text)]',
                          'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                          'disabled:cursor-not-allowed disabled:opacity-50',
                        )}
                      >
                        {t('newChat.planReview.saveComment')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {annotations.length > 0 && (
              <div
                role="region"
                aria-label={t('newChat.planReview.commentsLabel')}
                className={cn(
                  'flex max-h-[40%] shrink-0 flex-col gap-2 overflow-y-auto border-t px-4 py-3',
                  'border-[var(--plan-header-divider)] bg-[var(--plan-content-bg)]',
                )}
              >
                {annotations.map((annotation) => {
                  const isEditingAnnotation = editingAnnotationId === annotation.id;
                  return (
                    <div
                      key={annotation.id}
                      className={cn(
                        'flex flex-col gap-1.5 rounded-lg border p-2.5',
                        'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
                      )}
                    >
                      <blockquote
                        className={cn(
                          'whitespace-pre-wrap break-words border-l-2 pl-2 text-12',
                          'border-[var(--plan-card-border)] text-[var(--plan-action-fb-placeholder)]',
                        )}
                      >
                        {annotation.quote}
                      </blockquote>
                      {isEditingAnnotation ? (
                        <div className="flex flex-col gap-1.5">
                          <textarea
                            ref={editCommentRef}
                            value={editingComment}
                            onChange={(e) =>
                              updateDraft((prev) => ({ ...prev, editingComment: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                handleCancelEditAnnotation();
                              }
                            }}
                            aria-label={t('newChat.planReview.editCommentPlaceholder')}
                            placeholder={t('newChat.planReview.editCommentPlaceholder')}
                            rows={2}
                            className={cn(
                              'w-full resize-none rounded-lg border bg-transparent px-2 py-1.5 text-13 outline-none',
                              'border-[var(--plan-card-border)] focus:border-[var(--chat-input-border-focus)]',
                              'text-[var(--plan-action-fb-text)] placeholder:text-[var(--plan-action-fb-placeholder)]',
                            )}
                          />
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={handleCancelEditAnnotation}
                              className={cn(
                                'rounded-lg px-2 py-1 text-12',
                                'text-[var(--plan-action-fb-text)] transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                              )}
                            >
                              {t('newChat.planReview.cancelComment')}
                            </button>
                            <button
                              type="button"
                              onClick={handleSaveEditAnnotation}
                              disabled={!editingComment.trim()}
                              className={cn(
                                'rounded-lg px-2 py-1 text-12 font-medium',
                                'bg-[var(--plan-outline-active-bg)] text-[var(--plan-outline-active-text)]',
                                'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                                'disabled:cursor-not-allowed disabled:opacity-50',
                              )}
                            >
                              {t('newChat.planReview.saveComment')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start gap-2">
                          <p
                            className={cn(
                              'min-w-0 flex-1 whitespace-pre-wrap break-words text-13',
                              'text-[var(--plan-action-fb-text)]',
                            )}
                          >
                            {annotation.comment}
                          </p>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              aria-label={t('newChat.planReview.editComment')}
                              onClick={() => handleStartEditAnnotation(annotation)}
                              className={cn(
                                'flex h-[24px] w-[24px] items-center justify-center rounded-lg',
                                'text-[var(--plan-toolbar-btn-icon)] transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                              )}
                            >
                              <Pencil size={12} />
                            </button>
                            <button
                              type="button"
                              aria-label={t('newChat.planReview.deleteComment')}
                              onClick={() => handleDeleteAnnotation(annotation.id)}
                              className={cn(
                                'flex h-[24px] w-[24px] items-center justify-center rounded-lg',
                                'text-[var(--plan-toolbar-btn-icon)] transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
                              )}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <Tip text={label}>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className={cn(
          'flex h-[28px] w-[28px] items-center justify-center rounded-lg',
          'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
          active && 'bg-[var(--plan-toolbar-btn-hover-bg)]',
        )}
      >
        <Icon size={14} className="text-[var(--plan-toolbar-btn-icon)]" />
      </button>
    </Tip>
  );
}

