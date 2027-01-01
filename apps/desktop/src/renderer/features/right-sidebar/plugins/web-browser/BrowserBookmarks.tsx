import { useRef, useState, type ReactElement } from 'react';
import { ChevronRight, Globe, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';

import { bookmarkUrl, useBrowserBookmarks, type BrowserBookmark } from './useBrowserBookmarks';

type Bookmarks = ReturnType<typeof useBrowserBookmarks>;

function BookmarkIcon({ favicon }: BrowserBookmark) {
  const [failed, setFailed] = useState(false);
  if (!favicon || failed) return <Globe size={14} className="shrink-0" />;
  return (
    <img
      alt=""
      width={16}
      height={16}
      className="shrink-0 object-contain"
      src={favicon}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function BookmarkEditor({
  item,
  edit,
  children,
  open,
  onClose,
  trigger,
  onFocusAfterRemoval,
}: {
  item: BrowserBookmark;
  edit: Bookmarks['edit'];
  children: ReactElement;
  trigger?: () => void;
  onFocusAfterRemoval?: () => void;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const removalFocus = useRef<'idle' | 'pending' | 'removed'>('idle');
  const [name, setName] = useState(item.title);
  const [saving, setSaving] = useState(false);

  async function save(title: string | null) {
    if (saving) return;
    setSaving(true);
    if (title === null && onFocusAfterRemoval && form.current?.contains(document.activeElement)) {
      removalFocus.current = 'pending';
    }
    const saved = await edit(item.url, title);
    if (removalFocus.current === 'pending') {
      removalFocus.current = saved ? 'removed' : 'idle';
    }
    setSaving(false);
    if (saved) onClose();
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) trigger?.();
        else {
          removalFocus.current = 'idle';
          onClose();
        }
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        data-cancel-address-edit=""
        align="end"
        className="p-3"
        aria-label={t('rightSidebar.browser.bookmarks.edit')}
        onCloseAutoFocus={(event) => {
          const restore = removalFocus.current === 'removed' && document.activeElement === document.body;
          removalFocus.current = 'idle';
          if (restore && !event.defaultPrevented) {
            event.preventDefault();
            onFocusAfterRemoval?.();
          }
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          setName(item.title);
          input.current?.focus();
          input.current?.select();
        }}
      >
        <form
          ref={form}
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save(name);
          }}
        >
          <label className="flex flex-col gap-2 text-13 font-medium">
            {t('rightSidebar.browser.bookmarks.edit')}
            <Input size="sm" value={name} inputRef={input} onChange={setName} />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              compact
              tone="quiet"
              aria-disabled={saving}
              onClick={() => void save(null)}
            >
              {t('rightSidebar.browser.bookmarks.remove')}
            </Button>
            <Button compact type="submit" disabled={saving || !name.trim()}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export function BookmarkStar({
  page,
  bookmarks,
  visible,
  open,
  onOpenChange,
}: {
  page: BrowserBookmark;
  bookmarks: Bookmarks;
  visible: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const url = bookmarkUrl(page.url);
  if (!url) return null;
  const item = bookmarks.entries.find((entry) => entry.url === url);
  const label = item
    ? t('rightSidebar.browser.bookmarks.edit')
    : t('rightSidebar.browser.bookmarks.add');
  return (
    <BookmarkEditor
      key={url}
      item={item ?? page}
      trigger={() => {
        if (item) onOpenChange(true);
        else void bookmarks.add(page);
      }}
      edit={bookmarks.edit}
      open={open}
      onClose={() => onOpenChange(false)}
    >
      <Tip
        text={label}
        disabled={!visible}
        controlledOpen={open || !visible ? false : undefined}
        resetHoverOnControlChange
        side="bottom"
      >
        <button
          type="button"
          aria-label={label}
          aria-pressed={!!item}
          aria-haspopup={item ? 'dialog' : undefined}
          aria-expanded={item ? open : undefined}
          className="-mr-2 flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] active:bg-sidebar-item-active focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <Star size={14} fill={item ? 'currentColor' : 'none'} />
        </button>
      </Tip>
    </BookmarkEditor>
  );
}

type ListProps = { bookmarks: Bookmarks; onNavigate: (url: string) => void };

export function BookmarkMenu({ bookmarks, onNavigate }: ListProps) {
  const { t } = useTranslation();
  if (!bookmarks.entries.length) return null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Star size={14} className="mr-2 shrink-0" />
        {t('rightSidebar.browser.bookmarks.title')}
        <ChevronRight size={14} className="ml-auto" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-[min(86vh,var(--radix-dropdown-menu-content-available-height))] max-w-72 overflow-y-auto">
        {bookmarks.entries.map((item) => (
          <DropdownMenuItem
            key={item.url}
            className="gap-2"
            textValue={item.title}
            onSelect={() => onNavigate(item.url)}
          >
            <BookmarkIcon {...item} />
            <span className="truncate">{item.title}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function BookmarkTile({
  item,
  edit,
  onNavigate,
  onFocusAfterRemoval,
}: {
  item: BrowserBookmark;
  edit: Bookmarks['edit'];
  onNavigate: ListProps['onNavigate'];
  onFocusAfterRemoval?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <BookmarkEditor item={item} edit={edit} open={open}
      onClose={() => setOpen(false)} onFocusAfterRemoval={onFocusAfterRemoval}>
      <Tip text={item.title} controlledOpen={open ? false : undefined} resetHoverOnControlChange side="bottom">
        <button
          type="button"
          data-cancel-address-edit=""
          className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-3 text-left text-13 hover:bg-sidebar-item-hover active:bg-sidebar-item-active focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          onClick={(event) => {
            event.preventDefault();
            onNavigate(item.url);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault();
              setOpen(true);
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOpen(true);
          }}
        >
          <BookmarkIcon {...item} />
          <span className="truncate">{item.title}</span>
        </button>
      </Tip>
    </BookmarkEditor>
  );
}

export function BookmarkStartPage({ onNavigate, onFocusAfterRemoval }: {
  onNavigate: ListProps['onNavigate'];
  onFocusAfterRemoval?: () => void;
}) {
  const { t } = useTranslation();
  const bookmarks = useBrowserBookmarks();
  const page = useRef<HTMLDivElement>(null);

  function focusAfterRemoval() {
    if (page.current?.isConnected) onFocusAfterRemoval?.();
  }

  return (
    <div ref={page} className="absolute inset-0 overflow-y-auto bg-content-area px-5 py-6 text-[var(--text-primary)]">
      <div className="mx-auto max-w-2xl">
        <h2 className="mb-2 px-2 text-14 font-medium">
          {t('rightSidebar.browser.bookmarks.title')}
        </h2>
        {bookmarks.entries.length ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-1">
            {bookmarks.entries.map((item) => (
              <BookmarkTile
                key={item.url}
                item={item}
                edit={bookmarks.edit}
                onNavigate={onNavigate}
                onFocusAfterRemoval={onFocusAfterRemoval ? focusAfterRemoval : undefined}
              />
            ))}
          </div>
        ) : (
          <p className="px-2 text-13 leading-normal text-[var(--text-secondary)]">
            {bookmarks.unavailable
              ? t('rightSidebar.browser.bookmarks.failed')
              : t('rightSidebar.browser.bookmarks.empty')}
          </p>
        )}
      </div>
    </div>
  );
}
