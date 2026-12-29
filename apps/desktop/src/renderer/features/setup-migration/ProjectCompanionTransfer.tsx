import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProjectCopyReport } from '@cindy/device-link';
import type { CompanionCloudActor } from '../../../shared/companionCloud';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Spinner } from '@/components/ui/spinner';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { refreshCompanionCloudSettled, useCompanionCloud } from '../bots/companionCloudStore';
import {
  projectCompanionPorts,
  transferProjectCompanion,
  validCompanionPlan,
  verifiedCompanionProjects,
  type CompanionTransferOutcome,
  type CompanionTransferSelection,
} from './projectCompanionActions';

type Entry = CompanionTransferSelection & { name: string; outcome?: CompanionTransferOutcome };

export default function ProjectCompanionTransfer({
  source, target, busy, onBusy, onSelect, reports,
}: {
  source: string;
  target: string;
  busy: boolean;
  onBusy: (value: boolean) => void;
  onSelect: (paths: string[]) => boolean;
  reports: ProjectCopyReport[];
}) {
  const { t } = useTranslation();
  const cloud = useCompanionCloud();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [pending, setPending] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const mounted = useRef(true);
  const active = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const actors = cloud.actors.filter(actor => actor.homeDeviceId === source);
  const canSwitch = (entry: Entry) =>
    !entry.outcome || entry.outcome === 'busy' || entry.outcome === 'blocked';
  const wanted = entries.filter(canSwitch);
  const ready = wanted.length > 0 && wanted.every(entry =>
    !!verifiedCompanionProjects(entry.plan, reports) && actors.some(actor => actor.id === entry.actorId));
  const run = async (name: string, fn: (current: () => boolean) => Promise<void>) => {
    if (busy || active.current) return;
    const owner = getDataOwnerGeneration();
    const current = () => mounted.current && isDataOwnerGenerationCurrent(owner);
    active.current = true;
    setFailed(false);
    onBusy(true);
    setPending(name);
    try {
      await fn(current);
    } catch {
      if (current()) setFailed(true);
    } finally {
      active.current = false;
      if (mounted.current) {
        setPending('');
        onBusy(false);
      }
    }
  };
  const choose = (actor: CompanionCloudActor, select: boolean) =>
    run(actor.name, async current => {
      const next = entries.filter(entry => entry.actorId !== actor.id);
      if (select) {
        const plan = await projectCompanionPorts(source, current).plan(actor.externalId);
        if (!current()) return;
        if (!validCompanionPlan(plan, actor.externalId)) throw Error('MIGRATION_UNSUPPORTED');
        next.push({ plan, name: actor.name, actorId: actor.id, source, target });
      }
      if (!onSelect(next.flatMap(entry => entry.plan.projects))) throw Error('MIGRATION_TARGET_INVALID');
      setEntries(next);
    });
  const transfer = (items: Entry[], verifyOnly: boolean) =>
    run(items[0].name, async current => {
      const ports = projectCompanionPorts(source, current);
      for (const item of items) {
        if (!current()) return;
        setPending(item.name);
        const outcome = await transferProjectCompanion(item, reports, ports, verifyOnly);
        if (!current()) return;
        setEntries(previous => previous.map(entry => entry.actorId === item.actorId ? { ...entry, outcome } : entry));
        await refreshCompanionCloudSettled();
      }
    });
  if (!cloud.enabled || cloud.selfDeviceId !== target || (!actors.length && !entries.length)) return null;
  return (
    <fieldset className="space-y-2 border-t border-[var(--border-default)] pt-2">
      <legend className="font-medium text-[var(--text-primary)]">{t('setupMigration.projects.buddy.select')}</legend>
      <p>{t('setupMigration.projects.buddy.hint')}</p>
      {actors.map(actor => {
        const entry = entries.find(item => item.actorId === actor.id);
        const offline = actor.homeDevice && (!actor.homeDevice.online || actor.homeDevice.remoteControlEnabled === false);
        return (
          <label key={actor.id} className="flex cursor-pointer items-center gap-2 break-all">
            <Checkbox checked={!!entry} disabled={busy || (entry ? !!entry.outcome && !canSwitch(entry) && entry.outcome !== 'changed' : !!offline)}
              onChange={event => void choose(actor, event.target.checked)} />
            {actor.name}
          </label>
        );
      })}
      {entries.map(item => {
        const { plan, outcome } = item;
        return (
          <div key={item.actorId} className="space-y-1 break-words rounded-lg border border-[var(--border-default)] p-2">
            <strong>{item.name}</strong>
            <p>{t('setupMigration.projects.buddy.links', { total: plan.projects.length, unavailable: plan.unavailable })}</p>
            {plan.projects.map(path => <p key={path} className="break-all">{path}</p>)}
            {!!plan.models?.length && <p>{t('setupMigration.projects.buddy.models', { names: plan.models.join(', ') })}</p>}
            {!!plan.connectionCount && <p>{t('setupMigration.projects.buddy.mcp', {
              total: plan.connectionCount, names: plan.mcp.join(', ') || '—',
            })}</p>}
            {plan.workspace && <p>{t('setupMigration.projects.buddy.workspace')}</p>}
            {outcome && <p role="status">{t('setupMigration.projects.buddy.' + outcome)}</p>}
            {(outcome === 'pending' || outcome === 'review') && (
              <Button compact disabled={busy} variant="secondary" onClick={() => void transfer([item], true)}>
                {t('setupMigration.projects.buddy.recheck')}
              </Button>
            )}
          </div>
        );
      })}
      {failed && <p role="alert">{t('setupMigration.projects.buddy.loadFailed')}</p>}
      {pending && <p role="status" className="flex items-center gap-2"><Spinner size={14} />{pending}</p>}
      {!!wanted.length && (
        <Button compact disabled={busy || !ready} variant="secondary" onClick={() => setConfirm(true)}>
          {t('setupMigration.projects.buddy.switch', { total: wanted.length })}
        </Button>
      )}
      {confirm && (
        <ConfirmDialog open onOpenChange={setConfirm} title={t('setupMigration.projects.buddy.confirm')}
          subject={wanted.map(entry => entry.name).join(', ')}
          description={t('setupMigration.projects.buddy.details')}
          confirmText={t('setupMigration.projects.buddy.switch', { total: wanted.length })}
          confirmDisabled={busy || !ready}
          onConfirm={() => {
            setConfirm(false);
            if (ready) void transfer(wanted, false);
          }}
        />
      )}
    </fieldset>
  );
}
