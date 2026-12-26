import { Check, CircleArrowUp, WifiOff } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { SELF_UPDATE_TARGET_ID } from '@/features/remote-connection-v2/peerAppUpdate';
import {
  isLostRow,
  summarizeAutoUpdate,
  type UpdateBlockedRow,
  type UpdatePhase,
  type UpdateRow,
} from '@/features/remote-connection-v2/updateAll/updatePlan';
import { DeviceIcon } from '../DeviceIcon';
import { AutoUpdateLines, useSaveAutoUpdate } from './AutoUpdateLines';
import { rowTarget } from './deviceVersion';
import {
  ActionRow,
  Busy,
  Callout,
  DetailHead,
  DeviceGlyph,
  ExpandLine,
  Line,
  LineAction,
  LongText,
  Section,
  VersionedName,
} from './parts';
import { useStatus } from './statusContext';
import { deviceAbilities, waitText } from './statusModel';
import { describeUpdateStatus, failedRows, onlySelfIsDue, retryLabel } from './updateSummary';

const GOOD_PHASES: ReadonlySet<UpdatePhase> = new Set(['none', 'last', 'done']);
const BAD_PHASES: ReadonlySet<UpdatePhase> = new Set(['halted', 'failed']);

function RowButton({ label, onClick, quiet = false, loading }: {
  label: string;
  onClick: () => void;
  quiet?: boolean;
  loading?: boolean;
}) {
  const button = (
    <Button variant="secondary" tone={quiet ? 'quiet' : 'default'} size="xs" compact loading={loading} onClick={onClick}>
      {label}
    </Button>
  );
  return quiet ? <LineAction>{button}</LineAction> : button;
}

function Updated() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1.5">
      <Check size={14} aria-hidden className="text-[var(--status-success)]" />
      {t('statusDevices.update.row.done')}
    </span>
  );
}

function useDeviceLine(row: Pick<UpdateRow, 'id'>, version: string | null) {
  const { entryById } = useStatus();
  const entry = entryById.get(row.id);
  return {
    entry,
    line: {
      icon: entry ? <DeviceGlyph device={entry.device} size={16} /> : null,
      label: <VersionedName name={entry?.device.actionName ?? ''} version={version} />,
    },
  };
}

function PlanRow({ row, first }: { row: UpdateRow; first: boolean }) {
  const { t } = useTranslation();
  const { update, askingUpdateIds, actions: go } = useStatus();
  const { plan } = update;
  const { state, from, to } = row;
  const version = state.kind === 'done' ? to : plan.target || !from || !to ? from : `${from} → ${to}`;
  const { entry, line } = useDeviceLine(row, version);
  switch (state.kind) {
    case 'moving':
      return <Line {...line} end={<Busy>{t(`statusDevices.update.step.${state.step}`)}</Busy>} />;
    case 'done':
      return <Line {...line} end={<Updated />} />;
    case 'failed': {
      const retryHere = plan.phase !== 'halted' && (plan.phase !== 'failed' || failedRows(plan).length > 1);
      return (
        <Line
          {...line}
          hint={t(`statusDevices.update.failed.${state.reason}`)}
          bad
          end={
            retryHere ? (
              <RowButton
                label={retryLabel([row], t)}
                loading={askingUpdateIds.has(row.id)}
                onClick={() => go.retryUpdate([row.id])}
              />
            ) : null
          }
        />
      );
    }
    case 'waiting': {
      const wait = waitText(row, entry?.device);
      return (
        <Line
          {...line}
          end={
            <>
              <LongText>{t(wait.key, wait.values)}</LongText>
              {plan.on && plan.phase !== 'halted' && entry ? (
                <RowButton
                  quiet
                  label={t('statusDevices.update.action.now')}
                  loading={askingUpdateIds.has(row.id)}
                  onClick={() => go.askUpdate(entry.device, rowTarget(row))}
                />
              ) : null}
            </>
          }
        />
      );
    }
    case 'queued':
      return <Line {...line} end={plan.phase === 'halted' ? null : t('statusDevices.update.wait.queued')} />;
    default:
      return <Line {...line} end={plan.total > 1 ? t(`statusDevices.update.row.${first ? 'first' : 'next'}`) : null} />;
  }
}

