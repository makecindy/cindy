import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useTranslation } from 'react-i18next';

import {
  ConfirmDialog,
  type ConfirmDialogCheckboxItem,
  type ConfirmDialogProps,
} from '@/components/ui/confirm-dialog';
import { BlockingPromptActiveContext } from '@/components/ui/blocking-prompt-hold';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

export interface ConfirmOptions {
  title: string;
  subject?: ConfirmDialogProps['subject'];
  description?: string;
  textClassName?: string;
  content?: ReactNode;
  maxWidth?: number;
  confirmText?: string;
  cancelText?: string;
  confirmVariant?: 'default' | 'destructive';
  cancelVariant?: ConfirmDialogProps['cancelVariant'];
  cancelAlign?: ConfirmDialogProps['cancelAlign'];
  confirmIcon?: ReactNode;
  describeContent?: boolean;
  showCancel?: boolean;
  dontShowAgainKey?: string;
  dontShowAgainLabel?: string;
  autoFocusConfirm?: boolean;
  requireTypedConfirmation?: {
    expected: string;
    label: ReactNode;
    placeholder?: string;
  };
  contentSelectable?: boolean;
  layer?: 'modal' | 'modal-nested';
  blocking?: boolean;
}

const DONT_SHOW_AGAIN_PREFIX = 'confirm-dialog.skip:';

function isSkipped(key: string): boolean {
  try {
    return localStorage.getItem(DONT_SHOW_AGAIN_PREFIX + key) === '1';
  } catch {
    return false;
  }
}

function markSkipped(key: string): void {
  try {
    localStorage.setItem(DONT_SHOW_AGAIN_PREFIX + key, '1');
  } catch {
  }
}

export type ConfirmThreeResult = 'confirm' | 'tertiary' | 'cancel';

export interface ConfirmThreeOptions extends ConfirmOptions {
  tertiaryText: string;
}

export interface ConfirmWithCheckboxOptions extends Omit<ConfirmOptions, 'dontShowAgainKey' | 'dontShowAgainLabel'> {
  checkboxLabel: string;
  checkboxDefaultChecked?: boolean;
  checkedOverrides?: ConfirmDialogProps['checkedOverrides'];
}

export interface ConfirmWithCheckboxesOptions
  extends Omit<ConfirmOptions, 'dontShowAgainKey' | 'dontShowAgainLabel'> {
  checkboxes: readonly ConfirmDialogCheckboxItem[];
  resolveCheckedOverrides?: ConfirmDialogProps['resolveCheckedOverrides'];
}

interface ConfirmDialogContextValue {
  confirm: (options: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>;
  confirmThree: (options: ConfirmThreeOptions, signal?: AbortSignal) => Promise<ConfirmThreeResult>;
  confirmWithCheckbox: (options: ConfirmWithCheckboxOptions) => Promise<{ ok: boolean; checked: boolean }>;
  confirmWithCheckboxes: (
    options: ConfirmWithCheckboxesOptions,
  ) => Promise<{ ok: boolean; checkedIds: string[] }>;
}

interface QueueItem {
  options: ConfirmOptions & {
    tertiaryText?: string;
    checkboxLabel?: string;
    checkboxDefaultChecked?: boolean;
    checkedOverrides?: ConfirmDialogProps['checkedOverrides'];
    checkboxes?: readonly ConfirmDialogCheckboxItem[];
    resolveCheckedOverrides?: ConfirmDialogProps['resolveCheckedOverrides'];
  };
  resolve: (value: ConfirmThreeResult, dontShowAgain?: boolean, checkedIds?: string[]) => void;
}

const ConfirmDialogContext = createContext<ConfirmDialogContextValue | null>(null);

function clearStaleSkipsOnce(): void {
  const SENTINEL = 'confirm-dialog.cleanup.v1';
  try {
    if (localStorage.getItem(SENTINEL) === '1') return;
    localStorage.removeItem(DONT_SHOW_AGAIN_PREFIX + 'doc.markdown.save-confirm');
    localStorage.setItem(SENTINEL, '1');
  } catch {
  }
}

interface ConfirmSlot {
  currentItem: QueueItem | null;
  open: boolean;
  enqueue: (item: QueueItem) => void;
  abort: (item: QueueItem) => void;
  handleConfirm: (opts?: { dontShowAgain?: boolean; checkedIds?: string[] }) => void;
  handleTertiary: () => void;
  handleOpenChange: (value: boolean) => void;
  returnFocusTarget: () => HTMLElement | null;
  isActive: () => boolean;
  resume: () => void;
}

interface ConfirmSlotHooks {
  isPaused?: () => boolean;
  onIdle?: () => void;
}

function useConfirmSlot(hooks: ConfirmSlotHooks = {}): ConfirmSlot {
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;
  const queueRef = useRef<QueueItem[]>([]);
  const currentItemRef = useRef<QueueItem | null>(null);
  const [currentItem, setCurrentItem] = useState<QueueItem | null>(null);
  const [open, setOpen] = useState(false);
  const isShowingRef = useRef(false);
  const resolvedRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const processNext = useCallback(() => {
    if (hooksRef.current.isPaused?.()) return;
    const next = queueRef.current.shift();
    if (next) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      currentItemRef.current = next;
      setCurrentItem(next);
      setOpen(true);
      isShowingRef.current = true;
      resolvedRef.current = false;
    }
  }, []);

