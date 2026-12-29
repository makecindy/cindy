import { z } from 'zod';
import { ORCA_WORKER_PERMISSION_MODES } from '../../../shared/orca-worker-permission-mode';
import { PLUGIN_ENGINE_EFFORTS, PLUGIN_ENGINE_PERMISSION_MODE_IDS } from '../../../shared/pluginEngines';
import { workingDirEquals } from '../../../shared/workingDir';
import type { OrcaQueuedMember } from './orcaMemberCreationQueue';
import type { WorkerTeamCanvas, WorkerTeamDraft } from './workerTeamDraft';

const builtinAgent = z.enum(['claude-code', 'codex', 'pi']);
const permission = z.enum(ORCA_WORKER_PERMISSION_MODES);
const fastMode = z.union([z.boolean(), z.literal('ultrafast')]);
const locationId = z.string().min(1).nullable();
const modelOrigin = z.enum(['restored', 'lead', 'picked']).nullable();
const projectTarget = z.union([z.object({ directory: z.string().min(1) }), z.object({ dialogue: z.literal(true) })]);
const editorMember = z.object({
  id: z.string().min(1),
  values: z.object({
    selectedRole: z.string().nullable(),
    customRole: z.string(),
    selectedBotKey: locationId,
    initialTask: z.string(),
    carrySourceContext: z.boolean(),
    executionDeviceId: locationId,
    remoteDirMode: z.enum(['dialogue', 'path']),
    remoteDir: z.string(),
    project: z.object({
      target: projectTarget.optional(),
      worktreeChecked: z.boolean(),
      sourceBranch: z.string(),
    }),
    selectedWorkerPermissionMode: permission,
    permissionChosen: z.boolean(),
    agent: builtinAgent,
    model: z.string(),
    effort: z.string(),
    fast: fastMode,
    providerSource: locationId,
    agentDeviceId: locationId,
    modelGroup: locationId,
    modelGroupOrigin: modelOrigin,
    routeTaskEffort: z.string().nullable().optional(),
    pluginEngine: z.object({
      providerId: z.string().min(1),
      modelId: z.string().min(1),
      deviceId: z.string().min(1).optional(),
      effort: z.enum(PLUGIN_ENGINE_EFFORTS).optional(),
      permissionMode: z.enum(PLUGIN_ENGINE_PERMISSION_MODE_IDS).optional(),
    }).nullable(),
    pluginEngineOrigin: modelOrigin,
    modelSelectionChosen: z.boolean(),
    restoredModelSelection: z.boolean(),
  }),
});
const queuedMember = z.object({
  id: z.string().min(1),
  form: z.object({
    role: z.string().min(1),
    botId: z.string().min(1).optional(),
    agent: z.enum(['claude-code', 'codex', 'pi', 'acp']),
    model: z.string(),
    modelGroup: z.string().min(1).optional(),
    routeTaskEffort: z.string().nullable().optional(),
    effort: z.string().optional(),
    fast: fastMode.optional(),
    providerId: locationId,
    initialTask: z.string(),
    workerPermissionMode: permission.optional(),
    followsWorkerPermissionDefault: z.literal(true).optional(),
    executionDeviceId: z.string().min(1).optional(),
    executionDeviceName: z.string().min(1).optional(),
    workingDir: z.string().min(1).optional(),
    projectPath: z.string().min(1).optional(),
    workerDialogue: z.literal(true).optional(),
    worktree: z.object({ sourceBranch: z.string().min(1) }).optional(),
    agentDeviceId: locationId.optional(),
  }),
}) satisfies z.ZodType<OrcaQueuedMember>;
const canvasSchema = z.object({
  lead: z.object({
    name: z.string(),
    agent: z.enum(['claude-code', 'codex', 'pi', 'acp']).optional(),
    providerId: locationId.optional(),
    modelId: z.string().optional(),
    agentDeviceId: locationId.optional(),
    modelGroup: locationId.optional(),
    modelLabel: z.string().optional(),
    engineName: z.string().optional(),
    computer: z.object({ name: z.string(), platform: z.string().nullable(), isCurrent: z.boolean() }).optional(),
  }),
  devices: z.array(z.object({
    deviceId: z.string().min(1),
    name: z.string(),
    platform: z.string().nullable(),
    protocol: z.enum(['agent-net', 'device-link']).optional(),
    online: z.boolean(),
    supported: z.boolean(),
  })),
  members: z.record(z.string(), z.object({
    name: z.string(),
    model: z.string().optional(),
    engineName: z.string().optional(),
    projectName: z.string().optional(),
    worktreeBranch: z.string().optional(),
    followsCompanionModel: z.boolean(),
    avatar: z.object({
      name: z.string(),
      avatar: z.string().nullish(),
      avatarColor: z.string().nullish(),
      deviceId: z.string().optional(),
    }).optional(),
  })),
}) satisfies z.ZodType<WorkerTeamCanvas>;
const teamDraftSchema = z.object({
  version: z.literal(1),
  hostDeviceId: locationId.optional(),
  draft: z.object({
    members: z.array(editorMember).min(1),
    pinnedDevices: z.array(z.string()),
    customRoles: z.array(z.string()),
  }) satisfies z.ZodType<WorkerTeamDraft>,
  members: z.array(queuedMember).min(1),
  canvas: canvasSchema.optional(),
});

