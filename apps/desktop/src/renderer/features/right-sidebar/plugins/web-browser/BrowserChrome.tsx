import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Ellipsis,
  ExternalLink,
  Link as LinkIcon,
  Lock,
  MessageSquarePlus,
  RotateCw,
  Unlock,
  X as XIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { cn } from '@/lib/utils';

import { BookmarkMenu, BookmarkStar } from './BrowserBookmarks';
import { bookmarkUrl, useBrowserBookmarks } from './useBrowserBookmarks';
import { parseOmnibox } from './lib/parseOmnibox';

export interface BrowserChromeProps {
  visible?: boolean;
  url: string;
  title?: string;
  favicon?: string | null;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onNavigate: (url: string) => void;
  onReload: () => void;
  onStop: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onCaptureScreenshot: () => void;
  commentActive: boolean;
  onToggleComment: () => void;
  commentSupported?: boolean;
  canOpenInSystemBrowser: boolean;
  onOpenInSystemBrowser: () => void;
  onCopyLink: () => void;
  onOverlayOpenChange?: (open: boolean) => void;
  onRestorePageFocus?: () => void;
}

export interface BrowserChromeHandle {
  focusUrlBar: () => void;
  focusAddressButton: () => void;
}

export const BrowserChrome = forwardRef<BrowserChromeHandle, BrowserChromeProps>(
  function BrowserChrome(
    {
      visible = true,
      url,
      title = '',
      favicon = null,
      isLoading,
      canGoBack,
      canGoForward,
      onNavigate,
      onReload,
      onStop,
      onGoBack,
      onGoForward,
      onCaptureScreenshot,
      commentActive,
      onToggleComment,
      commentSupported = true,
      canOpenInSystemBrowser,
      onOpenInSystemBrowser,
      onCopyLink,
      onOverlayOpenChange,
      onRestorePageFocus,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const bookmarks = useBrowserBookmarks();
    const [editingBookmark, setEditingBookmark] = useState<string | null>(null);
    const [moreMenuOpen, setMoreMenuOpen] = useState(false);
    const moreMenuHiddenCloseRef = useRef(false);
    const moreMenuPointerFocusRef = useRef<HTMLElement | null>(null);
    const [editing, setEditing] = useState(false);
    const [editingValue, setEditingValue] = useState('');
    const inputRef = useRef<HTMLInputElement | null>(null);
    const addressButtonRef = useRef<HTMLButtonElement>(null);
    const suppressNextBlurSubmitRef = useRef(false);

    useLayoutEffect(() => {
      if (editing && visible) {
        const frame = requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
        return () => cancelAnimationFrame(frame);
      }
    }, [editing, visible]);

    const beginEdit = useCallback(() => {
      suppressNextBlurSubmitRef.current = false;
      setEditingValue(url);
      setEditing(true);
    }, [url]);
    const exitEdit = useCallback(() => setEditing(false), []);

    useImperativeHandle(
      ref,
      () => ({
        focusUrlBar: beginEdit,
        focusAddressButton: () => addressButtonRef.current?.focus({ preventScroll: true }),
      }),
      [beginEdit],
    );

    const submitValue = useCallback(
      (value: string, options?: { ctrlEnter?: boolean }) => {
        const next = parseOmnibox(value, options);
        onNavigate(next);
        setEditing(false);
      },
      [onNavigate],
    );

    const ignoreNextBlurSubmit = useCallback(() => {
      suppressNextBlurSubmitRef.current = true;
    }, []);

    const cancelEdit = useCallback(() => {
      ignoreNextBlurSubmit();
      exitEdit();
    }, [ignoreNextBlurSubmit, exitEdit]);

    const handleMoreMenuOpenChange = useCallback((open: boolean) => {
      if (open) {
        moreMenuHiddenCloseRef.current = false;
        cancelEdit();
      }
      setMoreMenuOpen(open);
    }, [cancelEdit]);

    useLayoutEffect(() => {
      if (!visible) {
        moreMenuHiddenCloseRef.current = true;
        handleMoreMenuOpenChange(false);
        cancelEdit();
      }
    }, [visible, handleMoreMenuOpenChange, cancelEdit]);

    const handleBlur = useCallback(
      (e: React.FocusEvent<HTMLInputElement>) => {
        if (!visible || suppressNextBlurSubmitRef.current) {
          suppressNextBlurSubmitRef.current = false;
          return;
        }
        if (e.relatedTarget?.closest('[data-cancel-address-edit]')) {
          exitEdit();
          return;
        }
        submitValue(e.currentTarget.value);
      },
      [exitEdit, submitValue, visible],
    );

    const handleKey = useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          ignoreNextBlurSubmit();
          const value = e.currentTarget.value;
          if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
            submitValue(value, { ctrlEnter: true });
          } else {
            submitValue(value);
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelEdit();
        }
      },
      [cancelEdit, ignoreNextBlurSubmit, submitValue],
    );

    const currentUrl = bookmarkUrl(url);
    const bookmarkOpen = editingBookmark !== null && editingBookmark === currentUrl &&
      visible && !editing && bookmarks.entries.some((entry) => entry.url === currentUrl);
    useLayoutEffect(() => {
      if (!bookmarkOpen) setEditingBookmark(null);
      onOverlayOpenChange?.(moreMenuOpen || bookmarkOpen);
    }, [bookmarkOpen, moreMenuOpen, onOverlayOpenChange]);

    const displayValue = url && url !== 'about:blank' ? url : t('rightSidebar.browser.newTab');

    const isSecure = url.startsWith('https://');

    const hasValidLink = Boolean(url) && url !== 'about:blank';

    const backShortcut = useAppShortcutDisplay('browser-back');
    const forwardShortcut = useAppShortcutDisplay('browser-forward');
    const reloadShortcut = useAppShortcutDisplay('browser-reload');
    const commentShortcut = useAppShortcutDisplay('browser-toggle-comment');
    const focusUrlShortcut = useAppShortcutDisplay('browser-focus-url');

    return (
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-[var(--border-default)] bg-content-area px-2">
        <ChromeIconButton
          visible={visible}
          icon={ArrowLeft}
          disabled={!canGoBack}
          onClick={onGoBack}
          tooltip={t('rightSidebar.browser.goBack')}
          tooltipShortcut={backShortcut}
          disabledTooltip={t('rightSidebar.browser.goBackUnavailable')}
        />
        <ChromeIconButton
          visible={visible}
          icon={ArrowRight}
          disabled={!canGoForward}
          onClick={onGoForward}
          tooltip={t('rightSidebar.browser.goForward')}
          tooltipShortcut={forwardShortcut}
          disabledTooltip={t('rightSidebar.browser.goForwardUnavailable')}
        />
        <ChromeIconButton
          visible={visible}
          icon={RotateCw}
          reducedMotionIcon={isLoading ? XIcon : undefined}
          spinning={isLoading}
          onClick={isLoading ? onStop : onReload}
          tooltip={isLoading ? t('rightSidebar.browser.stop') : t('rightSidebar.browser.reload')}
          tooltipShortcut={isLoading ? undefined : reloadShortcut}
        />

        <div
          className={cn(
            'mx-1 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-full border',
            'bg-[var(--surface-elevated)] px-2.5',
            editing
              ? 'border-[var(--focus-ring)] ring-1 ring-[var(--focus-ring-soft)]'
              : 'border-[var(--border-default)]',
          )}
        >
          {isSecure ? (
            <Lock size={11} strokeWidth={2} className="shrink-0 text-[var(--text-tertiary)]" />
          ) : (
            <Unlock size={11} strokeWidth={2} className="shrink-0 text-[var(--text-tertiary)]" />
          )}
          {editing ? (
            <input
              ref={inputRef}
              type="text"
              value={editingValue}
              onChange={(e) => setEditingValue(e.target.value)}
              onKeyDown={handleKey}
              onBlur={handleBlur}
              placeholder={t('rightSidebar.browser.urlPlaceholder')}
              className={cn(
                'min-w-0 flex-1 bg-transparent text-12 leading-none text-[var(--text-primary)]',
                'placeholder:text-[var(--text-placeholder)] outline-none',
              )}
            />
          ) : (
            <Tip
              text={hasValidLink ? url : t('settings.shortcuts.items.browser-focus-url.label')}
              shortcut={focusUrlShortcut}
              mono={hasValidLink}
              side="bottom"
              disabled={!visible}
            >
              <button
                type="button"
                ref={addressButtonRef}
                onClick={beginEdit}
                className="min-w-0 flex-1 truncate text-left text-12 leading-none text-[var(--text-primary)]"
              >
                {displayValue}
              </button>
            </Tip>
          )}
          {!editing && (
            <BookmarkStar page={{ url, title, favicon }} bookmarks={bookmarks}
              visible={visible} open={bookmarkOpen} onOpenChange={(open) => setEditingBookmark(open ? currentUrl : null)} />
          )}
        </div>
        <ChromeIconButton
          visible={visible}
          icon={Camera}
          onClick={onCaptureScreenshot}
          tooltip={t('rightSidebar.browser.screenshot')}
        />
        {commentSupported && (
          <ChromeIconButton
            visible={visible}
            icon={MessageSquarePlus}
            active={commentActive}
            onClick={(event) => {
              if (editing) cancelEdit();
              event.currentTarget.focus({ preventScroll: true });
              onToggleComment();
            }}
            tooltipShortcut={commentShortcut}
            tooltip={
              commentActive
                ? t('rightSidebar.browser.exitCommentMode')
                : t('rightSidebar.browser.comment')
            }
          />
        )}
        <DropdownMenu open={visible && moreMenuOpen} onOpenChange={handleMoreMenuOpenChange}>
          <DropdownMenuTrigger asChild>
            <Tip text={t('rightSidebar.browser.moreTools')} side="bottom" disabled={!visible}>
              <button
                type="button"
                aria-label={t('rightSidebar.browser.moreTools')}
                onPointerDown={(event) => {
                  if (event.button === 0 && !event.ctrlKey && !moreMenuOpen) {
                    const focused = document.activeElement;
                    moreMenuPointerFocusRef.current = focused instanceof HTMLElement ? focused : null;
                  }
                }}
                onKeyDown={() => {
                  moreMenuPointerFocusRef.current = null;
                }}
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-lg transition-colors',
                  'text-sidebar-action-icon hover:bg-sidebar-item-active hover:text-sidebar-item-active-foreground',
                  'data-[state=open]:bg-sidebar-item-active data-[state=open]:text-sidebar-item-active-foreground',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <Ellipsis size={14} strokeWidth={2} />
              </button>
            </Tip>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[9rem]"
            onInteractOutside={() => {
              moreMenuPointerFocusRef.current = null;
            }}
            onCloseAutoFocus={(event) => {
              const previousFocus = moreMenuPointerFocusRef.current;
              moreMenuPointerFocusRef.current = null;
              if (!visible || moreMenuHiddenCloseRef.current) {
                event.preventDefault();
              } else if (previousFocus?.isConnected) {
                event.preventDefault();
                if (previousFocus === document.body && onRestorePageFocus) {
                  onRestorePageFocus();
                } else {
                  previousFocus.focus({ preventScroll: true });
                }
              }
            }}
          >
            <BookmarkMenu bookmarks={bookmarks} onNavigate={onNavigate} />
            <DropdownMenuItem
              disabled={!hasValidLink || !canOpenInSystemBrowser}
              onSelect={onOpenInSystemBrowser}
            >
              <ExternalLink size={14} strokeWidth={2} className="mr-2 shrink-0" />
              {t('rightSidebar.browser.openInSystemBrowser')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!hasValidLink} onSelect={onCopyLink}>
              <LinkIcon size={14} strokeWidth={2} className="mr-2 shrink-0" />
              {t('rightSidebar.browser.copyLink')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  },
);

