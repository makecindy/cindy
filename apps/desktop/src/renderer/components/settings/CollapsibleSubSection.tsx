import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { SETTINGS_SECTION_TITLE_CLASS } from '@/components/ui/settings-rows';

export function CollapsibleSubSection({
  id,
  title,
  summary,
  dotColor,
  open,
  onToggle,
  pinned,
  children,
}: {
  id?: string;
  title: string;
  summary: string | null;
  dotColor: string | null;
  open: boolean;
  onToggle: () => void;
  pinned?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="flex flex-col gap-3">
      <button
        data-settings-search-action="Expand or collapse the remote-control section"
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="group flex w-full items-center justify-between gap-3 text-left"
      >
        <span className={`shrink-0 ${SETTINGS_SECTION_TITLE_CLASS}`}>{title}</span>
        <div className="flex min-w-0 items-center gap-2">
          {!open && summary ? (
            <>
              {dotColor ? (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: dotColor }}
                  aria-hidden
                />
              ) : null}
              <span className="truncate text-12 text-[var(--text-tertiary)]">{summary}</span>
            </>
          ) : null}
          <span
            className="shrink-0 text-[var(--text-tertiary)] transition-colors group-hover:text-[var(--text-primary)]"
            aria-hidden
          >
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </div>
      </button>
      {pinned}
      <div hidden={!open}>{children}</div>
    </section>
  );
}