  const enqueue = useCallback(
    (item: QueueItem) => {
      queueRef.current.push(item);
      if (!isShowingRef.current) {
        processNext();
      }
    },
    [processNext],
  );

  const abort = useCallback((item: QueueItem) => {
    const queuedIndex = queueRef.current.indexOf(item);
    if (queuedIndex >= 0) {
      queueRef.current.splice(queuedIndex, 1);
      item.resolve('cancel');
      return;
    }
    if (currentItemRef.current === item && !resolvedRef.current) {
      resolvedRef.current = true;
      item.resolve('cancel');
      setOpen(false);
    }
  }, []);

  const handleConfirm = useCallback(
    (opts?: { dontShowAgain?: boolean; checkedIds?: string[] }) => {
      if (!resolvedRef.current) {
        resolvedRef.current = true;
        currentItem?.resolve('confirm', opts?.dontShowAgain, opts?.checkedIds);
        setOpen(false);
      }
    },
    [currentItem],
  );

  const handleTertiary = useCallback(() => {
    if (!resolvedRef.current) {
      resolvedRef.current = true;
      currentItem?.resolve('tertiary');
      setOpen(false);
    }
  }, [currentItem]);

  const handleOpenChange = useCallback(
    (value: boolean) => {
      if (!value) {
        if (!resolvedRef.current) {
          resolvedRef.current = true;
          currentItem?.resolve('cancel');
        }
        setOpen(false);
      }
    },
    [currentItem],
  );

  useEffect(() => {
    if (!open && currentItem !== null) {
      const timer = setTimeout(() => {
        isShowingRef.current = false;
        currentItemRef.current = null;
        setCurrentItem(null);
        processNext();
        if (!isShowingRef.current) hooksRef.current.onIdle?.();
      }, 200);
      return () => clearTimeout(timer);
    }
  }, [open, currentItem, processNext]);

  const returnFocusTarget = useCallback(() => returnFocusRef.current, []);
  const isActive = useCallback(() => isShowingRef.current || queueRef.current.length > 0, []);
  const resume = useCallback(() => {
    if (!isShowingRef.current) processNext();
  }, [processNext]);

  return {
    currentItem, open, enqueue, abort, handleConfirm, handleTertiary, handleOpenChange,
    returnFocusTarget, isActive, resume,
  };
}

