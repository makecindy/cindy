import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { SetupMigrationChecklistItem } from '../../../shared/setupMigration';
import { ProjectChecklist } from './ProjectChecklist';
import { formatBytes } from '@/components/chat/formatBytes';
import { usePeerLinks } from '../remote-connection-v2/usePeerLinks';
import { projectTransferPath } from '../../../shared/setupMigration';
import { useTranslation } from 'react-i18next';
import {
  PROJECT_BATCH_LIMIT,
  PROJECT_OMISSION_KINDS,
  type ProjectCopyReport,
} from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';

const ProjectCompanionTransfer = lazy(() => import('./ProjectCompanionTransfer'));
const Companions = lazy(() => import('./ProjectCompanions'));
type Choice = 'keep' | 'separate' | 'merge';
type Row = {
  source: string;
  target: string;
  automatic: boolean;
  selected: boolean;
  resolution: Choice;
  result?: ProjectCopyReport;
  failed?: boolean;
  accessRequired?: boolean;
  gitRequired?: 'source' | 'target';
  moveFiles?: boolean;
  transferId?: string;
  interrupted?: boolean;
  companionSelected?: boolean;
};
const request = () => window.electronAPI.deviceLink.taskMigration;
const previewError = (error: unknown) =>
  error instanceof Error
    ? /\b(?:MIGRATION_[A-Z_]+|DEVICE_LINK_DEVICE_OFFLINE|DEVICE_OFFLINE|PERMISSION_DENIED)\b/.exec(
        error.message,
      )?.[0]
    : undefined;
const requiresAccess = (code?: string) =>
  code === 'MIGRATION_ACCESS_REVOKED' || code === 'PERMISSION_DENIED';
const discard = (token?: string) => {
  if (token) void request()(null, { action: 'project-discard', token }).catch(() => undefined);
};

function ProjectEvidence({ report }: { report: ProjectCopyReport }) {
  const { t } = useTranslation();
  const { sessionContext: history, transfer, environment } = report;
  if (!history && !environment && transfer?.payloadBytes === undefined && !transfer?.manifestOnly) return null;
  const command = (found?: boolean) => t(found === undefined
    ? 'setupMigration.projects.audit.unknown'
    : found ? 'setupMigration.projects.audit.found' : 'setupMigration.projects.audit.missing');
  return (
    <div className="space-y-1 break-words">
      {history && <p>{t('setupMigration.projects.audit.history', { ...history })}</p>}
      {!!history?.replay && (
        <p>{t('setupMigration.projects.audit.replay', {
          remote: history.remote, models: history.models.join(', ') || '—',
        })}</p>
      )}
      {transfer?.manifestOnly && report.token && <p>{t('setupMigration.projects.audit.manifest')}</p>}
      {!transfer?.manifestOnly && transfer?.payloadBytes !== undefined && (
        <p>{t('setupMigration.projects.audit.bytes', {
          payload: formatBytes(transfer.payloadBytes), saved: formatBytes(transfer.avoidedBytes ?? 0),
        })}</p>
      )}
      {environment && (
        <p>{t('setupMigration.projects.audit.environment', {
          old: command(environment.sourceCli), here: command(environment.targetCli),
          configs: environment.configFiles, mcp: environment.mcpFiles,
        })}</p>
      )}
    </div>
  );
}

function ProjectIntegrity({ report, moving }: { report: ProjectCopyReport; moving: boolean }) {
  const { t } = useTranslation();
  const outcome = report.verification ?? 'unavailable';
  const audited = report.checkedEntries !== undefined && report.checkedSessions !== undefined;
  return (
    <div role="status" className="space-y-1 rounded-lg border border-[var(--border-default)] p-2">
      <strong className="text-[var(--text-primary)]">
        {t('setupMigration.projects.integrity.' + outcome)}
      </strong>
      {audited && (
        <p>{t('setupMigration.projects.integrity.counts', { ...report })}</p>
      )}
      {report.gitHistory && (
        <p>{t('setupMigration.projects.integrity.git', { ...report.gitHistory })}</p>
      )}
      <p>{t('setupMigration.projects.sourceFiles.' + (report.sourceFiles ?? (moving ? 'unknown' : 'kept')))}</p>
      {report.moveProblem === 'upgrade' && <p>{t('setupMigration.projects.integrity.upgrade')}</p>}
      {report.moveProblem === 'unconfirmed' && <p>{t('setupMigration.projects.integrity.unconfirmed')}</p>}
    </div>
  );
}

