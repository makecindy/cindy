import { ChevronRight, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import {
  forwardRef,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Badge } from '@/components/ui/badge';
import { Collapse } from '@/components/ui/collapse';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { DeviceIcon } from '../DeviceIcon';
import type { StatusDevice, StatusPip } from './statusModel';

export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  icon: LucideIcon;
  iconSize?: number;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon: Icon, iconSize = 15, className, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      className={cn(
        'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors',
        'enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-60',
        'data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--text-primary)]',
        FOCUS_RING,
        className,
      )}
      {...props}
    >
      <Icon size={iconSize} aria-hidden />
    </button>
  );
});

export function TipIconButton({ tip, ...props }: IconButtonProps & { tip?: string }) {
  return (
    <Tip text={tip ?? props.label}>
      <IconButton {...props} />
    </Tip>
  );
}

export function DeviceGlyph({ device, size, className }: { device: StatusDevice; size: number; className?: string }) {
  return (
    <DeviceIcon
      deviceId={device.id}
      platform={device.source?.platform ?? null}
      isMobile={device.mobile}
      isCloudHost={device.managedCloud}
      modelLabel={device.source?.deviceInfo?.modelLabel}
      osVersion={device.source?.deviceInfo?.osVersion}
      name={device.title}
      app={device.source?.app}
      size={size}
      className={className}
    />
  );
}

export const Tag = ({ children }: { children: ReactNode }) => <Badge size="xs">{children}</Badge>;

const PIP_COLOR: Record<StatusPip, string> = {
  ok: 'bg-[var(--remote-status-ready)]',
  bad: 'bg-[var(--error-fg)]',
  none: 'bg-[var(--remote-status-disconnected)]',
};

export const Pip = ({ tone }: { tone: StatusPip }) => (
  <span aria-hidden className={cn('h-1.5 w-1.5 shrink-0 rounded-full', PIP_COLOR[tone])} />
);

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mt-7">
      <header className="mb-0.5 flex min-h-6 items-center justify-between gap-3">
        <h3 id={id} className="text-12 font-medium text-[var(--text-secondary)]">
          {title}
        </h3>
        {action ? <div className="-mr-3 shrink-0">{action}</div> : null}
      </header>
      {children}
    </section>
  );
}

export interface LineContent {
  icon?: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  bad?: boolean;
  end?: ReactNode;
  big?: boolean;
}

const LINE_CLASS = 'flex min-h-11 w-full items-center gap-3 border-t border-[var(--border-default)] py-2 text-13';

function LineBody({ icon, label, hint, bad = false, end, big = false }: LineContent) {
  return (
    <>
      {icon ? (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--text-secondary)]">{icon}</span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className={cn('block [overflow-wrap:anywhere] text-[var(--text-primary)]', big && 'text-14 font-medium')}>
          {label}
        </span>
        {hint ? (
          <span
            className={cn(
              'block text-pretty text-12 leading-[1.5]',
              bad ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
            )}
          >
            {hint}
          </span>
        ) : null}
      </span>
      {end ? (
        <span className="status-devices-line-end flex shrink-0 items-center gap-2 tabular-nums text-[var(--text-secondary)]">
          {end}
        </span>
      ) : null}
    </>
  );
}

export function Line(props: LineContent) {
  return (
    <div className={cn(LINE_CLASS, props.big && 'py-3')}>
      <LineBody {...props} />
    </div>
  );
}

export function ExpandLine({
  open,
  onOpenChange,
  children,
  end,
  ...line
}: LineContent & { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => onOpenChange(!open)}
        className={cn(LINE_CLASS, 'text-left', FOCUS_RING)}
      >
        <LineBody
          {...line}
          end={
            <>
              {end}
              <ChevronRight
                size={14}
                aria-hidden
                className={cn(
                  'shrink-0 text-[var(--text-tertiary)] transition-transform motion-reduce:transition-none',
                  open && 'rotate-90',
                )}
              />
            </>
          }
        />
      </button>
      <div id={id}>
        <Collapse open={open} innerClassName="px-0.5">
          <div className="pb-3 pt-0.5">{children}</div>
        </Collapse>
      </div>
    </>
  );
}

export function LineAction({ children }: { children: ReactNode }) {
  return <span className="-mr-3 inline-flex items-center gap-1">{children}</span>;
}

export const Busy = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex items-center gap-1.5">
    <Spinner size={12} />
    {children}
  </span>
);

export const LongText = ({ children }: { children: ReactNode }) => (
  <span className="text-right [overflow-wrap:anywhere]">{children}</span>
);

