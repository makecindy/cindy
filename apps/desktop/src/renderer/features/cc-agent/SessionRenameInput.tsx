import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { regenerateSessionTitleFor } from '@/lib/makerTransport';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('SessionRenameInput');

const AI_RENAME_ERROR_I18N: Record<string, string> = {
  TITLE_NO_MATERIAL: 'aiRename:noMaterial',
  TITLE_PROVIDER_UNSUPPORTED: 'aiRename:providerUnsupported',
  DEVICE_LINK_CHANNEL_NOT_ALLOWED: 'ccAgent.rename.aiRenameRemoteOutdated',
  DEVICE_LINK_VERSION_MISMATCH: 'ccAgent.rename.aiRenameRemoteOutdated',
  DEVICE_LINK_NOT_CONNECTED: 'ccAgent.rename.aiRenameRemoteOffline',
  DEVICE_LINK_DEVICE_OFFLINE: 'ccAgent.rename.aiRenameRemoteOffline',
  DEVICE_LINK_TIMEOUT: 'ccAgent.rename.aiRenameRemoteOffline',
};

function aiRenameFailureKey(err: unknown): string {
  const code = extractIpcError(err)?.code;
  return (code && AI_RENAME_ERROR_I18N[code]) || 'ccAgent.rename.aiRenameFailed';
}

export const SessionRenameEditingContext = createContext<((rowKey: string, editing: boolean) => void) | null>(null);

interface SessionRenameInputProps {
  sessionId: string;
  value: string;
  placeholder?: string;
  onValueChange: (value: string) => void;
  onCommit: (raw: string) => void;
  onCancel: () => void;
  inputClassName?: string;
  containerClassName?: string;
  activeForeground?: boolean;
  commitOnOutsideInteraction?: boolean;
  allowAiRename?: boolean;
  maxLength?: number;
}

export function SessionRenameInput({
  sessionId,
  value,
  placeholder,
  onValueChange,
  onCommit,
  onCancel,
  inputClassName,
  containerClassName,
  activeForeground = false,
  commitOnOutsideInteraction = true,
  allowAiRename = true,
  maxLength,
}: SessionRenameInputProps) {
  const { t } = useTranslation(['common', 'aiRename']);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const reportRenameEditing = useContext(SessionRenameEditingContext);
  useEffect(() => {
    const rowKey = containerRef.current?.closest<HTMLElement>('[data-sidebar-session-key]')?.dataset.sidebarSessionKey;
    if (!reportRenameEditing || !rowKey) return;
    reportRenameEditing(rowKey, true);
    return () => reportRenameEditing(rowKey, false);
  }, [reportRenameEditing]);
  const [generating, setGenerating] = useState(false);
  const [keyboardFocusVisible, setKeyboardFocusVisible] = useState(false);
  const applyingInitialFocusRef = useRef(true);
  const pointerFocusRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    const origin = document.activeElement;
    setKeyboardFocusVisible(origin instanceof HTMLElement && origin.matches(':focus-visible'));
    inputRef.current?.focus();
    inputRef.current?.select();
    applyingInitialFocusRef.current = false;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const latestRef = useRef({ value, onCommit });
  latestRef.current = { value, onCommit };
  useEffect(() => {
    if (!commitOnOutsideInteraction) return;
    const onPointerDownOutside = (e: PointerEvent) => {
      const el = containerRef.current;
      if (!el || el.contains(e.target as Node)) return;
      latestRef.current.onCommit(latestRef.current.value);
    };
    document.addEventListener('pointerdown', onPointerDownOutside, true);
    return () => document.removeEventListener('pointerdown', onPointerDownOutside, true);
  }, [commitOnOutsideInteraction]);

  const handleAiRename = async () => {
    if (generating) return;
    setGenerating(true);
    try {
      const { title } = await regenerateSessionTitleFor(sessionId);
      if (!mountedRef.current) return;
      const trimmed = title?.trim();
      if (trimmed) {
        onValueChange(trimmed);
        requestAnimationFrame(() => {
          if (!mountedRef.current) return;
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else {
        toast.warning(t('ccAgent.rename.aiRenameFailed'));
      }
    } catch (err) {
      log.warn('regenerate title failed', err);
      if (!mountedRef.current) return;
      toast.warning(t(aiRenameFailureKey(err)));
    }
    setGenerating(false);
  };

  return (
    <div
      ref={containerRef}
      className={cn('relative flex items-center', containerClassName)}
      onBlur={(e) => {
        if (!commitOnOutsideInteraction || e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        onCommit(value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <input
        ref={inputRef}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(e) => onValueChange(e.target.value)}
        onFocus={() => {
          if (applyingInitialFocusRef.current) return;
          setKeyboardFocusVisible(!pointerFocusRef.current);
        }}
        onBlur={() => {
          pointerFocusRef.current = false;
          setKeyboardFocusVisible(false);
        }}
        onPointerDown={() => {
          pointerFocusRef.current = true;
          setKeyboardFocusVisible(false);
        }}
        onPointerUp={() => {
          pointerFocusRef.current = false;
        }}
        onPointerCancel={() => {
          pointerFocusRef.current = false;
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onCommit(value);
          }
          if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
            e.preventDefault();
            onCancel();
          }
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className={cn(
          'w-full min-w-0 rounded-full border bg-transparent px-1.5 outline-none',
          allowAiRename && 'pr-7',
          'placeholder:text-[var(--text-placeholder)]',
          activeForeground
            ? 'border-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_28%,transparent)]'
            : 'border-[var(--border-default)]',
          keyboardFocusVisible && 'ring-2 ring-[var(--focus-ring-soft)]',
          inputClassName,
          activeForeground && 'text-sidebar-item-active-foreground',
        )}
      />
      {allowAiRename && (
        <button
          type="button"
          aria-label={t('ccAgent.rename.aiRename')}
          title={t('ccAgent.rename.aiRename')}
          aria-disabled={generating}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onPointerDown={(e) => {
            setKeyboardFocusVisible(false);
            e.stopPropagation();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void handleAiRename();
          }}
          className={cn(
            'absolute right-[3px] flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
            'transition-colors',
            activeForeground
              ? 'text-sidebar-item-active-foreground hover:text-sidebar-item-active-foreground hover:bg-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
              : 'text-[var(--cmd-palette-item-meta)] hover:bg-titlebar-button-hover hover:text-foreground',
            'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
          )}
        >
          {generating ? <Spinner size={13} /> : <Sparkles size={13} />}
        </button>
      )}
    </div>
  );
}