export interface NewTaskTeamDraft {
  version: 1;
  hostDeviceId?: string | null;
  draft: WorkerTeamDraft;
  members: readonly OrcaQueuedMember[];
  canvas?: WorkerTeamCanvas;
}

export function readNewTaskTeamDraft(value: unknown): NewTaskTeamDraft | undefined {
  const stored = teamDraftSchema.safeParse(value);
  if (!stored.success) return undefined;
  const { members, draft } = stored.data;
  if (members.length !== draft.members.length || new Set(members.map(member => member.id)).size !== members.length
    || members.some(({ id }, index) => draft.members[index].id !== id)) return undefined;
  return stored.data;
}

export function hasWorkerPermissionSnapshot(form: OrcaQueuedMember['form']): boolean {
  return form.followsWorkerPermissionDefault === true && form.workerPermissionMode !== undefined;
}

export function getNewTaskTeamMembersToRecheck(team: NewTaskTeamDraft, deviceId: string | null): string[] {
  if ((team.hostDeviceId ?? null) === deviceId) return [];
  return team.members.flatMap(({ id, form }, index) => {
    const values = team.draft.members[index]?.values;
    return hasWorkerPermissionSnapshot(form) || form.botId || form.executionDeviceId || form.agent === 'acp' || form.workingDir || form.worktree
      || (form.modelGroup && values?.modelGroupOrigin !== 'lead') || values?.modelSelectionChosen
      || form.agentDeviceId ? [id] : [];
  });
}

export function getNewTaskTeamMembersWithStaleLeadProject(
  team: NewTaskTeamDraft,
  deviceId: string | null,
  leadDirectory: string | null | undefined,
  windows = false,
): string[] {
  if (deviceId !== null || (team.hostDeviceId ?? null) !== null) return [];
  const currentLead = leadDirectory ?? '';
  return team.members.flatMap(({ id, form }, index) => {
    const project = team.draft.members[index]?.values.project;
    if (!project || project.target !== undefined) return [];
    if (!form.workingDir || !form.worktree) return [];
    return workingDirEquals(form.workingDir, currentLead, { windows }) ? [] : [id];
  });
}

export function followNewTaskTeamHost(team: NewTaskTeamDraft, deviceId: string | null): NewTaskTeamDraft {
  if ((team.hostDeviceId ?? null) === deviceId) return team;
  return {
    ...team,
    hostDeviceId: deviceId,
    canvas: team.canvas && {
      ...team.canvas,
      lead: { name: team.canvas.lead.name },
      members: Object.fromEntries(Object.entries(team.canvas.members)
        .map(([id, member]) => [id, { ...member, model: undefined, engineName: undefined }])),
    },
    members: team.members.map(({ id, form }) => ({
      id,
      form: {
        ...form,
        model: '',
        providerId: null,
        effort: undefined,
        fast: undefined,
        agentDeviceId: undefined,
        modelGroup: undefined,
        routeTaskEffort: undefined,
      },
    })),
  };
}