function ChromeIconButton({
  visible,
  icon: Icon,
  reducedMotionIcon: ReducedMotionIcon,
  size = 14,
  inlinePill = false,
  disabled = false,
  active = false,
  spinning = false,
  onClick,
  tooltip,
  tooltipShortcut,
  disabledTooltip,
}: {
  visible: boolean;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  reducedMotionIcon?: React.ComponentType<{
    size?: number;
    strokeWidth?: number;
    className?: string;
  }>;
  size?: number;
  inlinePill?: boolean;
  disabled?: boolean;
  active?: boolean;
  spinning?: boolean;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
  tooltip: string;
  tooltipShortcut?: string;
  disabledTooltip?: string;
}) {
  const accessibleLabel = disabled ? (disabledTooltip ?? tooltip) : tooltip;
  const effectiveShortcut = disabled ? undefined : tooltipShortcut;
  const button = (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      onMouseDown={(event) => event.preventDefault()}
      aria-label={accessibleLabel}
      aria-hidden={disabled ? true : undefined}
      aria-busy={spinning || undefined}
      className={cn(
        'flex shrink-0 items-center justify-center rounded-lg transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        inlinePill ? 'size-[18px]' : 'size-6',
        disabled
          ? 'text-[var(--text-tertiary)] opacity-40'
          : active
            ? 'bg-sidebar-item-active text-sidebar-item-active-foreground'
            : 'text-sidebar-action-icon hover:bg-sidebar-item-active hover:text-sidebar-item-active-foreground',
      )}
    >
      {spinning && ReducedMotionIcon ? (
        <>
          <span className="inline-flex animate-spinner motion-reduce:hidden">
            <Icon size={size} strokeWidth={2} />
          </span>
          <span className="hidden motion-reduce:inline-flex">
            <ReducedMotionIcon size={size} strokeWidth={2} />
          </span>
        </>
      ) : (
        <span
          className={cn('inline-flex', spinning && 'animate-spinner motion-reduce:animate-none')}
        >
          <Icon size={size} strokeWidth={2} />
        </span>
      )}
    </button>
  );

  return (
    <Tip text={accessibleLabel} shortcut={effectiveShortcut} side="bottom" disabled={!visible}>
      {disabled ? (
        <span
          role="button"
          aria-disabled="true"
          onMouseDown={(event) => event.preventDefault()}
          aria-label={accessibleLabel}
          tabIndex={0}
          className="inline-flex rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {button}
        </span>
      ) : (
        button
      )}
    </Tip>
  );
}
