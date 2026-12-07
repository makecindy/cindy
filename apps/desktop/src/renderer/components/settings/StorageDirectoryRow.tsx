import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Copy, Folder, Info, MoreHorizontal, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SettingsRow } from '@/components/ui/settings-rows';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { dialogueDirectoryDisplayParts } from './dialogueDirectoryDisplay';

export interface DirectorySettingApi<TState> {
  get(): Promise<TState>;
  choose(): Promise<TState>;
  reset(): Promise<TState>;
}

/**
 * Shared owner-scoped state machine for Storage location rows:
 * - Drops previous account's state and late responses across sign-out / account switches.
 * - Serializes choose/reset against stale initial reads via a monotonic revision counter.
 * - Guards choose/reset against double-click re-entrancy via a ref lock.
 */
export function useOwnerScopedDirectory<TState>(
  api: DirectorySettingApi<TState> | undefined,
  onError: (error: unknown) => void,
) {
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const [loaded, setLoaded] = useState<{ generation: number; value: TState } | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const state = loaded?.generation === ownerGeneration ? loaded.value : null;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const request = ++revision.current;
    void api
      .get()
      .then((value) => {
        if (active && request === revision.current) {
          setLoaded({ generation: ownerGeneration, value });
        }
      })
      .catch((error) => {
        if (active) onErrorRef.current(error);
      });
    return () => {
      active = false;
      revision.current += 1;
    };
  }, [api, ownerGeneration]);

  const update = async (action: 'choose' | 'reset') => {
    if (!api || pending.current) return;
    pending.current = true;
    const request = ++revision.current;
    const generation = ownerGeneration;
    setBusy(true);
    try {
      const value = await api[action]();
      if (request === revision.current) {
        setLoaded({ generation, value });
      }
    } catch (error) {
      onErrorRef.current(error);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return { state, busy, update };
}

export type StorageDirectoryPathDisplay =
  | { mode: 'breadcrumb'; directory: string; details: string }
  | { mode: 'plain'; path: string }
  | { mode: 'unset'; label: string }
  | null;

export interface StorageDirectoryRowProps {
  id?: string;
  controlProps?: Record<string, string | undefined>;
  title: string;
  description?: string;
  badge?: { label: string; warning?: boolean } | null;
  pathDisplay: StorageDirectoryPathDisplay;
  busy: boolean;
  canReset: boolean;
  resetLabel: string;
  onReset: () => void;
  onOpen?: () => void;
  openLabel?: string;
  openDisabled?: boolean;
  chooseLabel: string;
  onChoose: () => void;
}

/**
 * Single-source grouped row primitive for Settings -> Storage -> Storage locations.
 * Enforces unified Badge, monospace path/popover, Info tooltip, and compact action weights.
 */
export function StorageDirectoryRow({
  id,
  controlProps,
  title,
  description,
  badge,
  pathDisplay,
  busy,
  canReset,
  resetLabel,
  onReset,
  onOpen,
  openLabel,
  openDisabled = false,
  chooseLabel,
  onChoose,
}: StorageDirectoryRowProps) {
  const { t } = useTranslation();

  const copyPath = async (directory: string) => {
    try {
      await navigator.clipboard.writeText(directory);
      toast.success(t('settings.about.storage.dialogueDirectoryCopied'));
    } catch {
      toast.error(t('settings.about.storage.dialogueDirectoryCopyFailed'));
    }
  };

  const renderHint = () => {
    if (!pathDisplay) return undefined;
    if (pathDisplay.mode === 'unset') {
      return <span className="text-12 text-[var(--text-tertiary)]">{pathDisplay.label}</span>;
    }
    if (pathDisplay.mode === 'plain') {
      return (
        <span className="flex min-w-0 items-center gap-1.5 font-mono text-12" title={pathDisplay.path}>
          <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          <span className="min-w-0 select-text truncate">{pathDisplay.path}</span>
        </span>
      );
    }
    return (
      <span className="flex min-w-0 items-center gap-1.5 font-mono text-12">
        <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
        {dialogueDirectoryDisplayParts(pathDisplay.directory, window.electronAPI.platform).map(
          (part, index) => (
            <span key={index} className="flex min-w-0 items-center gap-1">
              {index > 0 && (
                <ChevronRight size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              )}
              <span className="max-w-[180px] truncate">{part}</span>
            </span>
          ),
        )}
        <Popover>
          <PopoverTrigger asChild>
            <Tip text={t('settings.about.storage.dialogueDirectoryFullPath')}>
              <Button
                data-settings-search-action="Inspect the full storage directory path"
                {...controlProps}
                variant="secondary"
                tone="quiet"
                size="xs"
                compact
                className="w-6 px-0"
                aria-label={t('settings.about.storage.dialogueDirectoryFullPath')}
              >
                <MoreHorizontal size={14} aria-hidden />
              </Button>
            </Tip>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-[340px] max-w-[calc(100vw-32px)] rounded-xl border-[var(--border-default)] bg-[var(--surface-elevated)] p-4 text-[var(--text-primary)] shadow-none"
          >
            <p className="mb-2 text-12 text-[var(--text-secondary)]">
              {t('settings.about.storage.dialogueDirectoryFullPath')}
            </p>
            <p className="select-text break-all font-mono text-12 leading-relaxed">
              {pathDisplay.directory}
            </p>
            <p className="mt-2 text-12 leading-relaxed text-[var(--text-secondary)]">
              {pathDisplay.details}
            </p>
            <Button
              data-settings-search-action="Copy the storage directory path to the clipboard"
              {...controlProps}
              variant="secondary"
              size="sm"
              compact
              className="mt-3 gap-1.5"
              onClick={() => void copyPath(pathDisplay.directory)}
            >
              <Copy size={13} aria-hidden />
              {t('settings.about.storage.dialogueDirectoryCopy')}
            </Button>
          </PopoverContent>
        </Popover>
      </span>
    );
  };

  return (
    <SettingsRow
      id={id}
      wrap
      title={
        <span className="inline-flex items-center gap-1.5">
          <span role="heading" aria-level={3}>
            {title}
          </span>
          {description && (
            <Tip text={description}>
              <span
                tabIndex={0}
                className="inline-flex items-center rounded-full text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                aria-label={description}
              >
                <Info size={13} aria-hidden />
              </span>
            </Tip>
          )}
        </span>
      }
      tag={
        badge && (
          <Badge className={cn(badge.warning && 'text-[var(--warning-fg)]')}>{badge.label}</Badge>
        )
      }
      hint={renderHint()}
      trailing={
        <div className="flex shrink-0 items-center gap-1.5">
          {canReset && (
            <Tip text={resetLabel}>
              <Button
                data-settings-search-action="Reset the storage directory to its default"
                {...controlProps}
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                className="w-7 px-0"
                disabled={busy}
                aria-label={resetLabel}
                onClick={onReset}
              >
                <RotateCcw size={14} aria-hidden />
              </Button>
            </Tip>
          )}
          {onOpen && openLabel && (
            <Tip text={openLabel}>
              <Button
                data-settings-search-action="Open the storage directory in the file manager"
                {...controlProps}
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                className="w-7 px-0"
                disabled={busy || openDisabled}
                aria-label={openLabel}
                onClick={onOpen}
              >
                <Folder size={14} aria-hidden />
              </Button>
            </Tip>
          )}
          <Button
            data-settings-search-action="Choose a custom storage directory"
            {...controlProps}
            variant="secondary"
            size="sm"
            compact
            disabled={busy}
            onClick={onChoose}
          >
            {chooseLabel}
          </Button>
        </div>
      }
    />
  );
}