function SkippedRow({ row }: { row: UpdateRow }) {
  const { t } = useTranslation();
  const { askingUpdateIds, actions: go } = useStatus();
  const { entry, line } = useDeviceLine(row, row.from);
  return (
    <Line
      {...line}
      end={
        <>
          {t('statusDevices.update.row.skipped')}
          {entry?.device.online ? (
            <RowButton
              quiet
              label={t('statusDevices.update.action.update')}
              loading={askingUpdateIds.has(row.id)}
              onClick={() => go.askUpdate(entry.device, rowTarget(row))}
            />
          ) : null}
        </>
      }
    />
  );
}

function AwayRow({ row }: { row: UpdateRow }) {
  const { t } = useTranslation();
  const { actions: go } = useStatus();
  const { entry, line } = useDeviceLine(row, row.from);
  if (!entry) return null;
  const { device, state } = entry;
  const start = device.cloud?.start;
  return (
    <Line
      {...line}
      hint={state.status}
      end={
        state.moving ? (
          <Busy>{null}</Busy>
        ) : state.action === 'wake' ? (
          <RowButton quiet label={t('statusDevices.device.action.wake')} onClick={() => go.wake(device)} />
        ) : state.action === 'start' && start ? (
          <RowButton quiet label={t('cloudComputer.menu.start')} loading={device.cloud?.submitting} onClick={start} />
        ) : null
      }
    />
  );
}

function AwayLine() {
  const { t } = useTranslation();
  const { update, entryById } = useStatus();
  const { plan } = update;
  const [open, setOpen] = useState(false);
  if (plan.away.length === 0) return null;
  const names = plan.away.flatMap(({ id }) => entryById.get(id)?.device.actionName ?? []);
  return (
    <ExpandLine
      icon={<WifiOff size={16} aria-hidden />}
      label={t('statusDevices.update.away.label', { count: plan.away.length })}
      hint={names.join(t('commonUi.listSeparator'))}
      end={plan.on || plan.phase === 'ready' ? t('statusDevices.update.away.later') : null}
      open={open}
      onOpenChange={setOpen}
    >
      {plan.away.map((row) => <AwayRow key={row.id} row={row} />)}
    </ExpandLine>
  );
}

function SelfUpdateRow() {
  const { t } = useTranslation();
  const { self, update, actions: go } = useStatus();
  const { plan } = update;
  const { state, from, to, downloaded } = plan.self;
  if (state === 'current' || state === 'unknown') return null;
  const say = (key: string) => t(`statusDevices.update.row.${key}`);
  const pending = (): ReactNode => {
    if (plan.phase === 'halted') return null;
    if (plan.phase === 'failed') {
      return (
        <RowButton
          label={t('statusDevices.update.action.restart')}
          loading={update.installingSelf}
          onClick={go.installSelf}
        />
      );
    }
    if (plan.phase !== 'last' && !onlySelfIsDue(plan)) return say('selfLast');
    return downloaded ? say('selfReady') : null;
  };
  const end = {
    pending,
    downloading: () => <Busy>{t('statusDevices.update.step.downloading')}</Busy>,
    relaunching: () => <Busy>{t('statusDevices.update.step.relaunching')}</Busy>,
    done: () => <Updated />,
    waiting: () => (
      <>
        <LongText>{say('selfScheduled')}</LongText>
        <RowButton
          quiet
          label={t('statusDevices.update.action.cancel')}
          onClick={() => void update.cancelSelfIdleInstall()}
        />
      </>
    ),
  }[state]();
  return (
    <Line
      icon={
        <DeviceIcon
          deviceId={self.device?.deviceId}
          platform={self.device?.platform ?? null}
          isMobile={false}
          modelLabel={self.device?.deviceInfo?.modelLabel}
          osVersion={self.device?.deviceInfo?.osVersion}
          name={self.name}
          app={self.device?.app}
          size={16}
        />
      }
      label={
        <VersionedName
          name={self.name}
          version={state === 'done' ? to : from}
          tag={self.device ? t('settings.devices.thisDevice') : undefined}
        />
      }
      end={end}
    />
  );
}