export const Command = ({ children }: { children: ReactNode }) => (
  <code
    // design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版）
    className="rounded-[6px] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-12 text-[var(--text-primary)] [overflow-wrap:anywhere]"
  >
    {children}
  </code>
);

export function VersionedName({ name, version, tag }: { name: string; version: string | null; tag?: string }) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span className="inline-flex items-center gap-1.5">
        {name}
        {tag ? <Tag>{tag}</Tag> : null}
      </span>
      {version ? <span className="text-12 tabular-nums text-[var(--text-tertiary)]">{version}</span> : null}
    </span>
  );
}

export function Callout({
  tone = 'bad',
  title,
  children,
  actions,
}: {
  tone?: 'bad' | 'info';
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const Icon = tone === 'bad' ? TriangleAlert : Info;
  return (
    <div
      className={cn(
        'mt-4 flex gap-3 rounded-xl px-4 py-3.5 text-13',
        tone === 'bad'
          ? 'bg-[color-mix(in_srgb,var(--error-fg)_7%,transparent)]'
          : 'bg-[var(--surface-chip)]',
      )}
    >
      <Icon
        size={16}
        aria-hidden
        className={cn('mt-0.5 shrink-0', tone === 'bad' ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}
      />
      <div className="min-w-0 flex-1">
        <h3 className="font-medium text-[var(--text-primary)]">{title}</h3>
        {children ? <p className="mt-0.5 text-pretty text-[var(--text-secondary)]">{children}</p> : null}
        {actions ? <div className="mt-3 flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}

function NameInput({ initial, label, onDone }: { initial: string; label: string; onDone: (name: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);
  const finish = (name: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(name);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') finish(value.trim());
    if (event.key === 'Escape') finish(null);
  };
  return (
    <Input
      autoFocus
      size="sm"
      value={value}
      maxLength={64}
      aria-label={label}
      data-escape="local"
      onFocus={(event) => event.target.select()}
      onChange={setValue}
      onKeyDown={onKeyDown}
      onBlur={() => finish(value.trim())}
      className="max-w-80"
    />
  );
}

export interface EditableName {
  editing: boolean;
  initial: string;
  label: string;
  onDone: (name: string | null) => void;
}

export function DetailHead({
  icon,
  name,
  tags,
  edit,
  status,
  pip,
  moving = false,
  menu,
}: {
  icon: ReactNode;
  name: string;
  tags?: ReactNode;
  edit?: EditableName;
  status: ReactNode;
  pip: StatusPip;
  moving?: boolean;
  menu?: ReactNode;
}) {
  return (
    <header className="status-devices-head flex items-center">
      <span className="status-devices-head-icon flex shrink-0 items-center justify-center rounded-xl bg-[var(--surface-chip)] text-[var(--text-primary)]">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        {edit?.editing ? (
          <NameInput initial={edit.initial} label={edit.label} onDone={edit.onDone} />
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-20 font-medium leading-[1.4] text-[var(--text-primary)]" title={name}>
              {name}
            </h2>
            {tags}
          </div>
        )}
        <p className="flex min-h-5 items-start gap-1.5 text-13 leading-[1.55] text-[var(--text-secondary)]">
          <span className="flex h-5 shrink-0 items-center">{moving ? <Spinner size={12} /> : <Pip tone={pip} />}</span>
          <span className="min-w-0 [overflow-wrap:anywhere]">{status}</span>
        </p>
      </div>
      {menu}
    </header>
  );
}

export const ActionRow = ({ children }: { children: ReactNode }) => (
  <div className="mt-4 flex flex-wrap gap-2">{children}</div>
);

export function OptionRow({
  label,
  note,
  value,
  ...input
}: Pick<InputHTMLAttributes<HTMLInputElement>, 'name' | 'checked' | 'disabled' | 'onChange'> & {
  label: ReactNode;
  note?: ReactNode;
  value?: ReactNode;
}) {
  return (
    <label
      className={cn(
        '-mx-3 flex min-h-9 items-center gap-2.5 rounded-lg px-3 py-1.5 text-13 transition-colors',
        'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)]',
        input.disabled
          ? 'text-[var(--text-tertiary)]'
          : 'cursor-pointer text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
      )}
    >
      <input type="radio" className="peer sr-only" {...input} />
      <span
        aria-hidden
        className="h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-[var(--text-tertiary)] peer-checked:border-[4.5px] peer-checked:border-[var(--focus-ring)]"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">{label}</span>
        {note ? <span className="block text-12 leading-[1.4] text-[var(--text-secondary)]">{note}</span> : null}
      </span>
      {value ? <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">{value}</span> : null}
    </label>
  );
}
