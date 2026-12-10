import { isDataOwnerGenerationCurrent, getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import i18n from '@/i18n';
import type { FirstMessageIdentity } from '@/state/pendingFirstMessage';
import {
  createDeferredUiAssignment,
  dispatchDeferredUiAssignment,
  rememberDeferredUiAssignment,
  type DeferredUiAssignment,
} from './deferredUiAssignment';
import type { NewTaskTeamDraft } from './newTaskTeamDraft';
import { createOrcaEnableRequest, requestCreateOrcaMember } from './orcaMemberCreation';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

const log = createLogger('startNewTaskTeam');

export async function startNewTaskTeam(
  leadSessionId: string,
  team: NewTaskTeamDraft,
  leadInput: string,
  { deviceId, firstMessageIdentity, goalInputBeforeMs }: {
    deviceId?: string;
    firstMessageIdentity?: FirstMessageIdentity;
    goalInputBeforeMs?: number;
  } = {},
) {
  const owner = getDataOwnerGeneration();
  const enable = createOrcaEnableRequest();
  const firstMessageAtMs = firstMessageIdentity ? Date.parse(firstMessageIdentity.createdAt) : NaN;
  const hasFirstMessageTime = Number.isFinite(firstMessageAtMs);
  const leadInputBeforeMs = goalInputBeforeMs ?? firstMessageAtMs;
  const appendedInputBeforeMs = Number.isFinite(leadInputBeforeMs) ? leadInputBeforeMs : Date.now();
  let leadInputAccepted = false;
  let assignment: DeferredUiAssignment | undefined;
  const appendedAssignments = new Map<string, DeferredUiAssignment>();
  const onAssignmentFailure = (err: unknown) => {
    log.warn('Could not dispatch a Worker assignment', err);
    if (isDataOwnerGenerationCurrent(owner)) toast.error(i18n.t('newChat.collaboration.assignmentFailed'));
  };
  const dispatchAssignment = (waitForLeadHistory: boolean) => {
    if (!assignment || !isDataOwnerGenerationCurrent(owner)) return;
    const task = assignment;
    assignment = undefined;
    void dispatchDeferredUiAssignment(leadSessionId, task, { waitForLeadHistory }).catch(onAssignmentFailure);
  };
  const dispatchAppendedAssignment = (assignment: DeferredUiAssignment, waitForLeadHistory: boolean) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    void dispatchDeferredUiAssignment(leadSessionId, assignment, { appended: true, waitForLeadHistory }).catch(onAssignmentFailure);
  };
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
    append: request => requestCreateOrcaMember({
      ...request,
      deviceId,
      form: request.form.initialTask.trim() ? { ...request.form, initialTask: '' } : request.form,
    }),
  }, team.draft, (result, form) => {
    if (result.uiAssignmentSnapshotBeforeMs === undefined) return;
    assignment = createDeferredUiAssignment({
      options: { workerAgent: form.agent, deferDelegateTask: true, delegateTask: form.initialTask },
      workerSessionId: result.workerSessionId,
      snapshotBeforeMs: Number.isFinite(leadInputBeforeMs)
        ? Math.min(leadInputBeforeMs, result.uiAssignmentSnapshotBeforeMs)
        : result.uiAssignmentSnapshotBeforeMs,
      leadMessageClientId: firstMessageIdentity?.clientId,
      deviceId,
    });
    rememberDeferredUiAssignment(leadSessionId, assignment);
    if (leadInputAccepted) dispatchAssignment(hasFirstMessageTime);
  }, {
    onAppendedCreated: (result, form) => {
      const task = createDeferredUiAssignment({
        options: { workerAgent: form.agent, deferDelegateTask: true, delegateTask: form.initialTask },
        workerSessionId: result.workerSessionId,
        snapshotBeforeMs: appendedInputBeforeMs,
        leadMessageClientId: firstMessageIdentity?.clientId,
        deviceId,
      });
      if (!task) return;
      rememberDeferredUiAssignment(leadSessionId, task, { appended: true });
      if (leadInputAccepted) dispatchAppendedAssignment(task, hasFirstMessageTime);
      else appendedAssignments.set(task.workerSessionId, task);
    },
    onLeadInputSent: () => {
      leadInputAccepted = true;
      dispatchAssignment(true);
      for (const task of appendedAssignments.values()) dispatchAppendedAssignment(task, true);
      appendedAssignments.clear();
    },
  });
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

  return { workerSessionId: first.workerSessionId };
}