function BlockedRow({ row }: { row: UpdateBlockedRow }) {
  const { t } = useTranslation();
  const { s, actions: go } = useStatus();
  const { entry, line } = useDeviceLine(row, row.from);
  if (!entry) return null;
  const { device } = entry;
  const { desktop, terminal } = deviceAbilities(device);
  const look = <RowButton label={t('statusDevices.action.goLook')} onClick={() => go.select('devices', device.id)} />;
  const manage = device.cloud?.manage;
  const end: Record<UpdateBlockedRow['block'], ReactNode> = {
    'peer-off': look,
    'peer-revoked': look,
    identity: look,
    'control-off': (
      <RowButton
        label={t('statusDevices.action.turnOn')}
        onClick={() => void s.setDeviceControlEnabled(device.id, true)}
      />
    ),
    service: terminal ? (
      <RowButton label={t('statusDevices.action.openTerminal')} onClick={() => go.openTerminal(device)} />
    ) : null,
    password: desktop ? <RowButton label={t('remoteDesktop.title')} onClick={() => go.openDesktop(device)} /> : null,
    unsupported: desktop ? <RowButton label={t('remoteDesktop.title')} onClick={() => go.openDesktop(device)} /> : null,
    'cloud-outdated': manage ? <RowButton label={t('statusDevices.action.openConsole')} onClick={manage} /> : null,
  };
  return <Line {...line} hint={t(`statusDevices.update.blocked.${row.block}`)} end={end[row.block]} />;
}

function PhaseCallout() {
  const { t } = useTranslation();
  const { update, entryById, actions: go } = useStatus();
  const { plan } = update;
  if (plan.phase === 'halted') {
    const lost = plan.rows.filter(isLostRow);
    const ids = lost.map(({ id }) => id);
    return (
      <Callout
        title={
          lost.length === 1
            ? t('statusDevices.update.halted.title', { name: entryById.get(ids[0]!)?.device.actionName ?? '' })
            : t('statusDevices.update.halted.titleSeveral', { count: lost.length })
        }
        actions={
          <>
            <Button variant="cta" size="sm" compact onClick={() => update.retry(ids)}>
              {t('statusDevices.update.action.reconnect')}
            </Button>
            <Button variant="secondary" size="sm" compact onClick={update.continueWithoutLost}>
              {t('statusDevices.update.action.continue')}
            </Button>
          </>
        }
      >
        {t('statusDevices.update.halted.body')}
      </Callout>
    );
  }
  if (plan.phase !== 'last') return null;
  return (
    <Callout
      tone="info"
      title={t('statusDevices.update.last.title')}
      actions={
        <>
          <Button variant="cta" size="sm" compact loading={update.installingSelf} onClick={go.installSelf}>
            {t('statusDevices.update.action.restartNow')}
          </Button>
          <Button variant="secondary" size="sm" compact onClick={() => void update.installSelfWhenIdle()}>
            {t('statusDevices.update.action.later')}
          </Button>
        </>
      }
    >
      {t(`statusDevices.update.last.${plan.self.downloaded ? 'bodyDownloaded' : 'body'}`)}
    </Callout>
  );
}

function PhaseActions() {
  const { t } = useTranslation();
  const { update, askingUpdateIds, actions: go } = useStatus();
  const { plan } = update;
  const { phase } = plan;
  if (phase === 'halted' || phase === 'last') return null;
  const say = (key: string) => t(`statusDevices.update.action.${key}`);
  const failed = failedRows(plan);
  const failedIds = failed.map(({ id }) => id);
  const version = plan.target ?? plan.latest;
  const pendingAway = plan.away.length > 0;
  const stop = <Button variant="secondary" compact onClick={update.stop}>{say('stop')}</Button>;
  const main: Partial<Record<UpdatePhase, ReactNode>> = {
    ready: onlySelfIsDue(plan) ? (
      <Button variant="cta" compact loading={update.installingSelf} onClick={go.installSelf}>
        {say('restart')}
      </Button>
    ) : (
      <Button variant="cta" compact onClick={update.startAll}>
        <CircleArrowUp size={15} aria-hidden />
        {say(plan.total === 1 ? 'update' : 'all')}
      </Button>
    ),
    running: plan.on ? stop : null,
    waiting: stop,
    failed: (
      <>
        <Button
          variant="cta"
          compact
          loading={failedIds.some((id) => askingUpdateIds.has(id))}
          onClick={() => go.retryUpdate(failedIds)}
        >
          {retryLabel(failed, t)}
        </Button>
        <Button variant="secondary" compact onClick={() => update.skip(failedIds)}>{say('skipFailed')}</Button>
      </>
    ),
    done: plan.on && pendingAway ? stop : null,
    none: (
      <>
        <Button variant="secondary" compact loading={update.rechecking} onClick={() => void update.recheck()}>
          {t('settings.about.checkForUpdates.button')}
        </Button>
        {pendingAway && !plan.on ? (
          <Button variant="secondary" compact onClick={update.startAll}>{say('whenBack')}</Button>
        ) : null}
        {pendingAway && plan.on ? stop : null}
      </>
    ),
  };
  return (
    <ActionRow>
      {main[phase]}
      {version ? (
        <Button variant="secondary" compact onClick={() => go.openReleaseNotes(version)}>
          {say('releaseNotes')}
        </Button>
      ) : null}
    </ActionRow>
  );
}

