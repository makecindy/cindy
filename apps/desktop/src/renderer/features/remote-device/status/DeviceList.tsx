import {
  ChevronRight,
  CircleArrowUp,
  CircleCheck,
  Laptop,
  Monitor,
  Plus,
  Power,
  SquareTerminal,
  TriangleAlert,
  Waypoints,
} from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { CindyMark } from '@/components/icons/CindyMark';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { formatRtt } from '@/features/remote-connection-v2/topologyPresentation';
import { cn } from '@/lib/utils';
import { DeviceIcon } from '../DeviceIcon';
import type { DeviceStatusModalTab } from '../deviceStatusModalStore';
import { FOCUS_RING, DeviceGlyph, IconButton, Tag, TipIconButton } from './parts';
import { useStatus } from './statusContext';
import {
  OFFLINE_FOLD_MIN,
  SEARCH_MIN_DEVICES,
  STATUS_GROUPS,
  deviceAbilities,
  groupEntries,
  rowText,
  staysVisibleWhenFolded,
  summarizeSelf,
  type StatusEntry,
  type StatusGroup,
  type StatusHint,
} from './statusModel';
import { summarizeUpdate } from './updateSummary';

interface RowProps {
  tab: DeviceStatusModalTab;
  deviceId?: string;
  icon: ReactNode;
  dot?: 'bad' | 'active' | null;
  name: string;
  tags?: ReactNode;
  line?: string | null;
  lineBad?: boolean;
  hint?: StatusHint | null;
  quiet?: boolean;
  actions?: ReactNode;
  lazyActions?: boolean;
  wrapName?: boolean;
  className?: string;
}

function Hint({ hint, hidden }: { hint: StatusHint; hidden: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-12 tabular-nums',
        hint.bad ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
        hidden && 'group-hover/row:invisible group-has-[:focus-visible]/row:invisible',
      )}
    >
      {hint.moving ? <Spinner size={12} /> : null}
      {hint.text}
    </span>
  );
}

function Row({
  tab,
  deviceId,
  icon,
  dot = null,
  name,
  tags,
  line,
  lineBad = false,
  hint,
  quiet = false,
  actions,
  lazyActions = false,
  wrapName = false,
  className,
}: RowProps) {
  const { page, actions: go } = useStatus();
  const current = page.tab === tab && (deviceId === undefined || page.deviceId === deviceId);
  return (
    <div
      data-current={current}
      className={cn(
        'status-devices-row group/row relative flex items-center rounded-lg transition-colors hover:bg-[var(--surface-hover)]',
        line ? 'min-h-12' : 'min-h-9',
        current && 'bg-[var(--surface-chip)] hover:bg-[var(--surface-chip)]',
        className,
      )}
    >
      <button
        type="button"
        data-status-row={deviceId ?? tab}
        aria-current={current || undefined}
        onClick={() => go.select(tab, deviceId)}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-lg px-2.5 text-left text-13',
          FOCUS_RING,
          'focus-visible:ring-inset',
        )}
      >
        <span
          className={cn(
            'relative flex h-5 w-5 shrink-0 items-center justify-center',
            quiet ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]',
          )}
        >
          {icon}
          {dot ? (
            <span
              aria-hidden
              className={cn(
                'absolute -bottom-0.5 -right-0.5 h-[7px] w-[7px] rounded-full ring-2 ring-[var(--surface)]',
                dot === 'bad' ? 'bg-[var(--error-fg)]' : 'bg-[var(--status-bar-accent)]',
              )}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              title={name}
              className={cn(
                'leading-[1.5]',
                wrapName ? 'line-clamp-2 py-1.5' : 'truncate',
                quiet ? 'text-[var(--text-secondary)]' : 'font-medium text-[var(--text-primary)]',
              )}
            >
              {name}
            </span>
            {tags}
          </span>
          {line ? (
            <span
              title={line}
              className={cn(
                'truncate text-12 leading-[1.45]',
                lineBad ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
              )}
            >
              {line}
            </span>
          ) : null}
        </span>
        {hint ? <Hint hint={hint} hidden={lazyActions} /> : null}
      </button>
      {actions ? (
        <span
          className={cn(
            'flex shrink-0 items-center gap-0.5 pr-1.5',
            lazyActions && [
              'pointer-events-none absolute inset-y-0 right-0 opacity-0',
              'group-hover/row:pointer-events-auto group-hover/row:opacity-100',
              'group-has-[:focus-visible]/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100',
            ],
          )}
        >
          {actions}
        </span>
      ) : null}
    </div>
  );
}

