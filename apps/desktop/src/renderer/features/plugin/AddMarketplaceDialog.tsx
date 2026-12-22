import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { extractIpcError } from '@/utils/ipcError';
import type { MarketSourceSummary } from '../../../shared/pluginMarket';

import { marketplaceSourceErrorKey } from './lib/pluginMarketErrorKey';
import { MarketplaceDiscoveryNotice } from './MarketplaceDiscoveryNotice';
import { MarketplaceGuideDialog } from './MarketplaceGuideDialog';
import { MarketplaceSourcesDialog } from './MarketplaceSourcesDialog';

export interface AddMarketplaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSourcesChanged: () => void;
}

function looksLikeLocalPath(input: string): boolean {
  const trimmed = input.trim();
  return (
    trimmed.startsWith('~') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\')
  );
}

export function AddMarketplaceDialog({
  open,
  onOpenChange,
  onSourcesChanged,
}: AddMarketplaceDialogProps) {
  const { t } = useTranslation();
  const { mode, dataOwnerId } = useAuth();
  const [sources, setSources] = useState<MarketSourceSummary[] | null>(null);
  const [gitReady, setGitReady] = useState<boolean | null>(null);
  const [sourceInput, setSourceInput] = useState('');
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const [refInput, setRefInput] = useState('');
  const [sparseInput, setSparseInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [operationError, setOperationError] = useState<{
    key: string;
    detail: string | null;
  } | null>(null);
  const [addedSummary, setAddedSummary] = useState<MarketSourceSummary | null>(null);

  const GIT_DETAIL_CODES = new Set([
    'MARKET_CLONE_AUTH_FAILED',
    'MARKET_CLONE_FAILED',
    'MARKET_REF_NOT_FOUND',
  ]);
  const toOperationError = (error: unknown) => {
    const ipc = extractIpcError(error);
    return {
      key: marketplaceSourceErrorKey(error),
      detail: ipc && GIT_DETAIL_CODES.has(ipc.code) ? ipc.message : null,
    };
  };

  const loadSources = useCallback(async () => {
    try {
      const list = await window.electronAPI.pluginMarket.listSources();
      setSources(list);
    } catch {
      setSources((current) => current ?? []);
    }
  }, []);

  useEffect(() => {
    setSources(null);
    setSourcesOpen(false);
    setOperationError(null);
    setAddedSummary(null);
    if (!open) return;
    void loadSources();
  }, [mode, dataOwnerId, open, loadSources]);

  useEffect(() => {
    if (!open) return;
    setSourceInput('');
    setRefInput('');
    setSparseInput('');
    void window.electronAPI.pluginMarket
      .gitPreflight()
      .then((result) => setGitReady(result.ok))
      .catch(() => setGitReady(null));
  }, [open]);

  const sourceIsLocal = looksLikeLocalPath(sourceInput);
  const addDisabled =
    adding ||
    sourceInput.trim().length === 0 ||
    (gitReady === false && !sourceIsLocal);

  const handleAdd = useCallback(async () => {
    if (addDisabled) return;
    setAdding(true);
    setOperationError(null);
    setAddedSummary(null);
    try {
      let summary: MarketSourceSummary;
      if (sourceIsLocal) {
        const picked = await window.electronAPI.pluginMarket.pickLocalSource(sourceInput.trim());
        if (picked.canceled) return;
        summary = picked.summary;
      } else {
        const sparsePaths = sparseInput
          .split('\n')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        const ref = refInput.trim();
        summary = await window.electronAPI.pluginMarket.addSource({
          source: sourceInput.trim(),
          ...(ref ? { ref } : {}),
          ...(sparsePaths.length > 0 ? { sparsePaths } : {}),
        });
      }
      setAddedSummary(summary);
      setSourceInput('');
      setRefInput('');
      setSparseInput('');
      await loadSources();
      onSourcesChanged();
    } catch (error) {
      setOperationError(toOperationError(error));
    } finally {
      setAdding(false);
    }
  }, [
    addDisabled,
    loadSources,
    onSourcesChanged,
    refInput,
    sourceInput,
    sourceIsLocal,
    sparseInput,
    t,
  ]);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !adding && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            sourceInputRef.current?.focus({ preventScroll: true });
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            'modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[70vh] w-[calc(100%-2rem)] max-w-[440px] select-none flex-col overflow-hidden p-6',
          )}
          style={
            {
              WebkitAppRegion: 'no-drag',
            } as React.CSSProperties
          }
        >
          <Dialog.Title className="shrink-0 text-18 font-medium text-[var(--confirm-title)]">
            {t('settings.ghosts.market.sources.dialogTitle')}
          </Dialog.Title>
          <div className="-mx-1 mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1">
            <Dialog.Description className="mb-4 text-pretty text-13 leading-[1.54] text-[var(--confirm-desc)]">
              {t('settings.ghosts.market.sources.dialogDescription')}
            </Dialog.Description>

            {gitReady === false ? (
              <p className="mb-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-chip)] px-4 py-3 text-12 text-[var(--text-secondary)]">
                {t('settings.ghosts.market.sources.gitUnavailable')}
              </p>
            ) : null}

            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-12 text-[var(--text-secondary)]">
                  {t('settings.ghosts.market.sources.sourceLabel')}
                </span>
                <input
                  ref={sourceInputRef}
                  value={sourceInput}
                  onChange={(event) => setSourceInput(event.target.value)}
                  placeholder={t('settings.ghosts.market.sources.sourcePlaceholder')}
                  spellCheck={false}
                  className={cn(
                    'h-10 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4',
                    'text-13 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)]',
                    'outline-none transition-colors focus:border-[var(--focus-ring)] focus:ring-1 focus:ring-[var(--focus-ring-soft)]',
                  )}
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-12 text-[var(--text-secondary)]">
                  {t('settings.ghosts.market.sources.refLabel')}
                </span>
                <input
                  value={refInput}
                  onChange={(event) => setRefInput(event.target.value)}
                  placeholder={t('settings.ghosts.market.sources.refPlaceholder')}
                  spellCheck={false}
                  disabled={sourceIsLocal}
                  className={cn(
                    'h-10 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4',
                    'text-13 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)]',
                    'outline-none transition-colors focus:border-[var(--focus-ring)] focus:ring-1 focus:ring-[var(--focus-ring-soft)]',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                  )}
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-12 text-[var(--text-secondary)]">
                  {t('settings.ghosts.market.sources.sparseLabel')}
                </span>
                <textarea
                  value={sparseInput}
                  onChange={(event) => setSparseInput(event.target.value)}
                  placeholder={t('settings.ghosts.market.sources.sparsePlaceholder')}
                  spellCheck={false}
                  rows={2}
                  disabled={sourceIsLocal}
                  className={cn(
                    'resize-none rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5',
                    'text-13 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)]',
                    'outline-none transition-colors focus:border-[var(--focus-ring)] focus:ring-1 focus:ring-[var(--focus-ring-soft)]',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                  )}
                />
              </label>
            </div>

            <button
              type="button"
              onClick={() => setGuideOpen(true)}
              className="mt-3 cursor-pointer bg-transparent p-0 text-12 text-[var(--settings-source-link)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              {t('settings.ghosts.market.sources.learnMore')}
            </button>

            {operationError ? (
              <ErrorNotice
                role="alert"
                className="mt-3"
                message={t(operationError.key)}
                details={operationError.detail ?? undefined}
              />
            ) : null}

            {addedSummary ? (
              <div className="mt-3">
                <MarketplaceDiscoveryNotice summary={addedSummary} action="added" />
              </div>
            ) : null}

            {sources && sources.length > 0 ? (
              <button
                type="button"
                onClick={() => setSourcesOpen(true)}
                className={cn(
                  'mt-4 flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--border-default)] px-3 py-3',
                  'transition-colors hover:bg-[var(--surface-hover-soft)]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <span className="text-13 font-medium text-[var(--text-primary)]">
                  {t('settings.ghosts.market.sources.listTitle')}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-12 tabular-nums text-[var(--text-tertiary)]">
                  {sources.length}
                  <ChevronRight size={13} aria-hidden="true" />
                </span>
              </button>
            ) : null}
          </div>

          <div className="mt-4 flex shrink-0 flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              palette="confirmation"
              size="lg"
              type="button"
              disabled={adding}
              onClick={() => onOpenChange(false)}
              className="min-w-[96px]"
            >
              {t('settings.ghosts.market.sources.close')}
            </Button>
            <Button
              variant="primary"
              palette="confirmation"
              size="lg"
              loading={adding}
              type="button"
              disabled={addDisabled}
              onClick={() => void handleAdd()}
              className="min-w-[96px]"
            >
              { t('settings.ghosts.market.sources.add')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
      <MarketplaceGuideDialog open={guideOpen} onOpenChange={setGuideOpen} />
      <MarketplaceSourcesDialog
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        sources={sources ?? []}
        onChanged={() => {
          void loadSources();
          onSourcesChanged();
        }}
      />
    </Dialog.Root>
  );
}