export function ConfirmDialogProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const cleanupOnceRef = useRef(false);
  if (!cleanupOnceRef.current) {
    cleanupOnceRef.current = true;
    clearStaleSkipsOnce();
  }
  const blockingSlotRef = useRef<ConfirmSlot | null>(null);
  const regularSlotRef = useRef<ConfirmSlot | null>(null);
  const regular = useConfirmSlot({ isPaused: () => blockingSlotRef.current?.isActive() ?? false });
  const blocking = useConfirmSlot({ onIdle: () => regularSlotRef.current?.resume() });
  regularSlotRef.current = regular;
  blockingSlotRef.current = blocking;
  const { enqueue: enqueueRegular, abort: abortRegular } = regular;
  const { enqueue: enqueueBlocking, abort: abortBlocking } = blocking;

  const enqueue = useCallback(
    (item: QueueItem) => (item.options.blocking ? enqueueBlocking : enqueueRegular)(item),
    [enqueueBlocking, enqueueRegular],
  );

  const confirm = useCallback(
    (options: ConfirmOptions, signal?: AbortSignal): Promise<boolean> => {
      if (signal?.aborted) return Promise.resolve(false);
      if (options.dontShowAgainKey && isSkipped(options.dontShowAgainKey)) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const item: QueueItem = {
          options,
          resolve: (r, dontShowAgain) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', abort);
            if (r === 'confirm' && dontShowAgain && options.dontShowAgainKey) {
              markSkipped(options.dontShowAgainKey);
            }
            resolve(r === 'confirm');
          },
        };
        const abort = () => (options.blocking ? abortBlocking : abortRegular)(item);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          item.resolve('cancel');
          return;
        }
        enqueue(item);
      });
    },
    [abortBlocking, abortRegular, enqueue],
  );

  const confirmThree = useCallback(
    (options: ConfirmThreeOptions, signal?: AbortSignal): Promise<ConfirmThreeResult> => {
      if (signal?.aborted) return Promise.resolve('cancel');
      return new Promise<ConfirmThreeResult>((resolve) => {
        let settled = false;
        const item: QueueItem = {
          options,
          resolve: (r) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', abort);
            resolve(r);
          },
        };
        const abort = () => (options.blocking ? abortBlocking : abortRegular)(item);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          item.resolve('cancel');
          return;
        }
        enqueue(item);
      });
    },
    [abortBlocking, abortRegular, enqueue],
  );

  const confirmWithCheckbox = useCallback(
    (options: ConfirmWithCheckboxOptions): Promise<{ ok: boolean; checked: boolean }> => {
      return new Promise((resolve) => {
        enqueue({
          options,
          resolve: (r, checked) => resolve({ ok: r === 'confirm', checked: Boolean(checked) }),
        });
      });
    },
    [enqueue],
  );

  const confirmWithCheckboxes = useCallback(
    (options: ConfirmWithCheckboxesOptions): Promise<{ ok: boolean; checkedIds: string[] }> => {
      return new Promise((resolve) => {
        enqueue({
          options,
          resolve: (r, _dontShowAgain, checkedIds) =>
            resolve({ ok: r === 'confirm', checkedIds: r === 'confirm' ? (checkedIds ?? []) : [] }),
        });
      });
    },
    [enqueue],
  );

  const renderSlot = (slot: ConfirmSlot, zIndex: number, restoreFocus: boolean) => {
    const { currentItem } = slot;
    if (!currentItem) return null;
    return (
      <ConfirmDialog
        open={slot.open}
        onOpenChange={slot.handleOpenChange}
        zIndex={zIndex}
        restoreFocusTarget={restoreFocus ? slot.returnFocusTarget : undefined}
        title={currentItem.options.title}
        subject={currentItem.options.subject}
        description={currentItem.options.description}
        textClassName={currentItem.options.textClassName}
        content={currentItem.options.content}
        maxWidth={currentItem.options.maxWidth}
        confirmText={currentItem.options.confirmText}
        cancelText={currentItem.options.cancelText}
        confirmVariant={currentItem.options.confirmVariant}
        cancelVariant={currentItem.options.cancelVariant}
        cancelAlign={currentItem.options.cancelAlign}
        confirmIcon={currentItem.options.confirmIcon}
        describeContent={currentItem.options.describeContent}
        showCancel={currentItem.options.showCancel}
        tertiaryText={currentItem.options.tertiaryText}
        autoFocusConfirm={
          currentItem.options.autoFocusConfirm ??
          (currentItem.options.blocking && currentItem.options.showCancel === false)
        }
        requireTypedConfirmation={currentItem.options.requireTypedConfirmation}
        contentSelectable={currentItem.options.contentSelectable}
        dontShowAgainLabel={
          currentItem.options.dontShowAgainKey
            ? currentItem.options.dontShowAgainLabel ?? t('commonUi.confirmDialog.dontShowAgain')
            : currentItem.options.checkboxLabel
        }
        checkboxDefaultChecked={currentItem.options.checkboxDefaultChecked}
        checkedOverrides={currentItem.options.checkedOverrides}
        checkboxes={currentItem.options.checkboxes}
        resolveCheckedOverrides={currentItem.options.resolveCheckedOverrides}
        onConfirm={slot.handleConfirm}
        onTertiary={slot.handleTertiary}
      />
    );
  };

  const contextValue = useMemo(
    () => ({ confirm, confirmThree, confirmWithCheckbox, confirmWithCheckboxes }),
    [confirm, confirmThree, confirmWithCheckbox, confirmWithCheckboxes],
  );

  return (
    <ConfirmDialogContext.Provider value={contextValue}>
      <BlockingPromptActiveContext.Provider value={blocking.currentItem !== null}>
        {children}
      </BlockingPromptActiveContext.Provider>
      {renderSlot(regular, Z_INDEX_LAYERS[regular.currentItem?.options.layer ?? 'modal'], false)}
      {renderSlot(blocking, Z_INDEX_LAYERS['modal-blocking'], true)}
    </ConfirmDialogContext.Provider>
  );
}

export function useConfirmDialog(): ConfirmDialogContextValue {
  const context = useContext(ConfirmDialogContext);
  if (!context) {
    throw new Error('useConfirmDialog must be used within ConfirmDialogProvider');
  }
  return context;
}

export function useOptionalConfirmDialog(): ConfirmDialogContextValue | null {
  return useContext(ConfirmDialogContext);
}