function rowActions({ device, state }: StatusEntry, view: ReturnType<typeof useStatus>, t: (key: string) => string) {
  const { actions: go, s } = view;
  const label = (key: string) => `${t(key)} ${device.actionName}`;
  if (state.action === 'wake') {
    return {
      lazy: false,
      node: (
        <TipIconButton
          tip={t('statusDevices.device.action.wake')}
          label={label('statusDevices.device.action.wake')}
          icon={Power}
          onClick={() => go.wake(device)}
        />
      ),
    };
  }
  if (state.action === 'start') {
    return {
      lazy: false,
      node: (
        <TipIconButton
          tip={t('cloudComputer.menu.start')}
          label={label('cloudComputer.menu.start')}
          icon={Power}
          disabled={device.cloud?.submitting}
          onClick={() => device.cloud?.start?.()}
        />
      ),
    };
  }
  if (state.action === 'disconnect') {
    return {
      lazy: false,
      node: (
        <Button
          variant="secondary"
          tone="quiet"
          size="xs"
          compact
          className="-mr-2"
          aria-label={label('settings.devices.control.disconnectOne')}
          onClick={() => void s.disconnect(device.id)}
        >
          {t('settings.devices.control.disconnectOne')}
        </Button>
      ),
    };
  }
  const { desktop, terminal } = deviceAbilities(device);
  if (!desktop && !terminal) return null;
  return {
    lazy: true,
    node: (
      <>
        {desktop ? (
          <TipIconButton
            tip={t('remoteDesktop.title')}
            label={label('remoteDesktop.title')}
            icon={Monitor}
            onClick={() => go.openDesktop(device)}
          />
        ) : null}
        {terminal ? (
          <TipIconButton
            tip={t('deviceTerminal.title')}
            label={label('deviceTerminal.title')}
            icon={SquareTerminal}
            onClick={() => go.openTerminal(device)}
          />
        ) : null}
      </>
    ),
  };
}

export function deviceTags(device: { suffix?: string; development: boolean }): ReactNode {
  return (
    <>
      {device.suffix ? <Tag>{device.suffix}</Tag> : null}
      {device.development ? <Tag>DEV</Tag> : null}
    </>
  );
}

function DeviceRow({ entry }: { entry: StatusEntry }) {
  const { t } = useTranslation();
  const view = useStatus();
  const { device, state } = entry;
  const actions = rowActions(entry, view, t);
  return (
    <Row
      tab="devices"
      deviceId={device.id}
      icon={<DeviceGlyph device={device} size={20} />}
      dot={state.group === 'attention' ? 'bad' : state.group === 'active' ? 'active' : null}
      name={device.title}
      tags={deviceTags(device)}
      {...rowText(entry)}
      quiet={state.group === 'offline'}
      actions={actions?.node}
      lazyActions={actions?.lazy}
    />
  );
}

