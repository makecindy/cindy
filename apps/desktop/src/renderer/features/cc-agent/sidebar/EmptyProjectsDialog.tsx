import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { projectIdentityKey, type ProjectNode } from '../lib/projectGrouping';

const log = createLogger('EmptyProjectsDialog');
type Row = { project: ProjectNode; archived: boolean };

function localProject(project: ProjectNode) {
  return project.scope === 'local' && project.remoteHostId === null &&
    project.deviceLinkDeviceId === null && !project.remoteMachineIdentity &&
    /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(project.workingDir) &&
    project.projectKey === projectIdentityKey('local', project.workingDir, null) &&
    project.sessions.every(session => session.status === 'archived' &&
      session.deviceLinkDeviceId == null && session.remoteHostId == null);
}

// Both previews query the whole project, including pinned and running tasks.
async function hasMembers(project: ProjectNode, action: 'archiveOnRemoval' | 'unarchive') {
  const result = await window.electronAPI.localDb.sessions.projectArchive({
    operation: 'preview', action, directory: project.workingDir, remoteHostId: null,
  });
  if (!Array.isArray(result)) throw new Error('Invalid project preview');
  return result.length > 0;
}

export function EmptyProjectsDialog({ projects, finish, onClose }: {
  projects: readonly ProjectNode[];
  finish: (project: ProjectNode, owner: DataOwnerGeneration) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const label = (key: string) => t(`ccAgent.sidebar.projectAction.${key}`);
  const [owner] = useState(getDataOwnerGeneration);
  const [initial] = useState(() => projects.filter(localProject));
  const latest = useRef({ projects, onClose });
  latest.current = { projects, onClose };
  const mounted = useRef(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [phase, setPhase] = useState<'loading' | 'select' | 'review' | 'saving' | 'failed'>('loading');
  const [incomplete, setIncomplete] = useState(false);
  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const current = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const unsubscribe = subscribeDataOwnerGeneration(() => latest.current.onClose());
    void (async () => {
      const candidates: Row[] = [];
      for (const project of initial) {
        if (!current()) return;
        try {
          if (await hasMembers(project, 'archiveOnRemoval')) continue;
          if (!current()) return;
          const archived = await hasMembers(project, 'unarchive');
          candidates.push({ project, archived: archived || project.sessions.length > 0 });
        } catch {
          log.warn('Local project preview failed');
          if (current()) setIncomplete(true);
        }
      }
      if (current()) {
        setRows(candidates);
        setPhase('select');
      }
    })();
    return () => {
      cancelled = true;
      mounted.current = false;
      unsubscribe();
    };
  }, [initial, owner]);

  const choosing = phase === 'select';
  const saving = phase === 'saving';
  const displayed = choosing || phase === 'failed' ? rows :
    rows.filter(({ project }) => selected.includes(project.projectKey));
  const remove = async () => {
    setPhase('saving');
    const failed: Row[] = [];
    const current = () => mounted.current && isDataOwnerGenerationCurrent(owner);
    for (const row of displayed) {
      if (!current()) return;
      try {
        const active = await hasMembers(row.project, 'archiveOnRemoval');
        if (!current()) return;
        const project = latest.current.projects.find(p => p.projectKey === row.project.projectKey);
        if (active || !project || !localProject(project) || project.workingDir !== row.project.workingDir) {
          failed.push(row);
          continue;
        }
        await finish(project, owner);
      } catch {
        log.warn('Local project removal failed');
        failed.push(row);
      }
    }
    if (!current()) return;
    if (!failed.length) return onClose();
    setRows(failed);
    setPhase('failed');
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content className="modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[90vh] w-[calc(100%_-_32px)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col gap-3 p-4">
          <Dialog.Title className="text-20 font-medium">{label('emptyProjects')}</Dialog.Title>
          <Dialog.Description className="text-sm text-[var(--text-secondary)]">
            {label('emptyEffects')}
          </Dialog.Description>
          {phase === 'loading' && <div role="status">{label('checkingProjects')}</div>}
          {choosing && incomplete && <div role="alert">{label('previewFailed')}</div>}
          {choosing && !incomplete && !rows.length && <div>{label('noneEmpty')}</div>}
          {phase === 'failed' && <div role="alert">{label('emptyFailed')}</div>}
          <div className="overflow-y-auto">
            {displayed.map(({ project, archived }) => (
              <label key={project.projectKey} className="flex items-start gap-3 py-2 text-sm">
                {choosing && (
                  <input type="checkbox" checked={selected.includes(project.projectKey)}
                    onChange={event => setSelected(event.target.checked
                      ? [...selected, project.projectKey] : selected.filter(key => key !== project.projectKey))} />
                )}
                <span className="min-w-0 break-all">
                  <strong>{project.displayName}</strong>
                  <span className="block text-[var(--text-secondary)]">{project.workingDir}</span>
                  <span>{label(archived ? 'onlyArchived' : 'noProjectTasks')}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={saving} onClick={onClose}>
              {t(phase === 'failed' ? 'titleBar.close' : 'projectSettings.cancel')}
            </Button>
            {choosing && <Button variant="cta" disabled={!selected.length} onClick={() => setPhase('review')}>
              {label('reviewEmpty')}
            </Button>}
            {(phase === 'review' || saving) && <Button variant="cta" disabled={saving} onClick={remove}>
              {label('removeFromSidebarConfirmAction')}
            </Button>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
