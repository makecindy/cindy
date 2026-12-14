import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useDialogExit } from '@/hooks/useDialogExit';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

import {
  MERMAID_EDIT_EVENT,
  type MermaidEditApplyResult,
  type MermaidEditOpenDetail,
} from './markdownMermaidLivePreview';

interface OpenState {
  source: string;
  applyEdit: (newSource: string) => MermaidEditApplyResult;
}

export function MermaidSourceEditorHost({ scopeRef }: { scopeRef: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation();
  const [state, setState] = useState<OpenState | null>(null);

  useEffect(() => {
    const scope = scopeRef.current;
    if (!scope) return;
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<MermaidEditOpenDetail>).detail;
      if (!detail) return;
      // The closest file body owns the diagram and its draft.
      ev.stopPropagation();
      setState((current) => current ?? { source: detail.source, applyEdit: detail.applyEdit });
    };
    scope.addEventListener(MERMAID_EDIT_EVENT, onOpen);
    return () => scope.removeEventListener(MERMAID_EDIT_EVENT, onOpen);
  }, [scopeRef]);

  if (state == null) return null;
  return (
    <MermaidSourceEditor
      initialSource={state.source}
      onSave={(next) => {
        const result = state.applyEdit(next);
        if (result === 'target-missing') {
          toast.error(t('ccAgent.workdirBrowse.mermaidEditor.targetMissing'));
        }
        setState(null);
      }}
      onCancel={() => setState(null)}
    />
  );
}

interface MermaidSourceEditorProps {
  initialSource: string;
  onSave: (newSource: string) => void;
  onCancel: () => void;
}

function MermaidSourceEditor({
  initialSource,
  onSave,
  onCancel,
}: MermaidSourceEditorProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initialSource);
  const dialog = useDialogExit();
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    document.body.dataset.mermaidEditorOpen = '1';
    return () => {
      delete document.body.dataset.mermaidEditorOpen;
    };
  }, []);

  const close = useCallback((commit: boolean) => {
    dialog.close(() => {
      if (commit) onSave(draft);
      else onCancel();
    });
  }, [dialog.close, draft, onSave, onCancel]);

  const dirty = draft !== initialSource;

  const onKeyDown = (ev: React.KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault();
        if (dirty) close(true);
        else close(false);
      }
  };

  return (
    <Dialog.Root open={dialog.open} onOpenChange={(open) => { if (!open) close(false); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE} />
      <Dialog.Content
        aria-describedby={undefined}
        onPointerDownOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          dialog.onOpenAutoFocus();
          event.preventDefault();
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(0, 0);
        }}
        onCloseAutoFocus={dialog.onCloseAutoFocus}
        onKeyDown={onKeyDown}
        style={WINDOW_NO_DRAG_STYLE}
        className={cn(
          'modal-panel fixed inset-0 z-modal-raised m-auto flex flex-col outline-none',
          'w-[min(880px,90vw)] h-[min(640px,80vh)]',
          'overflow-hidden',
        )}
      >
        <div
          className={cn(
            'flex items-center justify-between',
            'px-5 py-3 border-b border-[var(--border-default)]',
          )}
        >
          <Dialog.Title asChild><div className="text-14 font-medium text-[var(--text-primary)]">
            {t('ccAgent.workdirBrowse.mermaidEditor.title')}
          </div></Dialog.Title>
          <div className="text-11 text-[var(--text-tertiary)]">
            {t('ccAgent.workdirBrowse.mermaidEditor.shortcuts')}
          </div>
        </div>
        <textarea
          ref={textareaRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          className={cn(
            'flex-1 min-h-0 w-full px-5 py-4 resize-none outline-none',
            'bg-transparent text-[var(--text-primary)]',
            'font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[1.55]',
          )}
        />
        <div
          className={cn(
            'flex items-center justify-end gap-2',
            'px-5 py-3 border-t border-[var(--border-default)]',
          )}
        >
          <Button
            variant="secondary"
            size="md"
            compact
            tone="quiet"
            type="button"
            onClick={() => close(false)}
          >
            {t('ccAgent.workdirBrowse.mermaidEditor.cancel')}
          </Button>
          <Button
            variant="cta"
            size="md"
            compact
            type="button"
            disabled={!dirty}
            onClick={() => close(true)}
          >
            {t('ccAgent.workdirBrowse.mermaidEditor.save')}
          </Button>
        </div>
      </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