function SelfRow() {
  const { t } = useTranslation();
  const { signedIn, list, self, visitors, identityConflict } = useStatus();
  const summary = signedIn
    ? summarizeSelf(
      {
        issue: self.issue,
        twinName: identityConflict?.otherDeviceName ?? '',
        visitors,
        allowed: self.allowed,
        permissionGap: self.permissionGap,
      },
      t,
    )
    : { line: t('statusDevices.self.signedOut'), dot: null, moving: false };
  const waiting = signedIn && list === 'loading' && !self.issue;
  return (
    <Row
      tab="this-device"
      icon={
        <DeviceIcon
          deviceId={self.device?.deviceId}
          platform={self.device?.platform ?? null}
          isMobile={false}
          modelLabel={self.device?.deviceInfo?.modelLabel}
          osVersion={self.device?.deviceInfo?.osVersion}
          name={self.name}
          app={self.device?.app}
          size={20}
        />
      }
      dot={waiting ? null : summary.dot}
      name={self.name}
      tags={
        <>
          {self.device ? <Tag>{t('settings.devices.thisDevice')}</Tag> : null}
          {deviceTags(self)}
        </>
      }
      line={waiting ? t('statusDevices.self.issue.connecting.line') : summary.line}
      hint={summary.moving || waiting ? { text: '', moving: true } : null}
    />
  );
}

function NetworkRow() {
  const { t } = useTranslation();
  const { signedIn, self, relay, peerLinks } = useStatus();
  if (!signedIn) return null;
  const requests = relay.state?.pendingRequests?.length ?? 0;
  const down = self.issue === 'relay-down';
  const hint: StatusHint | null = down
    ? { text: t('statusDevices.network.row.down'), bad: true }
    : requests > 0
      ? { text: t('statusDevices.network.row.requests', { count: requests }) }
      : peerLinks.relayRttMs !== null
        ? { text: `${t('statusDevices.network.relay')} ${formatRtt(peerLinks.relayRttMs, t)}` }
        : null;
  return (
    <div className="shrink-0 border-t border-[var(--border-default)] py-1.5 pl-2.5 pr-3">
      <Row
        tab="network"
        icon={<Waypoints size={18} aria-hidden />}
        dot={requests > 0 ? 'active' : null}
        name={t('statusDevices.network.title')}
        hint={hint}
      />
    </div>
  );
}

