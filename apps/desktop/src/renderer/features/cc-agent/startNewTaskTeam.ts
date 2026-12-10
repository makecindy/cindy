import { isDataOwnerGenerationCurrent, getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { createDeferredUiAssignment, rememberDeferredUiAssignment } from './deferredUiAssignment';
import type { NewTaskTeamDraft } from './newTaskTeamDraft';
import { createOrcaEnableRequest, requestCreateOrcaMember } from './orcaMemberCreation';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export async function startNewTaskTeam(
  leadSessionId: string,
  team: NewTaskTeamDraft,
  leadInput: string,
  deviceId?: string,
) {
  const owner = getDataOwnerGeneration();
  const enable = createOrcaEnableRequest();
  const run = orcaTeamEnableRuns.start({
    leadSessionId,
    leadDeviceId: deviceId,
    members: team.members.map(member => ({
      ...member,
      displayName: 'displayName' in member && typeof member.displayName === 'string'
        ? member.displayName
        : BUILTIN_WORKER_ROLES.includes(member.form.role)
          ? i18n.t(`orca.createWorker.templates.${member.form.role}.name`)
          : member.form.role,
    })),
    enableFirst: request => enable({ ...request, deviceId, deferredLeadInput: leadInput }),
    append: request => requestCreateOrcaMember({ ...request, deviceId }),
  }, team.draft, () => {}, {});
  if (!run) return;

  const first = await new Promise<ReturnType<typeof run.queue.getSnapshot>['members'][number]['progress']>(
    resolve => {
      const check = () => {
        const { status, members } = run.queue.getSnapshot();
        const progress = members[0].progress;
        if (status !== 'finished' && (progress.status === 'pending' || progress.status === 'creating')) return;
        unsubscribe();
        resolve(progress);
      };
      const unsubscribe = run.queue.subscribe(check);
      check();
    },
  );
  if (!isDataOwnerGenerationCurrent(owner) || first.status !== 'created') return;

  const deferredUiAssignment = first.uiAssignmentSnapshotBeforeMs !== undefined
    ? createDeferredUiAssignment({
        options: {
          workerAgent: team.members[0].form.agent,
          deferDelegateTask: true,
          delegateTask: team.members[0].form.initialTask,
        },
        workerSessionId: first.workerSessionId,
        snapshotBeforeMs: first.uiAssignmentSnapshotBeforeMs,
        deviceId,
      })
    : undefined;
  rememberDeferredUiAssignment(leadSessionId, deferredUiAssignment);
  return { workerSessionId: first.workerSessionId, deferredUiAssignment };
}