export function ProjectMigrationPanel({
  deviceId,
  onBusy,
  open,
  onOpen,
  dependencies,
}: {
  deviceId: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  dependencies: SetupMigrationChecklistItem[];
  onBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Row[]>();
  const [targets, setTargets] = useState<string[]>([]);
  const network = usePeerLinks(open);
  const route = projectTransferPath(network, deviceId);
  const pathLabel = (kind?: string) =>
    t(
      kind === 'direct'
        ? 'setupMigration.projects.direct'
        : kind === 'relay'
          ? 'setupMigration.projects.relay'
          : 'setupMigration.projects.connecting',
    );
  const [resumable, setResumable] = useState(false);
  const [batch, setBatch] = useState(false);
  const [companionTarget, setCompanionTarget] = useState<string>();
  const [companionBusy, setCompanionBusy] = useState(false);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState('');
  const [done, setDone] = useState(false);
  const busy = pending !== '' || companionBusy;
  const active = useRef(false);
  const current = useRef(rows);
  current.current = rows;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      current.current?.forEach((row) => discard(row.result?.token));
      onBusy(false);
    };
  }, [onBusy]);
  const run = async (stage: 'load' | 'preview' | 'apply') => {
    if (active.current || companionBusy) return;
    const owner = getDataOwnerGeneration();
    const valid = () => mounted.current && isDataOwnerGenerationCurrent(owner);
    active.current = true;
    setError(false);
    setDone(false);
    onBusy(true);
    setPending(t('setupMigration.projects.loading'));
    try {
      if (stage === 'load') {
        const [remote, local] = await Promise.all([
          request()(deviceId, { action: 'caps' }),
          request()(null, { action: 'caps' }),
        ]);
        if (!valid()) return;
        if (!remote.projectCopy || !local.projectCopy) throw Error('MIGRATION_UNSUPPORTED');
        const supported = !!(remote.projectBatch && local.projectBatch);
        setBatch(supported);
        setCompanionTarget(supported && remote.projectCompanions && remote.deviceId === deviceId &&
          local.deviceId !== deviceId ? local.deviceId : undefined);
        setResumable(supported && !!local.projectResume && !!remote.projectResume);
        setRows(
          [...new Set(remote.projects)].map((source) => {
            const automatic = supported && !!remote.projectPaths?.some((p) => p.source === source);
            return {
              source,
              automatic,
              target: automatic ? 'auto' : '',
              selected: false,
              resolution: 'keep',
            };
          }),
        );
        setTargets(local.projects ?? []);
        onOpen(true);
        return;
      }
      const next = [...(rows ?? [])];
      const wanted = new Set(retry.length ? retry : selected);
      if (stage === 'preview' && batch) {
        setPending(t('setupMigration.projects.waiting'));
        const choices = [...wanted].map(({ source, target }) => ({
          source,
          target: target || null,
        }));
        for (const row of wanted) discard(row.result?.token);
        const ids = new Map(
          [...wanted].map((row) => [
            row.source,
            resumable ? (row.transferId ?? crypto.randomUUID()) : undefined,
          ]),
        );
        let batchError: string | undefined;
        const comparisons = await request()(null, {
          action: 'project-batch',
          deviceId,
          choices,
          ...(resumable ? { transferIds: choices.map(({ source }) => ids.get(source)!) } : {}),
        })
          .then((reply) => reply.comparisons)
          .catch((error: unknown) => {
            batchError = previewError(error);
            return undefined;
          });
        if (!valid()) {
          comparisons?.forEach((entry) => discard(entry.report?.token));
          return;
        }
        setRows(
          next.map((row) => {
            if (!wanted.has(row)) return row;
            const item = comparisons?.find((item) => item.source === row.source);
            const result = item?.report;
            if (!result?.token || result.source !== row.source) {
              const code = item?.error ?? batchError;
              const recoverable =
                code === 'MIGRATION_DIRECT_UNAVAILABLE' ||
                code === 'MIGRATION_TIMEOUT' ||
                code === 'DEVICE_OFFLINE' ||
                code === 'DEVICE_LINK_DEVICE_OFFLINE';
              return {
                ...row,
                result: undefined,
                failed: true,
                accessRequired: requiresAccess(code),
                gitRequired:
                  code === 'MIGRATION_SOURCE_GIT_REQUIRED'
                    ? 'source'
                    : code === 'MIGRATION_GIT_REQUIRED'
                      ? 'target'
                      : undefined,
                transferId: recoverable ? ids.get(row.source) : undefined,
              };
            }
            return {
              ...row,
              transferId: undefined,
              accessRequired: false,
              result,
              failed: false,
              moveFiles: false,
              resolution: result.repositoryConflict ? 'separate' : 'keep',
            };
          }),
        );
        return;
      }
      for (const [index, row] of next.entries()) {
        if (!valid()) return;
        if (
          !row.selected ||
          (stage === 'preview' && !wanted.has(row)) ||
          (stage === 'apply' && !row.result?.token)
        )
          continue;
        setPending(
          stage === 'apply' && row.moveFiles
            ? t('setupMigration.projects.waitMove', { name: row.source })
            : stage === 'preview'
              ? t('setupMigration.projects.waiting')
              : row.source,
        );
        try {
          if (stage === 'preview') discard(row.result?.token);
          const response = await request()(
            null,
            stage === 'preview'
              ? {
                  action: 'project-preview',
                  deviceId,
                  source: row.source,
                  target: row.target || null,
                }
              : {
                  action: 'project-apply',
                  token: row.result!.token!,
                  resolution: row.resolution,
                  ...(row.result?.canMove &&
                    row.moveFiles &&
                    row.resolution === 'keep' && { moveFiles: true as const }),
                },
          );
          const result = response.projectReport;
          if (!valid()) {
            discard(result?.token);
            return;
          }
          if (!result || result.source !== row.source || (stage === 'preview' && !result.token))
            throw Error('MIGRATION_FAILED');
          next[index] = {
            ...row,
            result: stage === 'apply' ? { ...result, transfer: result.transfer ?? row.result?.transfer } : result,
            interrupted: false,
            failed: false,
            resolution: result.repositoryConflict ? 'separate' : 'keep',
          };
        } catch (error) {
          if (!valid()) return;
          const code = previewError(error);
          const interrupted = stage === 'apply' && code === 'MIGRATION_TRANSFER_INTERRUPTED';
          next[index] = {
            ...row,
            result: interrupted ? row.result : undefined,
            interrupted,
            failed: true,
            accessRequired: stage === 'preview' && requiresAccess(code),
            gitRequired:
              code === 'MIGRATION_SOURCE_GIT_REQUIRED'
                ? 'source'
                : code === 'MIGRATION_GIT_REQUIRED'
                  ? 'target'
                  : undefined,
          };
        }
        setRows([...next]);
      }
      if (valid()) setDone(stage === 'apply' && !next.some(row => row.selected && row.interrupted));
    } catch {
      if (valid()) setError(true);
    } finally {
      active.current = false;
      if (mounted.current) {
        setPending('');
        onBusy(false);
      }
    }
  };
  const edit = (row: Row, patch: Partial<Row>) => {
    const preservePreview = !!patch.resolution || patch.moveFiles !== undefined;
    if (!preservePreview) {
      discard(row.result?.token);
      setDone(false);
    }
    setRows(
      rows?.map((item) =>
        item === row
          ? {
              ...item,
              ...(preservePreview
                ? {}
                : {
                    result: undefined,
                    failed: false,
                    accessRequired: false,
                    transferId: undefined,
                    moveFiles: false,
                    gitRequired: undefined,
                    interrupted: false,
                    companionSelected: false,
                  }),
              ...patch,
            }
          : item,
      ),
    );
  };
  const selected = rows?.filter((row) => row.selected) ?? [];
  const incomplete = selected.filter((row) => !row.result?.token && !row.result?.complete);
  const retry =
    selected.some(
      (row) => row.failed || (row.result && !row.result.token && !row.result.complete),
    ) || incomplete.length < selected.length
      ? incomplete
      : [];
  const ready = selected.filter((row) => row.result?.token);
  const resumeApply = ready.some(row => row.interrupted);
  const selectLinked = (paths: string[]) => {
    const requested = new Set(paths);
    if (!rows || paths.some(path => !rows.some(row => row.source === path))) return false;
    const next = rows.map(row => {
      if (requested.has(row.source)) return row.selected ? row : { ...row, selected: true, companionSelected: true };
      if (!row.companionSelected || (row.result && !row.result.token)) return row;
      return { ...row, selected: false, companionSelected: false, failed: false, interrupted: false,
        moveFiles: false, result: undefined, transferId: undefined };
    });
    if (next.filter(row => row.selected).length > PROJECT_BATCH_LIMIT) return false;
    rows.forEach((row, index) => {
      if (row.selected && !next[index].selected) discard(row.result?.token);
    });
    if (next.some((row, index) => row.selected !== rows[index].selected)) setDone(false);
    setRows(next);
    return true;
  };
  return (
    <section className="space-y-3 rounded-xl border border-[var(--border-default)] p-3 text-12 leading-5 text-[var(--confirm-desc)]">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-13 font-medium text-[var(--confirm-title)]">
          {t('setupMigration.projects.title')}
        </h3>
        {!open && (
          <Button
            compact
            variant="secondary"
            disabled={busy}
            onClick={() => (rows ? onOpen(true) : void run('load'))}
          >
            {t('setupMigration.projects.choose')}
          </Button>
        )}
      </div>
      {error && <p role="alert">{t('setupMigration.projects.unavailable')}</p>}
      {open && rows && (
        <>
          <p role="status" className="font-medium text-[var(--text-primary)]">
            {t('setupMigration.projects.connection', { path: pathLabel(route ?? undefined) })}
          </p>
          {companionTarget && (
            <Suspense fallback={<Spinner size={14} />}>
              <ProjectCompanionTransfer source={deviceId} target={companionTarget} busy={busy}
                onBusy={value => { setCompanionBusy(value); onBusy(value); }} onSelect={selectLinked}
                reports={selected.flatMap(row => row.result && !row.result.token ? [row.result] : [])} />
            </Suspense>
          )}
          {ready.length && !resumeApply ? (
            <h4 role="status" className="text-13 font-medium text-[var(--confirm-title)]">
              {t('setupMigration.projects.previewReady', {
                count: ready.length,
                total: selected.length,
              })}
            </h4>
          ) : (
            !done && (
              <p>
                {t(batch ? 'setupMigration.projects.batchHint' : 'setupMigration.projects.hint', {
                  count: PROJECT_BATCH_LIMIT,
                })}
              </p>
            )
          )}
          {!rows.length && <p>{t('setupMigration.projects.empty')}</p>}
          {done && (
            <h4 role="status" className="font-medium text-[var(--text-primary)]">
              {t('setupMigration.projects.report', {
                count: selected.filter(
                  (row) => row.result?.complete && row.result.verification === 'verified',
                ).length,
                total: selected.length,
              })}
            </h4>
          )}
          {rows.map((row) => {
            const result = row.result;
            const omitted = PROJECT_OMISSION_KINDS.filter((kind) => result?.omitted?.[kind]);
            const omittedCount = omitted.reduce((n, kind) => n + (result?.omitted?.[kind] ?? 0), 0);
            return (
              <div
                className="space-y-2 border-t border-[var(--border-default)] pt-2"
                key={row.source}
              >
                <label className="flex cursor-pointer items-center gap-2 break-all text-13 text-[var(--text-primary)]">
                  <Checkbox
                    checked={row.selected}
                    disabled={
                      busy || (!row.selected && selected.length >= PROJECT_BATCH_LIMIT)
                    }
                    onChange={(event) => edit(row, { selected: event.target.checked })}
                  />
                  {row.source}
                </label>
                {row.selected && !result && (
                  <Select
                    label={t('setupMigration.projects.folder')}
                    width="full"
                    size="compact"
                    disabled={busy}
                    value={row.target || 'pick'}
                    onValueChange={(value) => edit(row, { target: value === 'pick' ? '' : value })}
                    options={[
                      ...(row.automatic
                        ? [{ value: 'auto', label: t('setupMigration.projects.auto') }]
                        : []),
                      { value: 'pick', label: t('setupMigration.projects.folder') },
                      ...targets.map((value) => ({ value, label: value })),
                    ]}
                  />
                )}
                {row.failed && !pending && (
                  <p role="alert">
                    {t(
                      row.interrupted
                        ? 'setupMigration.projects.audit.interrupted'
                        : row.accessRequired
                          ? 'setupMigration.projects.accessRequired'
                        : row.gitRequired === 'source'
                          ? 'setupMigration.projects.sourceGitRequired'
                          : row.gitRequired
                            ? 'setupMigration.projects.gitRequired'
                            : row.transferId
                              ? 'setupMigration.projects.interrupted'
                              : 'setupMigration.projects.failed',
                    )}
                  </p>
                )}
                {result && (
                  <>
                    <p className="break-all">→ {result.destination}</p>
                    {result.transfer && (
                      <p>
                        {t('setupMigration.projects.used', {
                          path: result.transfer.paths.length
                            ? result.transfer.paths.map(pathLabel).join(' → ')
                            : t('setupMigration.projects.unconfirmedPath'),
                        })}
                      </p>
                    )}
                    <ProjectEvidence report={result} />
                    {!!result.transfer?.resumedBytes && (
                      <p>
                        {t('setupMigration.projects.resumed', {
                          size: formatBytes(result.transfer.resumedBytes),
                        })}
                      </p>
                    )}
                    {!result.token && !result.complete && (
                      <strong>{t('setupMigration.projects.incomplete')}</strong>
                    )}
                    <p>
                      {t(
                        result.token
                          ? 'setupMigration.projects.summary'
                          : 'setupMigration.projects.applied',
                        {
                          ...result,
                          count: result.conflicts.length,
                          skip: result.skipped.length + omittedCount,
                        },
                      )}
                    </p>
                    {!result.token && <p>{t('setupMigration.projects.files', { ...result })}</p>}
                    {result.inventoryUnknown ? (
                      <p role="status">{t('setupMigration.projects.inventoryUnknown')}</p>
                    ) : (
                      <p>{t('setupMigration.projects.contents', { ...result })}</p>
                    )}
                    {omittedCount > 0 && (
                      <div role="status">
                        <strong>
                          {t('setupMigration.projects.omitted', { count: omittedCount })}
                        </strong>
                        <ul>
                          {omitted.map((kind) => (
                            <li key={kind}>
                              {t('setupMigration.projects.reasons.' + kind)} ·{' '}
                              {result.omitted?.[kind]}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {!!result.missingTools?.length && (
                      <p role="status">
                        {t('setupMigration.projects.missingTools', {
                          tools: result.missingTools.join(', '),
                        })}
                      </p>
                    )}
                    {result.modelRequired && (
                      <p>{t('taskMigration.errors.MIGRATION_TARGET_MODEL_UNAVAILABLE')}</p>
                    )}
                    {result.repositoryConflict && <p>{t('setupMigration.projects.git')}</p>}
                    {result.conflicts.length + result.skipped.length > 0 && (
                      <details>
                        <summary className="cursor-pointer">
                          {t('setupMigration.projects.details')}
                        </summary>
                        <ul className="max-h-40 overflow-y-auto break-all">
                          {[...result.conflicts, ...result.skipped].map((name, i) => (
                            <li key={i}>{name}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {!result.token && <ProjectIntegrity report={result} moving={!!row.moveFiles} />}
                    {result.token && result.canMove && row.resolution === 'keep' && (
                      <label className="flex cursor-pointer items-start gap-2">
                        <Checkbox
                          disabled={busy}
                          checked={!!row.moveFiles}
                          onChange={(event) => edit(row, { moveFiles: event.target.checked })}
                        />
                        {t('setupMigration.projects.moveFiles')}
                      </label>
                    )}
                    {result.token && (
                      <Select
                        label={t('setupMigration.projects.resolve')}
                        width="full"
                        size="compact"
                        disabled={busy}
                        value={row.resolution}
                        onValueChange={(value) =>
                          edit(row, { resolution: value as Choice, moveFiles: false })
                        }
                        options={(result.repositoryConflict
                          ? (['separate', 'merge'] as const)
                          : (['keep', 'separate'] as const)
                        ).map((value) => ({ value, label: t('setupMigration.projects.' + value) }))}
                      />
                    )}
                  </>
                )}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <Button
              compact
              variant={ready.length || done ? 'secondary' : 'cta'}
              disabled={busy || !selected.length || resumeApply}
              onClick={() => void run('preview')}
            >
              {t(
                retry.some((row) => row.transferId)
                  ? 'setupMigration.projects.resume'
                  : retry.length
                    ? 'setupMigration.projects.retry'
                    : 'setupMigration.projects.preview',
              )}
            </Button>
            {!!ready.length && (
              <Button compact variant="cta" disabled={busy} onClick={() => void run('apply')}>
                {t(
                  resumeApply
                    ? 'setupMigration.projects.audit.resume'
                    : ready.some((row) => row.moveFiles)
                      ? 'setupMigration.projects.applyMove'
                    : 'setupMigration.projects.apply',
                  { count: ready.length },
                )}
              </Button>
            )}
          </div>
          {done && (
            <ProjectChecklist
              key={selected.map((row) => row.result?.destination).join('|')}
              dependencies={dependencies}
              reports={selected.flatMap(row => row.result && !row.result.token ? [row.result] : [])}
            />
          )}
        </>
      )}
      {pending && (
        <div role="status" className="flex items-center gap-2 break-all">
          <Spinner size={14} />
          {pending}
        </div>
      )}
      {open && rows && (
        <Suspense fallback={<Spinner size={14} />}>
          <Companions source={deviceId} />
        </Suspense>
      )}
    </section>
  );
}