function PhaseNote() {
  const { t } = useTranslation();
  const { plan } = useStatus().update;
  const key = plan.phase === 'ready' && !onlySelfIsDue(plan)
    ? plan.rows.length > 1 ? 'order' : 'single'
    : plan.phase === 'waiting' || (plan.phase === 'running' && plan.on) ? 'leave' : null;
  return key ? (
    <p className="mt-3.5 text-pretty text-13 leading-[1.55] text-[var(--text-secondary)]">
      {t(`statusDevices.update.note.${key}`)}
    </p>
  ) : null;
}

function AutomaticSection() {
  const { t } = useTranslation();
  const { entries, update } = useStatus();
  const ids = entries.flatMap(({ device }) => (device.controllable && !device.managedCloud ? [device.id] : []));
  const summary = summarizeAutoUpdate(update.entries, [SELF_UPDATE_TARGET_ID, ...ids]);
  const save = useSaveAutoUpdate(summary.ids);
  const own = update.entries.get(SELF_UPDATE_TARGET_ID);
  const reading = own === undefined ? update.plan.checking : own.kind === 'checking';
  if (summary.ids.length === 0 && !reading) return null;
  const all = summary.on === summary.ids.length;
  const hasCloud = entries.some(({ device }) => device.managedCloud);
  return (
    <Section title={t('statusDevices.update.section.auto')}>
      <AutoUpdateLines
        label={t('statusDevices.update.auto.all')}
        hint={t(`statusDevices.update.auto.${hasCloud ? 'allHintCloud' : 'allHint'}`)}
        note={!all && summary.on > 0 ? t('statusDevices.update.auto.someOn', { count: summary.on }) : null}
        value={reading ? null : { on: all, window: summary.window }}
        save={save}
      />
    </Section>
  );
}

export function UpdateDetail() {
  const { t } = useTranslation();
  const { update, entries } = useStatus();
  const { plan } = update;
  const firstId = plan.phase === 'ready' ? plan.rows.find((row) => row.state.kind === 'idle')?.id : undefined;
  const selfListed = plan.self.state !== 'current' && plan.self.state !== 'unknown';
  const listed = plan.rows.length + plan.away.length + plan.skipped.length > 0 || selfListed;
  return (
    <>
      <DetailHead
        icon={<CircleArrowUp size={24} aria-hidden />}
        name={t('statusDevices.update.title')}
        status={describeUpdateStatus(plan, t)}
        pip={BAD_PHASES.has(plan.phase) ? 'bad' : GOOD_PHASES.has(plan.phase) ? 'ok' : 'none'}
        moving={plan.phase === 'running' || (plan.phase === 'none' && plan.checking)}
      />
      <PhaseCallout />
      <PhaseActions />
      <PhaseNote />
      {listed ? (
        <Section title={t('statusDevices.update.section.now')}>
          {plan.rows.map((row) => <PlanRow key={row.id} row={row} first={row.id === firstId} />)}
          <SelfUpdateRow />
          <AwayLine />
          {plan.skipped.map((row) => <SkippedRow key={row.id} row={row} />)}
        </Section>
      ) : null}
      {plan.blocked.length > 0 ? (
        <Section title={t('statusDevices.update.section.blocked')}>
          {plan.blocked.map((row) => <BlockedRow key={row.id} row={row} />)}
        </Section>
      ) : null}
      <AutomaticSection />
      {entries.some(({ device }) => device.mobile) ? (
        <p className="mt-6 text-12 text-[var(--text-tertiary)]">{t('statusDevices.update.note.phones')}</p>
      ) : null}
    </>
  );
}