function UpdateStrip() {
  const { t } = useTranslation();
  const { list, update, askingUpdateIds, entryById, page, actions: go } = useStatus();
  if (list !== 'ready') return null;
  const { plan } = update;
  const summary = summarizeUpdate(plan, (id) => entryById.get(id)?.device.actionName ?? '', t);
  if (!summary) return null;
  const { action } = summary;
  const isAsking = action?.kind === 'retry' && action.ids.some((id) => askingUpdateIds.has(id));
  const run = () => {
    if (action?.kind === 'start') update.startAll();
    if (action?.kind === 'install-self') go.installSelf();
    if (action?.kind === 'retry') go.retryUpdate(action.ids);
  };
  const Icon = summary.tone === 'good' ? CircleCheck : summary.tone === 'bad' ? TriangleAlert : CircleArrowUp;
  return (
    <div className="shrink-0 border-b border-[var(--border-default)] pb-2 pl-2.5 pr-3">
      <Row
        tab="updates"
        className="status-devices-update-row"
        icon={
          summary.moving ? (
            <Spinner size={18} />
          ) : (
            <Icon
              size={18}
              aria-hidden
              className={cn(
                summary.tone === 'good' && 'text-[var(--status-success)]',
                summary.tone === 'bad' && 'text-[var(--error-fg)]',
              )}
            />
          )
        }
        name={summary.name}
        line={summary.line}
        lineBad={summary.tone === 'bad'}
        wrapName={!summary.line}
        actions={
          action ? (
            <span className="status-devices-update-action flex pr-1">
              <Button
                variant="secondary"
                size="xs"
                compact
                loading={update.installingSelf || isAsking}
                onClick={run}
              >
                {action.label}
              </Button>
            </span>
          ) : null
        }
      />
      {summary.progress !== null ? (
        <div
          role="progressbar"
          aria-label={summary.name}
          aria-valuemin={0}
          aria-valuemax={plan.total}
          aria-valuenow={plan.done}
          data-current={page.tab === 'updates'}
          className="ml-10 mr-2.5 mt-1 h-0.5 overflow-hidden rounded-full bg-[var(--surface-chip)]"
        >
          <div
            className="h-full rounded-full bg-[var(--focus-ring)] transition-[width] duration-[var(--motion-base)] motion-reduce:transition-none"
            style={{ width: `${summary.progress * 100}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

function GroupHead({ group, count }: { group: StatusGroup; count: number }) {
  const { t } = useTranslation();
  return (
    <>
      {t(`statusDevices.group.${group}`)}
      <span
        className={cn(
          'font-normal tabular-nums',
          group === 'attention' ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
        )}
      >
        {count}
      </span>
    </>
  );
}

const GROUP_HEAD = 'flex h-[26px] w-full items-center gap-1.5 rounded-lg px-2.5 text-12 font-medium';

function Group({ group, entries, searching }: { group: StatusGroup; entries: readonly StatusEntry[]; searching: boolean }) {
  const { page } = useStatus();
  const [unfolded, setUnfolded] = useState<boolean | null>(null);
  if (entries.length === 0) return null;
  const rows = (shown: readonly StatusEntry[]) =>
    shown.map((entry) => (
      <li key={entry.device.id}>
        <DeviceRow entry={entry} />
      </li>
    ));
  if (group !== 'offline') {
    return (
      <section className="mt-3.5" data-status-group={group}>
        <h2
          className={cn(
            GROUP_HEAD,
            group === 'attention' ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
          )}
        >
          <GroupHead group={group} count={entries.length} />
        </h2>
        <ul>{rows(entries)}</ul>
      </section>
    );
  }
  const open = searching || (unfolded ?? entries.length < OFFLINE_FOLD_MIN);
  const shown = open
    ? entries
    : entries.filter((entry) => staysVisibleWhenFolded(entry) || entry.device.id === page.deviceId);
  return (
    <section className="mt-3.5" data-status-group={group}>
      <h2>
        <button
          type="button"
          aria-expanded={open}
          disabled={searching}
          onClick={() => setUnfolded(!open)}
          className={cn(
            GROUP_HEAD,
            'text-[var(--text-secondary)] transition-colors enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)]',
            FOCUS_RING,
          )}
        >
          <GroupHead group={group} count={entries.length} />
          {searching ? null : (
            <ChevronRight
              size={14}
              aria-hidden
              className={cn(
                'ml-auto text-[var(--text-tertiary)] transition-transform motion-reduce:transition-none',
                open && 'rotate-90',
              )}
            />
          )}
        </button>
      </h2>
      {shown.length > 0 ? <ul>{rows(shown)}</ul> : null}
    </section>
  );
}

const SKELETON_WIDTHS = ['w-24', 'w-32', 'w-20', 'w-28', 'w-[72px]', 'w-[104px]'];

function Skeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t('statusDevices.list.loading')} className="mt-3.5">
      {SKELETON_WIDTHS.map((width) => (
        <div key={width} className="flex h-9 items-center gap-3 px-2.5">
          <span className="h-5 w-5 animate-pulse rounded bg-[var(--surface-chip)] motion-reduce:animate-none" />
          <span className={cn('h-2.5 animate-pulse rounded-full bg-[var(--surface-chip)] motion-reduce:animate-none', width)} />
        </div>
      ))}
    </div>
  );
}

function Blank({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-2.5 py-6 text-center text-13 text-[var(--text-secondary)]">
      <p className="text-pretty [overflow-wrap:anywhere]">{children}</p>
      {action}
    </div>
  );
}

function ListBody({ query }: { query: string }) {
  const { t } = useTranslation();
  const { list, entries, s, cloud, actions: go } = useStatus();
  const retry = (
    <Button variant="secondary" size="sm" compact loading={s.refreshing} onClick={() => void s.refresh(true)}>
      {t('commonUi.retry')}
    </Button>
  );
  if (list === 'signed-out') {
    return (
      <Blank
        action={
          <Button variant="secondary" size="sm" compact onClick={go.signIn}>
            {t('statusDevices.list.signIn')}
          </Button>
        }
      >
        {t('statusDevices.list.signedOut')}
      </Blank>
    );
  }
  if (list === 'loading') return <Skeleton />;
  if (list === 'error') return <Blank action={retry}>{t('statusDevices.list.failed')}</Blank>;
  if (list === 'blocked') return null;
  const groups = groupEntries(entries, query);
  const searching = query.trim().length > 0;
  const stale = s.listError !== null || s.listDenied;
  const nothingFound = searching && STATUS_GROUPS.every((group) => groups[group].length === 0);
  return (
    <>
      {stale ? (
        <div className="mt-3 flex items-center justify-between gap-2 px-2.5 text-12 text-[var(--text-secondary)]">
          <span className="min-w-0">{t('statusDevices.list.stale')}</span>
          {retry}
        </div>
      ) : null}
      {STATUS_GROUPS.map((group) => (
        <Group key={group} group={group} entries={groups[group]} searching={searching} />
      ))}
      {nothingFound ? <Blank>{t('statusDevices.list.notFound', { query: query.trim() })}</Blank> : null}
      {cloud?.notice ? (
        <p className="mt-3 px-2.5 text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">{cloud.notice}</p>
      ) : null}
      {cloud?.listError ? (
        <div className="mt-3 px-2.5 text-12 text-[var(--error-fg)] [overflow-wrap:anywhere]">{cloud.listError}</div>
      ) : null}
    </>
  );
}

function AddMenu() {
  const { t } = useTranslation();
  const { cloudEntry, actions: go } = useStatus();
  const label = t('statusDevices.add.label');
  const row = (icon: ReactNode, name: string, note: string, onSelect: () => void) => (
    <DropdownMenuItem onSelect={onSelect}>
      <span className="mr-2.5 flex w-4 shrink-0 justify-center" aria-hidden>
        {icon}
      </span>
      <span className="flex min-w-0 flex-col">
        {name}
        <span className="text-11 leading-[1.5] text-[var(--text-tertiary)]">{note}</span>
      </span>
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <Tip text={label}>
        <DropdownMenuTrigger asChild>
          <IconButton label={label} icon={Plus} iconSize={17} data-status-add="" />
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="max-w-72">
        {row(<Laptop size={14} />, t('statusDevices.add.device'), t('statusDevices.add.deviceNote'), go.openPair)}
        {cloudEntry
          ? row(<CindyMark size={14} />, t('statusDevices.add.cloud'), t('statusDevices.add.cloudNote'), go.openCloudPage)
          : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function moveRowFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-status-row]')];
  const index = rows.indexOf(event.target as HTMLElement);
  if (index < 0) return;
  event.preventDefault();
  rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
}

export function DeviceList({ title }: { title: ReactNode }) {
  const { t } = useTranslation();
  const { signedIn, entries } = useStatus();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const searchable = entries.length >= SEARCH_MIN_DEVICES || query !== '';
  return (
    <div className="status-devices-list flex min-h-0 min-w-0 flex-col" onKeyDown={moveRowFocus}>
      <div className="status-devices-list-head flex h-[52px] shrink-0 items-center justify-between gap-2">
        {title}
        {signedIn ? <AddMenu /> : null}
      </div>
      {searchable ? (
        <SearchInput
          inputRef={searchRef}
          value={query}
          onChange={setQuery}
          onClear={() => setQuery('')}
          placeholder={t('statusDevices.list.search')}
          aria-label={t('statusDevices.list.search')}
          data-escape={query ? 'local' : undefined}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) setQuery('');
          }}
          className="mb-1.5 ml-2.5 mr-3"
        />
      ) : null}
      <UpdateStrip />
      <div className="min-h-0 flex-1 overflow-y-auto pb-4 pl-2.5 pt-2 [scrollbar-gutter:stable]">
        <SelfRow />
        <ListBody query={query} />
      </div>
      <NetworkRow />
    </div>
  );
}
