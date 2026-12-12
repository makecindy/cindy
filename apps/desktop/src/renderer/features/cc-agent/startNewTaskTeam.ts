import { isDataOwnerGenerationCurrent, getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { deriveOptimisticSessionTitle, isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { toast } from '@/lib/toast';
import i18n from '@/i18n';
import type { FirstMessageIdentity } from '@/state/pendingFirstMessage';
import {
  createDeferredUiAssignment,
  dispatchDeferredUiAssignment,
  releaseRejectedLeadInputRequirement,
  rememberDeferredUiAssignment,
  type DeferredUiAssignment,
} from './deferredUiAssignment';
import { buildDraftWorkerInitialTask } from './draftWorkerHandoff';
import type { NewTaskTeamDraft } from './newTaskTeamDraft';
import { createOrcaEnableRequest, requestCreateOrcaMember } from './orcaMemberCreation';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

const log = createLogger('startNewTaskTeam');

export async function startNewTaskTeam(
  leadSessionId: string,
  team: NewTaskTeamDraft,
  leadInput: string,
  { deviceId, firstMessageIdentity, goalInputBeforeMs, leadTitle }: {
    deviceId?: string;
    firstMessageIdentity?: FirstMessageIdentity;
    goalInputBeforeMs?: number;
    leadTitle?: string | null;
  } = {},
) {
  const owner = getDataOwnerGeneration();
  const enable = createOrcaEnableRequest();
  const title = (isDefaultDraftSessionTitle(leadTitle) ? undefined : leadTitle?.trim())
    || deriveOptimisticSessionTitle({ text: leadInput }) || i18n.t('ccAgent.common.newSession');
  const firstMessageAtMs = firstMessageIdentity ? Date.parse(firstMessageIdentity.createdAt) : NaN;
  const hasFirstMessageTime = Number.isFinite(firstMessageAtMs);
  let leadInputBeforeMs = goalInputBeforeMs ?? firstMessageAtMs;
  const fallbackAppendedInputBeforeMs = Number.isFinite(leadInputBeforeMs) ? leadInputBeforeMs : Date.now();
  const hasInitialTasks = team.members.some(({ form }) => form.initialTask.trim());
  let leadInputAccepted = false;
  let leadInputRejected = false;
  let supportsDeferredAssignment = !deviceId;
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
      displayName: team.canvas?.members[member.id]?.name
        ?? ('displayName' in member && typeof member.displayName === 'string'
          ? member.displayName
          : BUILTIN_WORKER_ROLES.includes(member.form.role)
            ? i18n.t(`orca.createWorker.templates.${member.form.role}.name`)
            : member.form.role),
      modelLabel: team.canvas?.members[member.id]?.model,
      pluginEngineName: team.canvas?.members[member.id]?.engineName,
    })),
    enableFirst: async request => {
      const result = await enable({
        ...request,
        deviceId,
        deferredLeadInput: leadInput,
        onRemoteDeferredAssignmentSupport: (supported) => { supportsDeferredAssignment = supported; },
      });
      if (result.status === 'created' && deviceId && hasInitialTasks
        && supportsDeferredAssignment && isDataOwnerGenerationCurrent(owner)) {
        try {
          const lead = await window.electronAPI.deviceLink.invoke(
            deviceId, 'local-db:sessions:get', [leadSessionId],
          ) as { id?: string; createdAt?: string } | null;
          const createdAtMs = Date.parse(lead?.createdAt ?? '');
          if (lead?.id === leadSessionId && Number.isFinite(createdAtMs) && createdAtMs >= 0) {
            leadInputBeforeMs = goalInputBeforeMs === undefined && hasFirstMessageTime
              ? Math.min(firstMessageAtMs, createdAtMs)
              : createdAtMs;
          }
        } catch (err) {
          log.warn('Could not read the new remote Lead creation time', err);
        }
      }
      return result;
    },
    append: request => {
      const { form } = request;
      if (!form.initialTask.trim()) return requestCreateOrcaMember({ ...request, deviceId });
      const initialTask = supportsDeferredAssignment ? '' : buildDraftWorkerInitialTask(form.initialTask, leadInput);
      return requestCreateOrcaMember({ ...request, deviceId, form: { ...form, initialTask: initialTask ?? '' } });
    },
  }, team.draft, (result, form) => {
    if (!supportsDeferredAssignment || result.uiAssignmentSnapshotBeforeMs === undefined) return;
    assignment = createDeferredUiAssignment({
      options: { workerAgent: form.agent, deferDelegateTask: true, delegateTask: form.initialTask },
      workerSessionId: result.workerSessionId,
      snapshotBeforeMs: Number.isFinite(leadInputBeforeMs)
        ? Math.min(leadInputBeforeMs, result.uiAssignmentSnapshotBeforeMs)
        : result.uiAssignmentSnapshotBeforeMs,
      leadMessageClientId: leadInputRejected ? undefined : firstMessageIdentity?.clientId,
      deviceId,
    });
    rememberDeferredUiAssignment(leadSessionId, assignment);
    if (leadInputAccepted) dispatchAssignment(hasFirstMessageTime);
  }, {
    canvas: team.canvas,
    leadTitle: title,
    onAppendedCreated: (result, form) => {
      if (!supportsDeferredAssignment) return;
      const task = createDeferredUiAssignment({
        options: { workerAgent: form.agent, deferDelegateTask: true, delegateTask: form.initialTask },
        workerSessionId: result.workerSessionId,
        snapshotBeforeMs: Number.isFinite(leadInputBeforeMs) ? leadInputBeforeMs : fallbackAppendedInputBeforeMs,
        leadMessageClientId: leadInputRejected ? undefined : firstMessageIdentity?.clientId,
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
    onLeadInputRejected: () => {
      if (!firstMessageIdentity || leadInputRejected) return;
      leadInputRejected = true;
      releaseRejectedLeadInputRequirement(leadSessionId, firstMessageIdentity.clientId);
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
